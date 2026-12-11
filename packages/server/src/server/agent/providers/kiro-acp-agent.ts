import { homedir } from "node:os";
import { basename } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

import { createRealpathAwarePathMatcher } from "../../../utils/path.js";
import { execCommand } from "../../../utils/spawn.js";
import type { ACPExtensionCommandsParser } from "./acp-agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import { createProviderEnvSpec } from "../provider-launch-config.js";
import type {
  AgentSlashCommand,
  AgentSlashCommandKind,
  ImportableProviderSession,
  ListImportableSessionsOptions,
} from "../agent-sdk-types.js";

interface KiroACPAgentClientOptions {
  logger: Logger;
  command: [string, ...string[]];
  env?: Record<string, string>;
  providerId?: string;
  label?: string;
}

// Kiro CLI publishes its slash commands and skills asynchronously through the
// `_kiro.dev/commands/available` extension notification shortly after
// `session/new` resolves. Wait for that first batch so listCommands() doesn't
// resolve to an empty list before Kiro has reported its commands.
const KIRO_INITIAL_COMMANDS_WAIT_TIMEOUT_MS = 10_000;

// ACP extension method (per the `_`-prefixed vendor namespace convention) that
// Kiro CLI uses to publish its slash commands and skills after session/new.
const KIRO_COMMANDS_AVAILABLE_METHOD = "_kiro.dev/commands/available";

const kiroChatListingSchema = z.array(
  z.object({ cwd: z.string().min(1), sessions: z.array(z.unknown()) }),
);
const kiroChatSessionSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string().nullish(),
  updatedAt: z.string().datetime({ offset: true }),
  messageCount: z.number().nonnegative(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

// Maps a `_kiro.dev/commands/available` payload onto Paseo slash commands.
// Kiro reports built-in slash commands under `commands` (names arrive with a
// leading "/", e.g. "/agent") and skills/prompts under `prompts` (names without
// a slash, tagged with a `skill:` serverName). Paseo stores command names
// without the leading slash — the composer prepends it on insertion.
function mapKiroAvailableCommands(params: Record<string, unknown>): AgentSlashCommand[] {
  const result: AgentSlashCommand[] = [];
  const seen = new Set<string>();

  const pushEntry = (entry: unknown): void => {
    if (!isRecord(entry)) {
      return;
    }
    const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
    const name = rawName.replace(/^\/+/, "");
    if (!name || seen.has(name)) {
      return;
    }
    seen.add(name);

    const description = typeof entry.description === "string" ? entry.description : "";
    const meta = isRecord(entry.meta) ? entry.meta : null;
    const argumentHint = meta && typeof meta.hint === "string" ? meta.hint : "";
    const serverName = typeof entry.serverName === "string" ? entry.serverName : "";
    const kind: AgentSlashCommandKind = serverName.startsWith("skill:") ? "skill" : "command";

    result.push({ name, description, argumentHint, kind });
  };

  if (Array.isArray(params.commands)) {
    for (const entry of params.commands) {
      pushEntry(entry);
    }
  }
  if (Array.isArray(params.prompts)) {
    for (const entry of params.prompts) {
      pushEntry(entry);
    }
  }

  return result;
}

// Provider-specific parser injected into the generic ACP session via the
// `extensionCommandsParser` option (mirrors how Cursor/Copilot inject their
// behavior through constructor options). Kiro advertises its slash commands and
// skills through the `_kiro.dev/commands/available` extension notification
// instead of the standard `available_commands_update` session update; this
// recognizes that one method and returns the parsed commands (possibly empty),
// or null for any other notification so the base session ignores it.
export const parseKiroExtensionCommands: ACPExtensionCommandsParser = (method, params) => {
  if (method !== KIRO_COMMANDS_AVAILABLE_METHOD) {
    return null;
  }
  return mapKiroAvailableCommands(params);
};

export class KiroACPAgentClient extends GenericACPAgentClient {
  private readonly acpIndex: number;
  private readonly v3Client?: GenericACPAgentClient;
  private readonly v2Client?: GenericACPAgentClient;

  constructor(options: KiroACPAgentClientOptions) {
    const clientOptions = {
      ...options,
      waitForInitialCommands: true,
      initialCommandsWaitTimeoutMs: KIRO_INITIAL_COMMANDS_WAIT_TIMEOUT_MS,
      extensionCommandsParser: parseKiroExtensionCommands,
    };
    super(clientOptions);

    this.acpIndex = options.command.indexOf("acp", 1);
    if (this.acpIndex < 0) return;

    const acpArgs = options.command.slice(this.acpIndex + 1);
    const engineFlag = acpArgs.findIndex(
      (arg) => arg === "--agent-engine" || arg.startsWith("--agent-engine="),
    );
    const engine =
      acpArgs[engineFlag] === "--agent-engine"
        ? acpArgs[engineFlag + 1]
        : acpArgs[engineFlag]?.split("=")[1];
    if (engineFlag >= 0) {
      acpArgs.splice(engineFlag, acpArgs[engineFlag] === "--agent-engine" ? 2 : 1);
    }
    const [executable, ...prefix] = options.command.slice(0, this.acpIndex + 1);
    this.v3Client = new GenericACPAgentClient({
      ...clientOptions,
      command: [executable, ...prefix, ...acpArgs, "--agent-engine=v3"],
    });
    // Keep the original v2 launch on releases that predate --agent-engine.
    if (engine === "v3") {
      this.v2Client = new GenericACPAgentClient({
        ...clientOptions,
        command: [executable, ...prefix, ...acpArgs, "--agent-engine=v2"],
      });
    }
  }

  override async resumeSession(...args: Parameters<GenericACPAgentClient["resumeSession"]>) {
    // Kiro V3 uses sess_ handles. The V3 engine can accept a V2 handle and open
    // an empty session, so an ACP success response alone cannot choose the engine.
    const client = args[0].sessionId.startsWith("sess_") ? this.v3Client : this.v2Client;
    return client ? client.resumeSession(...args) : super.resumeSession(...args);
  }

  override async listImportableSessions(
    options?: ListImportableSessionsOptions,
  ): Promise<ImportableProviderSession[]> {
    if (!this.v3Client) return super.listImportableSessions(options);

    const [legacy, v3] = await Promise.allSettled([
      this.listChatSessions(options),
      this.v3Client.listImportableSessions(options),
    ]);
    options?.signal?.throwIfAborted();
    if (legacy.status === "rejected" && v3.status === "rejected") {
      throw new Error("Kiro CLI could not list sessions");
    }

    const sessions = new Map<string, ImportableProviderSession>();
    for (const result of [legacy, v3]) {
      if (result.status === "fulfilled") {
        for (const session of result.value) sessions.set(session.providerHandleId, session);
      }
    }
    const query = options?.query?.trim().toLowerCase();
    const scanLimit = Math.min(options?.scanLimit ?? 500, 500);
    return [...sessions.values()]
      .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
      .slice(0, scanLimit)
      .filter(
        (session) =>
          !query ||
          [
            session.title,
            session.firstPromptPreview,
            session.lastPromptPreview,
            basename(session.cwd.replaceAll("\\", "/")),
          ].some((value) => value?.toLowerCase().includes(query)),
      )
      .slice(0, options?.limit ?? scanLimit);
  }

  private async listChatSessions(options?: ListImportableSessionsOptions) {
    // Kiro V2 does not advertise ACP session/list, but its CLI lists those
    // saved sessions without loading them or depending on its on-disk layout.
    const [executable, ...prefix] = this.defaultCommand.slice(0, this.acpIndex);
    const { stdout } = await execCommand(
      executable,
      [...prefix, "chat", "--list-sessions", "--all-cwds", "--format", "json"],
      {
        ...createProviderEnvSpec({ runtimeSettings: this.runtimeSettings }),
        cwd: homedir(),
        maxBuffer: 8 * 1024 * 1024,
        timeout: 5_000,
        signal: options?.signal,
      },
    );
    const groups = kiroChatListingSchema.parse(JSON.parse(stdout));
    const matchesCwd = options?.cwd ? createRealpathAwarePathMatcher(options.cwd) : null;
    const sessions: ImportableProviderSession[] = [];
    for (const group of groups) {
      if (matchesCwd && !matchesCwd(group.cwd)) continue;
      for (const entry of group.sessions) {
        const parsed = kiroChatSessionSchema.safeParse(entry);
        if (!parsed.success || parsed.data.messageCount === 0) continue;
        const session = parsed.data;
        sessions.push({
          providerHandleId: session.sessionId,
          cwd: group.cwd,
          title: session.title ?? null,
          firstPromptPreview: null,
          lastPromptPreview: null,
          lastActivityAt: new Date(session.updatedAt),
        });
      }
    }
    return sessions;
  }
}
