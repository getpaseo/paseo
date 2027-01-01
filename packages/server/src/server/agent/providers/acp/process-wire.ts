import type {
  AgentCapabilities,
  AnyMessage,
  SessionConfigOption,
  SessionModelState,
  SessionModeState,
} from "@agentclientprotocol/sdk";
import { z } from "zod";
import {
  OUTPUT_OFFSET_KEY,
  REPLAY_END_TYPE,
  type AgentProcessHost,
} from "../../agent-process/agent-process-host.js";
import type { AgentSlashCommand } from "../../agent-sdk-types.js";
import { REQUEST_IDS_PER_DAEMON } from "../../agent-process/json-rpc-process.js";

/** Extension notifications the wire adds, so the ACP connection delivers them in order. */
export const REPLAY_END_METHOD = "_paseo/replay_end";
export const EARLIER_PROMPT_RESPONSE_METHOD = "_paseo/earlier_prompt_response";

/** Paseo wrote these itself, from values the ACP SDK had validated. */
const saved = <T>() => z.custom<T>((value) => value !== undefined);

/** What the agent told Paseo before the output a takeover replays. */
const AcpSessionStateSchema = z.object({
  sessionId: z.string(),
  agentCapabilities: saved<AgentCapabilities | null>(),
  modes: saved<SessionModeState | null>(),
  models: saved<SessionModelState["availableModels"] | null>(),
  configOptions: saved<SessionConfigOption[]>(),
  mode: z.string().nullable(),
  model: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  title: z.string().nullable(),
  commands: saved<AgentSlashCommand[]>(),
});
export type AcpSessionState = z.infer<typeof AcpSessionStateSchema>;

const AcpProcessNotesSchema = z.object({
  requestIdBase: z.number().int().nonnegative(),
  promptRequestId: z.number().int().nullable(),
  session: AcpSessionStateSchema,
});

/** Session updates that change what `AcpSessionState` holds. */
const STATE_UPDATES = new Set([
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "available_commands_update",
]);

interface AcpProcessWireOptions {
  host: AgentProcessHost;
  /** Everything up to `offset` was dispatched. */
  onDispatched(offset: number, change: { session: boolean }): void;
}

type RpcResponse = AnyMessage & { id: number; result?: unknown; error?: unknown };

function isResponse(message: AnyMessage): message is RpcResponse {
  return !("method" in message) && "id" in message && typeof message.id === "number";
}

/**
 * Carries one daemon's ACP messages to and from a process that outlives it. The SDK numbers its
 * requests from zero in every daemon, so the wire moves them past those of earlier daemons.
 */
export class AcpProcessWire {
  /** The session as an earlier daemon left it, when its process is taken over. */
  readonly interruptedSession: AcpSessionState | null;
  private readonly requestIdBase: number;
  private promptRequestId: number | null;
  private savedSession = "";
  private dispatched: number | null = null;
  private sessionChanged = false;

  constructor(private readonly options: AcpProcessWireOptions) {
    const { interrupted } = options.host;
    const notes = interrupted ? AcpProcessNotesSchema.parse(interrupted.notes) : null;
    this.requestIdBase = notes ? notes.requestIdBase + REQUEST_IDS_PER_DAEMON : 0;
    this.promptRequestId = notes?.promptRequestId ?? null;
    this.interruptedSession = notes?.session ?? null;
  }

  /** Call once the process is open, before the first request to it. */
  opened(): void {
    this.options.host.note({
      requestIdBase: this.requestIdBase,
      promptRequestId: this.promptRequestId,
    });
  }

  saveSession(session: AcpSessionState): void {
    const serialized = JSON.stringify(session);
    if (serialized === this.savedSession) return;
    this.savedSession = serialized;
    this.options.host.note({ session });
  }

  outgoing(message: AnyMessage): AnyMessage {
    if (!("method" in message) || !("id" in message) || typeof message.id !== "number") {
      return message;
    }
    const id = message.id + this.requestIdBase;
    if (message.method === "session/prompt") {
      this.promptRequestId = id;
      this.options.host.note({ promptRequestId: id });
    }
    return { ...message, id };
  }

  /** The message to dispatch, or undefined to drop it. */
  incoming(message: AnyMessage): AnyMessage | undefined {
    if ("type" in message && message.type === REPLAY_END_TYPE) {
      return { jsonrpc: "2.0", method: REPLAY_END_METHOD, params: {} };
    }
    const offset = (message as Record<string, unknown>)[OUTPUT_OFFSET_KEY];
    if (typeof offset === "number") this.noteDispatch(message, offset);
    if (isResponse(message)) return this.incomingResponse(message);
    if ("method" in message && message.method === "session/update") {
      const params = message.params as { _meta?: Record<string, unknown> | null };
      return {
        ...message,
        params: { ...params, _meta: { ...params._meta, [OUTPUT_OFFSET_KEY]: offset } },
      };
    }
    return message;
  }

  private incomingResponse(message: RpcResponse): AnyMessage | undefined {
    if (message.id >= this.requestIdBase) {
      return { ...message, id: message.id - this.requestIdBase } as AnyMessage;
    }
    if (message.id !== this.promptRequestId) return undefined;
    const { result, error } = message;
    return {
      jsonrpc: "2.0",
      method: EARLIER_PROMPT_RESPONSE_METHOD,
      params: { result, error },
    } as AnyMessage;
  }

  /** The SDK dispatches a message in the microtasks after it was read, so the next macrotask is after it. */
  private noteDispatch(message: AnyMessage, offset: number): void {
    if (this.dispatched === null) setImmediate(() => this.reportDispatched());
    this.dispatched = offset;
    if (!("method" in message)) {
      this.sessionChanged = true;
    } else if (message.method === "session/update") {
      const { update } = message.params as { update?: { sessionUpdate?: string } };
      this.sessionChanged ||= STATE_UPDATES.has(update?.sessionUpdate ?? "");
    } else {
      // Vendor extensions publish commands through notifications of their own.
      this.sessionChanged = true;
    }
  }

  private reportDispatched(): void {
    const offset = this.dispatched;
    if (offset === null) return;
    const change = { session: this.sessionChanged };
    this.dispatched = null;
    this.sessionChanged = false;
    this.options.onDispatched(offset, change);
  }
}
