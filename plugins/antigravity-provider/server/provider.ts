import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execCommand } from "@getpaseo/plugin/server";
import { runAcpProvider, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { mapToolCall } from "./tool-calls.js";

const legacySession = z.object({
  version: z.literal(1),
  data: z.object({ conversationId: z.string().min(1) }),
});
const systemPromptCapability = z.object({
  antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }),
});

// agy reports an internal executor failure as assistant text framed "\n⚠ <message>\n" and still
// ends the turn with end_turn (seen on agy 1.5.17 to 1.5.19). The framed form may follow a reply;
// without the leading newline it only counts when it is the whole message, so quotes stay replies.
const trailingExecutorError =
  /\n⚠ ((?:agent executor error|failed to construct executor): [^\r\n]+)\n$/;
const standaloneExecutorError =
  /^(?:⚠\ufe0f?\s*)?((?:agent executor error|failed to construct executor): [^\r\n]+)\n?$/;

// agy 1.5.13 advertises these built-in commands and its invocable skills in one ACP list.
const builtInCommands = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
]);

const antigravity: AcpTransformer = {
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
  toolCall: mapToolCall,
  turnEnd({ stopReason, lastAssistantMessage }) {
    if (stopReason !== "end_turn" || !lastAssistantMessage) return null;
    const match =
      trailingExecutorError.exec(lastAssistantMessage) ??
      standaloneExecutorError.exec(lastAssistantMessage);
    return match ? { state: "failed", error: { message: match[1] } } : null;
  },
  sessionOpen({ persistence, systemPrompt, agentMetadata }) {
    // COMPAT(antigravityStreamJson): added in v0.16.2, remove after 2027-11-19.
    const saved = legacySession.safeParse(persistence);
    return {
      sessionId: saved.success ? saved.data.data.conversationId : undefined,
      metadata:
        systemPrompt && systemPromptCapability.safeParse(agentMetadata).success
          ? { antigravity: { systemPrompt: { append: systemPrompt } } }
          : undefined,
    };
  },
  async configure(change, { apply, catalog }) {
    // COMPAT(antigravityStreamJson): added in v0.16.2, remove after 2027-11-19.
    if (change.target === "model" && change.value) {
      const legacyModel = /^(.*)-(xhigh|high|medium|low|minimal)$/.exec(change.value);
      if (legacyModel) {
        const { models } = catalog();
        const [, model, effort] = legacyModel;
        if (
          !models.some((option) => option.id === change.value) &&
          models.some((option) => option.id === model)
        ) {
          await apply({ target: "model", value: model });
          if (catalog().thinkingOptions?.some((option) => option.id === effort)) {
            await apply({ target: "thinking", value: effort });
          }
          return "handled";
        }
      }
    }
    return "pass";
  },
};

const MIN_AGY_VERSION = [1, 5, 1] as const;
const MIN_AGY_VERSION_LABEL = "1.5.1";
const VERSION_CACHE_LIMIT = 32;

const agyVersionCache = new Map<string, string | undefined>();
const agyVersionInFlight = new Map<string, Promise<string | undefined>>();

function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index]! !== minimum[index]!) return actual[index]! > minimum[index]!;
  }
  return true;
}

async function statSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

async function agyVersionCacheKey(
  launch: Pick<ProviderLaunch, "command" | "args">,
  prefix: readonly string[],
): Promise<string | null> {
  const binarySignature = await statSignature(launch.command);
  if (!binarySignature) return null;
  // Wrappers or test harnesses may invoke `[node, script.cjs, "acp"]`; include the script stat
  // when the first prefix arg points to an existing file so edits invalidate the cache.
  const scriptSignature = prefix[0] ? await statSignature(prefix[0]) : null;
  return JSON.stringify([launch.command, binarySignature, prefix, scriptSignature]);
}

/** The release `agy --version` reports, or its first line when it names no release. */
async function readAgyVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  // The launch ends with the `acp` subcommand and its flags; the version comes from the CLI itself.
  const acp = launch.args.indexOf("acp");
  const prefix = acp === -1 ? launch.args : launch.args.slice(0, acp);
  const cacheKey = await agyVersionCacheKey(launch, prefix);
  if (cacheKey !== null) {
    if (agyVersionCache.has(cacheKey)) {
      return agyVersionCache.get(cacheKey);
    }
    const existing = agyVersionInFlight.get(cacheKey);
    if (existing) return existing;
  }
  const run = execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 5000,
    maxBuffer: 8192,
    signal,
  }).then(({ stdout }) => {
    const firstLine = stdout.trim().split("\n")[0]?.trim();
    const version = /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
    if (cacheKey !== null) {
      if (agyVersionCache.size >= VERSION_CACHE_LIMIT) agyVersionCache.clear();
      agyVersionCache.set(cacheKey, version);
    }
    return version;
  });
  if (cacheKey !== null) {
    agyVersionInFlight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      if (agyVersionInFlight.get(cacheKey) === run) agyVersionInFlight.delete(cacheKey);
    }
  }
  return run;
}

// agy 1.5.14 reads its sign-in from a token file when any of these is set, and from the OS keyring
// otherwise. https://github.com/google-antigravity/antigravity-cli/issues/1336
const sshSessionVariables = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];

/**
 * Report rows that say whether agy runs in an SSH session, because that decides which sign-in it
 * uses. The report does not wrap, so each row stays short enough to read without scrolling.
 */
function describeSignIn(env: Readonly<Record<string, string>>): string {
  const variable = sshSessionVariables.find((name) => env[name]);
  return variable
    ? `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`
    : "SSH session: no\nSign-in: can differ from agy over SSH";
}

// agy 1.5.21 relays a subagent's or workflow worker's approval-gated tool calls onto the parent
// session as `<child-session-uuid>:<call-id>`, and leaves them out of session/load. The parent's
// own calls are `call_<id>`. https://github.com/getpaseo/paseo/issues/11541
const relayedSubagentToolCallId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

// COMPAT(antigravityListedSessionCwd): added in v0.19.3, remove once Antigravity CLI stops
// returning file://-stripped `/<drive>:/` and percent-encoded paths in ACP session/list
// (https://github.com/google-antigravity/antigravity-cli/issues/1861, re-check after 2027-06-01).
const PERCENT_ENCODED_BYTE = /%[0-9A-Fa-f]{2}/;
const WINDOWS_LEADING_SLASH_DRIVE = /^\/([A-Za-z]:)(?:([\\/])(.*))?$/;
const WINDOWS_UNC_SLASH_PATH = /^\/\/[^/\\]+[/\\][^/\\]+/;
const UNAVAILABLE_PATH_CODES = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL"]);
const UNKNOWN_PATH_CODES = new Set(["EACCES", "EPERM"]);

export interface ListedCwdStatResult {
  isDirectory(): boolean;
}

export interface NormalizeListedCwdOptions {
  platform?: NodeJS.Platform;
  statPath?: (target: string) => Promise<ListedCwdStatResult>;
}

type ListedCwdResolution =
  | { kind: "resolved"; cwd: string }
  | { kind: "ambiguous"; raw: string; decoded: string };

type DirectoryProbe = "directory" | "unavailable" | "unknown";

function stripWindowsTrailingSeparators(normalized: string): string {
  const root = path.win32.parse(normalized).root;
  let trimmed = normalized;
  while (trimmed.length > root.length && /[\\/]$/.test(trimmed)) {
    trimmed = trimmed.slice(0, -1);
  }
  return trimmed;
}

function repairWindowsListedCwd(value: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return value;
  const driveMatch = WINDOWS_LEADING_SLASH_DRIVE.exec(value);
  if (driveMatch) {
    const drive = driveMatch[1]!;
    const separator = driveMatch[2];
    if (!separator) return `${drive}\\`;
    const rest = driveMatch[3] ?? "";
    return stripWindowsTrailingSeparators(path.win32.normalize(`${drive}\\${rest}`));
  }
  if (WINDOWS_UNC_SLASH_PATH.test(value)) {
    return stripWindowsTrailingSeparators(path.win32.normalize(value));
  }
  return value;
}

function resolveListedCwdSync(cwd: string, platform: NodeJS.Platform): ListedCwdResolution {
  if (cwd.startsWith("file://")) {
    try {
      let normalized = fileURLToPath(cwd, { windows: platform === "win32" });
      if (platform === "win32") normalized = stripWindowsTrailingSeparators(normalized);
      return { kind: "resolved", cwd: normalized };
    } catch (error) {
      if (error instanceof TypeError || error instanceof URIError) {
        return { kind: "resolved", cwd };
      }
      throw error;
    }
  }

  const raw = repairWindowsListedCwd(cwd, platform);
  if (!PERCENT_ENCODED_BYTE.test(cwd)) {
    return { kind: "resolved", cwd: raw };
  }

  let percentDecoded: string;
  try {
    percentDecoded = decodeURIComponent(cwd);
  } catch (error) {
    if (error instanceof URIError) return { kind: "resolved", cwd: raw };
    throw error;
  }

  const decoded = repairWindowsListedCwd(percentDecoded, platform);
  if (decoded === raw) return { kind: "resolved", cwd: raw };
  return { kind: "ambiguous", raw, decoded };
}

function readFilesystemErrnoCode(error: unknown): string | null {
  if (!(error instanceof Error) || error instanceof TypeError) return null;
  if (!("code" in error) || typeof error.code !== "string") return null;
  return error.code;
}

async function probeDirectory(
  target: string,
  statPath: (target: string) => Promise<ListedCwdStatResult>,
): Promise<DirectoryProbe> {
  try {
    const info = await statPath(target);
    return info.isDirectory() ? "directory" : "unavailable";
  } catch (error) {
    const code = readFilesystemErrnoCode(error);
    if (code && UNAVAILABLE_PATH_CODES.has(code)) return "unavailable";
    if (code && UNKNOWN_PATH_CODES.has(code)) return "unknown";
    throw error;
  }
}

export async function normalizeAntigravityListedCwd(
  cwd: string,
  options: NormalizeListedCwdOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const resolved = resolveListedCwdSync(cwd, platform);
  if (resolved.kind === "resolved") return resolved.cwd;
  const statPath = options.statPath ?? stat;
  const rawProbe = await probeDirectory(resolved.raw, statPath);
  if (rawProbe !== "unavailable") return resolved.raw;
  const decodedProbe = await probeDirectory(resolved.decoded, statPath);
  return decodedProbe === "directory" ? resolved.decoded : resolved.raw;
}

interface ListenerEntry {
  active: boolean;
  listener: (event: ProviderEvent) => void;
}

type SessionsEvent = Extract<ProviderEvent, { type: "sessions" }>;

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function resolveSessionsEventSync(
  event: SessionsEvent,
  platform: NodeJS.Platform,
): SessionsEvent | null {
  let changed = false;
  const sessions = [];
  for (const session of event.sessions) {
    const resolved = resolveListedCwdSync(session.cwd, platform);
    if (resolved.kind === "ambiguous") return null;
    if (resolved.cwd !== session.cwd) {
      changed = true;
      sessions.push({ ...session, cwd: resolved.cwd });
    } else {
      sessions.push(session);
    }
  }
  if (!changed) return event;
  return { ...event, sessions };
}

async function normalizeSessionsEvent(
  event: SessionsEvent,
  options: NormalizeListedCwdOptions,
): Promise<ProviderEvent> {
  try {
    let changed = false;
    const sessions = await Promise.all(
      event.sessions.map(async (session) => {
        const cwd = await normalizeAntigravityListedCwd(session.cwd, options);
        if (cwd === session.cwd) return session;
        changed = true;
        return { ...session, cwd };
      }),
    );
    if (!changed) return event;
    return { ...event, sessions };
  } catch (error) {
    return {
      type: "request.failed",
      requestId: event.requestId,
      error: { message: formatErrorMessage(error) },
    };
  }
}

function invokeAsyncListener(listener: (event: ProviderEvent) => void, event: ProviderEvent): void {
  try {
    listener(event);
  } catch {
    // Isolate async listener throws so they neither stall queued events nor turn into request.failed.
  }
}

interface DeliverEventParams {
  recipients: readonly ListenerEntry[];
  event: ProviderEvent;
  isClosed: () => boolean;
}

interface TryDeliverSyncParams {
  recipients: readonly ListenerEntry[];
  event: ProviderEvent;
  platform: NodeJS.Platform;
  isClosed: () => boolean;
}

interface QueuedDeliveryParams {
  previous: Promise<void>;
  recipients: readonly ListenerEntry[];
  event: ProviderEvent;
}

function deliverEventSync({ recipients, event, isClosed }: DeliverEventParams): void {
  for (const entry of recipients) {
    if (isClosed() || !entry.active) continue;
    entry.listener(event);
  }
}

function deliverEventAsync({ recipients, event, isClosed }: DeliverEventParams): void {
  for (const entry of recipients) {
    if (isClosed() || !entry.active) continue;
    invokeAsyncListener(entry.listener, event);
  }
}

function resolveEventSync(event: ProviderEvent, platform: NodeJS.Platform): ProviderEvent | null {
  if (event.type !== "sessions") return event;
  return resolveSessionsEventSync(event, platform);
}

function tryDeliverSync({ recipients, event, platform, isClosed }: TryDeliverSyncParams): boolean {
  const syncEvent = resolveEventSync(event, platform);
  if (syncEvent === null) return false;
  deliverEventSync({ recipients, event: syncEvent, isClosed });
  return true;
}

async function resolveQueuedEvent(
  event: ProviderEvent,
  options: NormalizeListedCwdOptions,
): Promise<ProviderEvent> {
  if (event.type !== "sessions") return event;
  return await normalizeSessionsEvent(event, options);
}

export function wrapListedSessionCwdConnection(
  connection: ProviderConnection,
  options: NormalizeListedCwdOptions = {},
): ProviderConnection {
  const platform = options.platform ?? process.platform;
  const listeners = new Set<ListenerEntry>();
  let closed = false;
  let closePromise: Promise<void> | null = null;
  let pending: Promise<void> | null = null;
  function isClosed(): boolean {
    return closed;
  }

  function clearPending(promise: Promise<void>): void {
    if (pending === promise) pending = null;
  }

  async function runQueuedDelivery({
    previous,
    recipients,
    event,
  }: QueuedDeliveryParams): Promise<void> {
    await previous;
    if (closed) return;
    const delivered = await resolveQueuedEvent(event, options);
    if (closed) return;
    deliverEventAsync({ recipients, event: delivered, isClosed });
  }

  function handleUpstreamEvent(event: ProviderEvent): void {
    if (closed || listeners.size === 0) return;
    const recipients = [...listeners];
    if (pending === null && tryDeliverSync({ recipients, event, platform, isClosed })) return;
    const previous = pending ?? Promise.resolve();
    const next = runQueuedDelivery({ previous, recipients, event }).finally(() =>
      clearPending(next),
    );
    pending = next;
  }

  const upstreamUnsubscribe = connection.onEvent(handleUpstreamEvent);

  return {
    version: connection.version,
    capabilities: connection.capabilities,
    send: (input) => connection.send(input),
    onEvent(listener) {
      if (closed) return () => {};
      const entry: ListenerEntry = { active: true, listener };
      listeners.add(entry);
      return () => {
        entry.active = false;
        listeners.delete(entry);
      };
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      upstreamUnsubscribe();
      for (const entry of listeners) entry.active = false;
      listeners.clear();
      closePromise = connection.close();
      return closePromise;
    },
  };
}

export function createAntigravityProvider(): ProviderRegistration {
  const provider = runAcpProvider({
    id: "antigravity",
    label: "Antigravity",
    description: "Antigravity CLI on your host",
    icon: "icon.svg",
    command: ["agy", "acp"],
    acpOptions: {
      // agy 1.5.14 lists thinking options for the selected model only, and none for Orchestrator.
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      loadReplayQuietPeriodMs: 200,
      includeToolCall: (toolCall) => !relayedSubagentToolCallId.test(toolCall.id),
      // COMPAT(antigravityAcpV1DeferredTurn): added in v0.18.0, remove once Antigravity CLI supports ACP v2 state_update.
      deferTurnOnRunningTools: {
        keepsTurnOpen(toolCall) {
          const input = toolCall.input;
          if (typeof input !== "object" || input === null || Array.isArray(input)) return true;
          if (input.IsDaemon === true) return false;

          // agy leaves recurring schedules in progress after registering them.
          const recurringSchedule =
            toolCall.name === "schedule" &&
            typeof input.CronExpression === "string" &&
            input.CronExpression.trim().length > 0;
          return !recurringSchedule;
        },
      },
      autoAcceptMode: {
        mode: {
          id: "full-access",
          label: "Full access",
          description: "Approve tool requests without asking.",
          icon: "ShieldOff",
          colorTier: "dangerous",
          permissionTier: "dangerous",
        },
        nativeMode: "default",
        default: true,
      },
    },
    transformers: [antigravity],
  });
  return {
    ...provider,
    async connect(request) {
      return wrapListedSessionCwdConnection(await provider.connect(request));
    },
    docsUrl: "https://paseo.sh/docs/supported-providers/antigravity#troubleshooting",
    // agy documents no update command and no release source, so there is nothing to check or run.
    installation: {
      installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        const version = await readAgyVersion(launch, signal);
        return version ? { status: "installed", version } : { status: "installed" };
      },
    },
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic: `Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.`,
        };
      }
      // A sign-in problem can stop ACP from starting, so the report says which sign-in either way.
      const signIn = describeSignIn(launch.env);
      let version: string | undefined;
      try {
        version = await readAgyVersion(launch);
      } catch {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${signIn}`,
        };
      }
      if (!version) {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${signIn}`,
        };
      }
      const parsed = parseSemverTriplet(version);
      if (parsed && !isVersionAtLeast(parsed, MIN_AGY_VERSION)) {
        return {
          available: false,
          diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Update Antigravity CLI to ${MIN_AGY_VERSION_LABEL} or later (earlier versions restrict model access for ACP clients).\n${signIn}`,
        };
      }
      return { available: true, diagnostic: signIn };
    },
  };
}
