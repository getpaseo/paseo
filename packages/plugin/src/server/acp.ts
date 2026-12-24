import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  ProviderCatalog,
  ProviderCatalogOptions,
  ProviderCatalogRefreshMode,
  ProviderCommand,
  McpToolIdentity,
  ProviderConfigState,
  ProviderError,
  ProviderEvent,
  ProviderLaunch,
  ProviderMode,
  ProviderNotice,
  ProviderPersistence,
  ProviderRegistration,
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "./provider.js";
import { createAcpProviderConnection } from "./acp-internal/connection.js";

export { parseMcpToolName } from "@getpaseo/protocol/mcp-tool-name";

interface RunAcpProviderBaseOptions {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  catalogRefresh?: ProviderCatalogRefreshMode;
  acpOptions?: AcpOptions;
  transformers?: readonly AcpTransformer[];
}

export type RunAcpProviderOptions = RunAcpProviderBaseOptions &
  (
    | { command: readonly [string, ...string[]]; connector?: never }
    | { connector: AcpConnector; command?: never }
  );

export type AcpStreamMessage =
  | { jsonrpc: "2.0"; id: string | number | null; method: string; params?: unknown }
  | { jsonrpc: "2.0"; method: string; params?: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | {
      jsonrpc: "2.0";
      id: string | number | null;
      error: { code: number; message: string; data?: unknown };
    };

export interface AcpStream {
  writable: WritableStream<AcpStreamMessage>;
  readable: ReadableStream<AcpStreamMessage>;
}

export type AcpConnector = () => AcpStream | Promise<AcpStream>;

export interface AcpOptions {
  protocol?: "auto" | "v1";
  startupTimeoutMs?: number;
  /** How long Stop waits for an in-flight prompt to settle after `session/cancel` before retiring the process. Defaults to 10_000ms. */
  interruptGraceMs?: number;
  /** How long forced process termination waits after SIGTERM before sending SIGKILL. Defaults to 2_000ms. */
  interruptKillGraceMs?: number;
  /** Global discovery returns an empty catalog without spawning a process or opening a session. */
  workspaceOnlyCatalog?: boolean;
  /**
   * For an agent that lists thinking options only for the selected model: discovery selects each
   * model in turn and records the thinking options the agent lists for it, or none.
   */
  perModelThinkingOptions?: boolean;
  waitForInitialCommands?: boolean;
  initialCommandsTimeoutMs?: number;
  /**
   * For an agent that streams history after its session/load response: publish the session
   * as ready once this long passes without a history update.
   */
  loadReplayQuietPeriodMs?: number;
  /** Select agents that finish replay before returning the session/load response. */
  loadReplayEndsAtResponse?: (agentInfo: InitializeResponse["agentInfo"]) => boolean;
  /**
   * Advertise conversation rewind for agents that can fork a session after an earlier agent
   * step. ACP has no standard rewind method: the adapter sends `session/fork` with
   * `_meta.<forkMetaKey> = { messageId }` and rebinds the session to the fork it returns.
   */
  conversationRewind?: {
    /** `_meta` key in `session/fork`; its value is `{ messageId }` of an agent step. */
    forkMetaKey: string;
    /** Only advertise when the agent honors per-turn forking, checked after initialize. */
    supports?: (agentInfo: InitializeResponse["agentInfo"]) => boolean;
  };
  /**
   * Predicate deciding whether a tool call belongs in the session's timeline, asked once per call
   * on its first update. An excluded call still backs permission requests, but adds no timeline
   * row, does not end the streamed message, does not clear `lastAssistantMessage`, and does not
   * keep the turn open. Defaults to all tool calls.
   */
  includeToolCall?: (toolCall: AcpToolCallSnapshot) => boolean;
  /**
   * Keep a turn open after `end_turn` while qualifying tool calls are still running,
   * settling once those tools finish and the agent finishes its follow-up reply.
   */
  deferTurnOnRunningTools?: {
    /** Delay after `usage_update` closes a follow-up reply before settling. Defaults to 500ms. */
    settleDelayMs?: number;
    /** Quiet limit after qualifying tools finish if no reply settles via `usage_update`. Defaults to 120_000ms. */
    quietLimitMs?: number;
    /** Predicate deciding whether an open tool call keeps the turn open. Defaults to all running tools. */
    keepsTurnOpen?: (toolCall: AcpToolCallSnapshot) => boolean;
    /**
     * Allow up to two concurrent `session/prompt` requests when a steer joins the running turn,
     * dispatching additional steers in submission order once earlier responses and updates drain.
     * Only enable this for agents that accept a follow-up before answering the previous prompt.
     *
     * Turn-settlement guarantees when enabled:
     * - Explicit Stop cancels the turn even if an in-flight prompt returns `end_turn` while
     *   draining, and emits failure notices for accepted steers that were never sent.
     * - Turn-level failures (including `turnEnd` transformer failures and transport exits) fail
     *   the turn and emit failure notices for unsent queued steers; an individual steer RPC
     *   rejection notifies only that steer and lets the turn continue.
     * - Among successful steer replies, the latest by submission order decides between normal
     *   completion and a non-`end_turn` limit (such as `max_tokens`). A limit on the original
     *   prompt stands. Cancellation and turn-level failures take precedence over both.
     */
    steerPendingPrompt?: boolean;
  };
  /** An unattended mode that approves ACP allow-once requests in the specified native mode. */
  autoAcceptMode?: {
    mode: Omit<ProviderMode, "isUnattended">;
    nativeMode: string;
    default?: boolean;
  };
  /**
   * Per-mode metadata (permission tier, icon, unattended flag, color tier) applied to
   * discovered catalogs and session config updates, folded into the default catalog cache key.
   */
  modeMetadata?: Readonly<Record<string, AcpModeMetadata>>;
}

export type AcpModeMetadata = Partial<Omit<ProviderMode, "id">>;

export interface AcpContext {
  sessionId: string;
}

export interface AcpTurnEndContext extends AcpContext {
  /** The ACP `stopReason` of the reply. */
  stopReason: string;
  /**
   * Text of the assistant message that ended the reply. Absent when a tool call, tool call update,
   * thought or plan came after the last message, or when the reply had no message.
   */
  lastAssistantMessage?: string;
}

export interface AcpConfigAccess {
  read(): Promise<Readonly<Record<string, JsonValue>>>;
  set(id: string, value: JsonValue): Promise<void>;
}

/** Sends an ACP extension request to the agent. Rejects with the agent's JSON-RPC error. */
export type AcpRequest = (method: string, params: JsonValue) => Promise<JsonValue>;

export interface AcpDiscoveryContext extends AcpContext {
  config: AcpConfigAccess;
  request: AcpRequest;
}

export interface AcpConfigureContext extends AcpContext {
  config: AcpConfigAccess;
  request: AcpRequest;
  catalog(): ProviderCatalog;
  apply(change: AcpConfigChange): Promise<void>;
}

export type AcpConfigChange =
  | { target: "model"; value: string | null }
  | { target: "mode"; value: string | null }
  | { target: "thinking"; value: string | null }
  | { target: "setting"; id: string; value: JsonValue };

export interface AcpToolCallContext extends AcpContext {
  mcpServerNames?: readonly string[];
  /** The call as Paseo last presented it, after every transformer. Absent on its first update. */
  previous?: AcpToolCallSnapshot;
  /**
   * Set by the ACP runtime to `true` when the incoming update supplied a `content` field (either
   * replacement blocks or explicit `null` to clear) and `false` when `content` was omitted and
   * carried forward from earlier updates. Optional on the interface so standalone transformer tests
   * constructing `{ sessionId }` remain compatible.
   */
  contentUpdated?: boolean;
}

export interface AcpToolCallTimelineResult {
  items: readonly ProviderTimelineItem[];
}

export interface AcpToolCallSnapshot {
  id: string;
  name?: string;
  /**
   * The MCP tool this call goes to. Paseo reads it from a `name` spelled `mcp__server__tool`,
   * `mcp_server_tool` or `server.tool` for a server it supplied to the session.
   */
  mcp?: McpToolIdentity;
  title: string;
  kind?: string;
  status: "pending" | "in_progress" | "completed" | "failed";
  /** The call's ACP `rawInput`. */
  input: JsonValue;
  /** The call's ACP `rawOutput`. */
  output: JsonValue;
  /** The call's ACP `content` blocks. An update that sends `content` replaces them. */
  content?: JsonValue;
  locations: readonly string[];
  /** The row Paseo shows. Without it, Paseo builds the standard row for the call's ACP `kind`. */
  detail?: ProviderToolCallDetail;
}

export type AcpVendorUpdate =
  | { type: "commands"; commands: readonly ProviderCommand[] }
  | { type: "config"; config: ProviderConfigState }
  | { type: "timeline"; item: ProviderTimelineItem }
  | { type: "notice"; notice: ProviderNotice };

export type AcpSessionObserverEvent =
  | (Omit<Extract<ProviderEvent, { type: "session.opened" }>, "parentSessionId" | "restoration"> & {
      parentSessionId: string;
      restoration: "parent";
    })
  | Extract<ProviderEvent, { type: "timeline.item" }>
  | Extract<ProviderEvent, { type: "session.turn" }>
  | Extract<ProviderEvent, { type: "session.closed" }>;

export interface AcpSessionObserverContext extends AcpContext {
  nativeSessionId: string;
  cwd: string;
  launch?: ProviderLaunch;
  wrap?: readonly [string, ...string[]];
  /** "replay" only when an existing native session was loaded; otherwise "skip". */
  history: "replay" | "skip";
  /**
   * Publishes an event. A `session.opened` beneath a session that is closed or did not advertise
   * `session.subsession` is dropped and logged, and closing a session closes its open descendants,
   * so an observer cannot leave the host with an orphaned session.
   */
  emit(event: AcpSessionObserverEvent): void;
}

/**
 * Session-scoped observer created by `AcpTransformer.createSessionObserver`.
 * Errors thrown or rejected by any observer hook are logged and isolated so an observer cannot
 * disrupt the parent ACP session or sibling observers.
 */
export interface AcpSessionObserver {
  onToolCall?(toolCall: AcpToolCallSnapshot): void;
  onTurnEnd?(outcome: {
    turnId: string;
    state: "completed" | "failed" | "canceled";
    error?: ProviderError;
  }): void;
  /**
   * Called once during `session.open`, after any history replay settles and before `session.ready`.
   * Await setup or replay finalization that must finish before the first prompt can arrive.
   */
  onReady?(): Promise<void> | void;
  onClose?(): Promise<void> | void;
}

export interface AcpTransformer {
  /** Observes a session's lifecycle and publishes provider subsessions or companion timeline updates. */
  createSessionObserver?(context: AcpSessionObserverContext): AcpSessionObserver | null | undefined;
  /** Decode an older saved session and supply extension metadata for session/new or session/load. */
  sessionOpen?(context: {
    persistence?: ProviderPersistence;
    systemPrompt?: string;
    agentMetadata: JsonValue;
  }): { sessionId?: string; metadata?: Readonly<Record<string, JsonValue>> };

  discover?(
    catalog: ProviderCatalog,
    context: AcpDiscoveryContext,
  ): Promise<ProviderCatalog> | ProviderCatalog;
  configure?(change: AcpConfigChange, context: AcpConfigureContext): Promise<"handled" | "pass">;
  /** Rewrites every session config snapshot before Paseo sees it. */
  config?(state: ProviderConfigState, context: AcpContext): ProviderConfigState;
  /** Rewrites each advertised ACP slash command before Paseo sees it. */
  command?(command: ProviderCommand, context: AcpContext): ProviderCommand;
  notification?(
    notification: { method: string; params: JsonValue },
    context: AcpContext,
  ): AcpVendorUpdate | readonly AcpVendorUpdate[] | null;
  /** Rewrites each update of a tool call, merged with the call's earlier updates. */
  toolCall?(toolCall: AcpToolCallSnapshot, context: AcpToolCallContext): AcpToolCallSnapshot;
  /**
   * Replaces a tool call update with canonical timeline items (for example turning a vendor
   * step-tracking tool into a `todo` item). Runs after all `toolCall` rewrites; the first
   * transformer returning a non-`undefined` result wins (including `{ items: [] }`). Return
   * `undefined` to keep the standard tool row, `{ items: [] }` to suppress this update without
   * emitting a row, or `{ items }` to emit replacement timeline items.
   */
  toolCallTimeline?(
    toolCall: AcpToolCallSnapshot,
    context: AcpToolCallContext,
  ): AcpToolCallTimelineResult | undefined;
  /**
   * Inspects an agent reply that resolved without being canceled, before Paseo accepts it.
   * Return `{ state: "failed", error }` to report it as a failure. It can run more than once
   * in a turn, so keep it free of side effects.
   */
  turnEnd?(
    context: AcpTurnEndContext,
  ): { state: "failed"; error: ProviderError } | null | undefined;
}

function modeMetadataCacheInput(acpOptions?: AcpOptions): unknown {
  const modeEntries = acpOptions?.modeMetadata
    ? Object.entries(acpOptions.modeMetadata).sort(([a], [b]) => a.localeCompare(b))
    : undefined;
  const autoAccept = acpOptions?.autoAcceptMode?.mode;
  if (!modeEntries && !autoAccept) return undefined;
  return { modeMetadata: modeEntries, autoAccept };
}

function buildDefaultAcpCatalogCacheKey(
  options: ProviderCatalogOptions,
  acpOptions?: AcpOptions,
): string {
  const modeInput = modeMetadataCacheInput(acpOptions);
  if (!options.launch) {
    return modeInput
      ? createHash("sha256")
          .update(JSON.stringify(["acp:connector/1", modeInput]))
          .digest("hex")
      : "acp:connector";
  }
  const env = Object.entries(options.launch.env).sort(([a], [b]) => a.localeCompare(b));
  const payload = modeInput
    ? ["acp:global/1", options.launch.command, options.launch.args, env, modeInput]
    : ["acp:global/1", options.launch.command, options.launch.args, env];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function runAcpProvider(options: RunAcpProviderOptions): ProviderRegistration {
  const hasCommand = options.command !== undefined;
  const hasConnector = options.connector !== undefined;
  if (hasCommand === hasConnector) {
    throw new Error("ACP provider requires exactly one command or SDK connector");
  }
  if (options.command && (options.command.length === 0 || options.command[0].trim().length === 0)) {
    throw new Error("ACP provider command must contain an executable");
  }
  const workspaceOnlyCatalog = options.acpOptions?.workspaceOnlyCatalog === true;
  return {
    id: options.id,
    label: options.label,
    description: options.description,
    icon: options.icon,
    command: options.command,
    catalogRefresh: options.catalogRefresh ?? "on_demand",
    ...(workspaceOnlyCatalog
      ? {}
      : {
          async getCatalogCacheKey(catalogOptions) {
            // Command probes spawn in the workspace. Fail key resolution locally before
            // a missing directory can turn a shared catalog into a launch error.
            if (hasCommand && catalogOptions.scope === "workspace") {
              const directory = await stat(catalogOptions.cwd);
              if (!directory.isDirectory()) {
                throw new Error(`Not a directory: ${catalogOptions.cwd}`);
              }
            }
            return buildDefaultAcpCatalogCacheKey(catalogOptions, options.acpOptions);
          },
        }),
    // Each command-based session spawns its own process, so it can run behind that session's wrap.
    ...(hasCommand ? { launchWrap: true } : {}),
    connect(request) {
      return createAcpProviderConnection(options, request);
    },
  };
}
