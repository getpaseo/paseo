import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execCommand } from "@getpaseo/plugin/server";
import { runAcpProvider, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderMode,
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

type NativeModeMetadata = Pick<ProviderMode, "permissionTier" | "icon" | "isUnattended">;

// ACP modes carry no permission tier, and constrained agents cannot launch an unclassified mode.
// As of agy 1.5.25, plan only adds planning instructions: it asks before edits and commands like
// default does and runs them once approved, so it is "safe" rather than the read-only "planning".
// auto is "dangerous" because it writes files outside the workspace without asking, while staying
// attended (isUnattended: false) with neutral display color so warning color remains reserved for
// unattended full-access.
const nativeModeMetadata = new Map<string, NativeModeMetadata>([
  ["default", { permissionTier: "safe", icon: "Shield" }],
  ["plan", { permissionTier: "safe", icon: "ShieldEllipsis" }],
  ["accept-edits", { permissionTier: "moderate", icon: "ShieldPlus" }],
  ["auto", { permissionTier: "dangerous", isUnattended: false, icon: "ShieldAlert" }],
]);

const fullAccessMode = {
  id: "full-access",
  label: "Full access",
  description: "Approve tool requests without asking.",
  icon: "ShieldOff",
  colorTier: "dangerous",
  permissionTier: "dangerous",
} as const;

const modeMetadataFingerprint = createHash("sha256")
  .update(JSON.stringify([[...nativeModeMetadata.entries()], fullAccessMode]))
  .digest("hex")
  .slice(0, 12);

function decorateModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.map((mode) => {
    const metadata = nativeModeMetadata.get(mode.id);
    return metadata ? { ...mode, ...metadata } : mode;
  });
}

const antigravity: AcpTransformer = {
  discover(catalog) {
    return { ...catalog, modes: decorateModes(catalog.modes) };
  },
  config(state) {
    return { ...state, modes: decorateModes(state.modes) };
  },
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

const PERCENT_ENCODED_BYTE = /%[0-9A-Fa-f]{2}/;
const WINDOWS_LEADING_SLASH_DRIVE = /^\/[A-Za-z]:[\\/]/;
const MISSING_PATH_CODES = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL"]);
const INACCESSIBLE_PATH_CODES = new Set(["EACCES", "EPERM"]);

function hasErrnoCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.has(error.code)
  );
}

function normalizeWindowsDrivePath(value: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return value;
  const withoutLeadingSlash = WINDOWS_LEADING_SLASH_DRIVE.test(value) ? value.slice(1) : value;
  return path.win32.normalize(withoutLeadingSlash);
}

function decodeListedCwdCandidate(
  cwd: string,
  platform: NodeJS.Platform,
): { rawCandidate: string; decodedCandidate: string | null } {
  if (cwd.startsWith("file://")) {
    try {
      const fromUrl =
        platform === "win32" && process.platform !== "win32"
          ? normalizeWindowsDrivePath(decodeURIComponent(new URL(cwd).pathname), platform)
          : fileURLToPath(cwd);
      return { rawCandidate: fromUrl, decodedCandidate: fromUrl };
    } catch (error) {
      if (error instanceof TypeError || error instanceof URIError) {
        return { rawCandidate: cwd, decodedCandidate: null };
      }
      throw error;
    }
  }
  const hasLeadingSlashDrive = platform === "win32" && WINDOWS_LEADING_SLASH_DRIVE.test(cwd);
  const rawCandidate = hasLeadingSlashDrive ? normalizeWindowsDrivePath(cwd, platform) : cwd;
  if (!PERCENT_ENCODED_BYTE.test(cwd)) {
    return { rawCandidate, decodedCandidate: null };
  }
  try {
    const decoded = decodeURIComponent(cwd);
    const normalized =
      platform === "win32" ? normalizeWindowsDrivePath(decoded, platform) : decoded;
    return {
      rawCandidate,
      decodedCandidate: normalized === rawCandidate ? null : normalized,
    };
  } catch (error) {
    if (error instanceof URIError) return { rawCandidate, decodedCandidate: null };
    throw error;
  }
}

// COMPAT(antigravityEncodedSessionCwd): added in v0.18.2, remove once Antigravity CLI decodes
// file:// URIs and stops emitting leading-slash Windows drive paths (`/C:/...`) in session/list.
// agy stores workspace paths as percent-encoded file:// URIs and strips only the scheme, leaving
// Windows drive paths with a leading `/` (resolving to `C:\C:\...`) and non-ASCII/space segments
// percent-encoded.
export async function normalizeAntigravityListedCwd(
  cwd: string,
  options?: {
    platform?: NodeJS.Platform;
    statPath?: (target: string) => Promise<{ isDirectory(): boolean }>;
  },
): Promise<string> {
  const platform = options?.platform ?? process.platform;
  const statPath = options?.statPath ?? stat;
  const { rawCandidate, decodedCandidate } = decodeListedCwdCandidate(cwd, platform);
  if (decodedCandidate === null || decodedCandidate === rawCandidate) {
    return rawCandidate;
  }
  // When rawCandidate already exists on disk (e.g. a real directory literally named `foo%20bar`),
  // keep it untouched instead of redirecting to a different directory.
  try {
    await statPath(rawCandidate);
    return rawCandidate;
  } catch (error) {
    if (hasErrnoCode(error, INACCESSIBLE_PATH_CODES)) return rawCandidate;
    if (!hasErrnoCode(error, MISSING_PATH_CODES)) throw error;
  }
  try {
    return (await statPath(decodedCandidate)).isDirectory() ? decodedCandidate : rawCandidate;
  } catch (error) {
    if (hasErrnoCode(error, MISSING_PATH_CODES) || hasErrnoCode(error, INACCESSIBLE_PATH_CODES)) {
      return rawCandidate;
    }
    throw error;
  }
}

function wrapConnectionForListedSessionCwds(connection: ProviderConnection): ProviderConnection {
  return {
    get version() {
      return connection.version;
    },
    get capabilities() {
      return connection.capabilities;
    },
    send(input) {
      return connection.send(input);
    },
    onEvent(listener) {
      let active = true;
      let pending = 0;
      let chain = Promise.resolve();
      const unsubscribe = connection.onEvent((event) => {
        if (event.type !== "sessions") {
          if (pending === 0) {
            if (active) listener(event);
            return;
          }
          chain = chain.then(() => {
            if (active) listener(event);
            return undefined;
          });
          return;
        }
        pending += 1;
        chain = chain
          .then(async () => {
            const sessions = await Promise.all(
              event.sessions.map(async (session) => {
                const cwd = await normalizeAntigravityListedCwd(session.cwd);
                return cwd === session.cwd ? session : { ...session, cwd };
              }),
            );
            if (active) listener({ ...event, sessions });
            return undefined;
          })
          .catch(() => {
            if (active) listener(event);
          })
          .finally(() => {
            pending -= 1;
          });
      });
      return () => {
        active = false;
        unsubscribe();
      };
    },
    close() {
      return connection.close();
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
        mode: fullAccessMode,
        nativeMode: "default",
        default: true,
      },
    },
    transformers: [antigravity],
  });
  return {
    ...provider,
    async connect(request) {
      return wrapConnectionForListedSessionCwds(await provider.connect(request));
    },
    // An on-demand catalog is reused across Paseo upgrades with its modes as first discovered, so
    // fold the mode metadata table into the cache key to invalidate stale catalogs automatically.
    async getCatalogCacheKey(options) {
      const key = await provider.getCatalogCacheKey?.(options);
      return key && `mode-metadata:${modeMetadataFingerprint}:${key}`;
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
