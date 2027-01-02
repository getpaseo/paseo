import type {
  AcpSessionObserver,
  AcpSessionObserverContext,
  AcpToolCallPresenter,
  AcpToolCallSnapshot,
} from "@getpaseo/plugin/server/acp";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { GROK_SESSION_NOTIFICATION_METHODS } from "./session-notification.js";
import { visibleReply } from "./wrappers.js";

// Grok streams a subagent on the parent's connection: its lifecycle under the parent session ID,
// and its transcript under its own.
const UPDATE_METHODS = new Set<string>(["session/update", ...GROK_SESSION_NOTIFICATION_METHODS]);

type JsonValue = AcpToolCallSnapshot["input"];

type Outcome = "completed" | "failed" | "canceled";

const OUTCOMES: Readonly<Record<string, Outcome>> = {
  completed: "completed",
  success: "completed",
  failed: "failed",
  error: "failed",
  cancelled: "canceled",
  canceled: "canceled",
  killed: "canceled",
  stopped: "canceled",
};

const CHUNK_KINDS = {
  user_message_chunk: "user_message",
  agent_thought_chunk: "reasoning",
  agent_message_chunk: "assistant_message",
} as const;

type ChunkKind = (typeof CHUNK_KINDS)[keyof typeof CHUNK_KINDS];

const optionalText = z.string().nullish().catch(undefined);

const notificationSchema = z.object({
  sessionId: z.string(),
  update: z.looseObject({ sessionUpdate: z.string() }),
  _meta: z.unknown().optional(),
});

const spawnedSchema = z.object({
  subagent_id: z.string(),
  child_session_id: optionalText,
  parent_session_id: optionalText,
  subagent_type: optionalText,
  description: optionalText,
});

const finishedSchema = z.object({
  subagent_id: z.string(),
  child_session_id: optionalText,
  status: z.string(),
  output: optionalText,
  error: optionalText,
});

type Finish = z.infer<typeof finishedSchema>;

// A loaded history puts the finish of a subagent that had finished on its spawn.
const recordedSpawnSchema = z.object({
  "x.ai/replaySubagentFinish": z.object({ update: finishedSchema }),
});

const chunkSchema = z.object({
  content: z.object({ type: z.literal("text"), text: z.string() }),
  _meta: z.object({ hideFromScrollback: z.boolean() }).nullish().catch(undefined),
});

function outcomeOf(finish: Finish): Outcome {
  return OUTCOMES[finish.status] ?? (finish.error ? "failed" : "completed");
}

interface Message {
  kind: ChunkKind;
  id: string;
  text: string;
  /** The text of the row as last published. */
  shown: string;
}

/** One subagent's session: its turn and the rows it streams. */
class Subagent {
  /**
   * How the loaded history says this ended. The transcript is still streaming when it arrives, and
   * Grok sends the finish again after it, so the turn stays open until then.
   */
  recordedFinish: Finish | undefined;
  private turn = 0;
  private running = false;
  /** Whether the rows this turn's outcome adds to the transcript are published. */
  private reported = false;
  /** The last reply text published this turn. */
  private lastReply = "";
  /** False once a tool call follows the last reply, so the turn still owes its answer. */
  private replied = false;
  private message: Message | null = null;
  private messageCount = 0;
  private readonly toolCalls = new Set<string>();
  /** Holds the turn's tool payloads, so it is dropped when the turn ends. */
  private presenter: AcpToolCallPresenter | null = null;
  private readonly openRows = new Map<
    string,
    Extract<ProviderTimelineItem, { type: "tool_call" }>
  >();

  constructor(
    readonly sessionId: string,
    private readonly context: AcpSessionObserverContext,
  ) {}

  start(): void {
    if (this.running) return;
    this.turn += 1;
    this.running = true;
    this.reported = false;
    this.replied = false;
    this.lastReply = "";
    this.context.emit({ ...this.turnEvent(), state: "started" });
  }

  chunk(kind: ChunkKind, text: string): void {
    if (this.message?.kind !== kind) {
      this.endMessage();
      this.messageCount += 1;
      const id = `${this.sessionId}:message:${this.messageCount}`;
      this.message = { kind, id, text: "", shown: "" };
    }
    this.message.text += text;
    this.publishMessage({ ended: false });
  }

  toolCall(update: JsonValue): AcpToolCallSnapshot | undefined {
    // A finished turn's rows are closed; a late update could only rebuild one from a fragment.
    if (!this.running) return undefined;
    this.presenter ??= this.context.toolCallPresenter(this.sessionId);
    const presented = this.presenter.present(update);
    if (!presented) return undefined;
    this.endMessage();
    const { call, items } = presented;
    if (!this.toolCalls.has(call.id)) {
      this.toolCalls.add(call.id);
      this.replied = false;
    }
    for (const item of items) this.row(item);
    return call;
  }

  /** Publishes what a held-back reply still owes; nothing more is coming for it. */
  endMessage(): void {
    this.publishMessage({ ended: true });
    this.message = null;
  }

  /** Ends the turn as the loaded history records, or as canceled when it records nothing. */
  settle(): void {
    if (this.recordedFinish) this.finish(this.recordedFinish);
    else this.end("canceled");
  }

  finish(finish: Finish): void {
    this.end(outcomeOf(finish), finish);
  }

  /**
   * Cancels a subagent the loaded history leaves unfinished. For a recorded finish, publishes its
   * rows now, as history: Paseo appends a row sent later again on every reload.
   */
  historyLoaded(): void {
    if (!this.recordedFinish) this.end("canceled");
    // With no transcript yet, those rows would come ahead of it.
    else if (this.messageCount > 0) {
      this.report(outcomeOf(this.recordedFinish), this.recordedFinish);
    }
  }

  private report(outcome: Outcome, result: Pick<Finish, "output" | "error">): void {
    this.endMessage();
    if (this.reported) return;
    this.reported = true;
    const output = this.replied ? "" : visibleReply(result.output ?? "", { ended: true });
    if (output && output !== this.lastReply) {
      this.row({
        type: "assistant_message",
        id: `${this.sessionId}:result:${this.turn}`,
        text: output,
      });
    }
    if (outcome === "failed") {
      const message = result.error || "Subagent failed";
      this.row({ type: "error", id: `${this.sessionId}:error:${this.turn}`, message });
    }
  }

  private end(outcome: Outcome, result: Pick<Finish, "output" | "error"> = {}): void {
    if (!this.running) return;
    this.report(outcome, result);
    const error = { message: result.error || "Subagent failed" };
    for (const item of this.openRows.values()) {
      if (outcome === "failed") this.row({ ...item, status: "failed", error });
      else this.row({ ...item, status: outcome, error: null });
    }
    this.presenter = null;
    this.toolCalls.clear();
    this.running = false;
    if (outcome === "failed") this.context.emit({ ...this.turnEvent(), state: outcome, error });
    else this.context.emit({ ...this.turnEvent(), state: outcome });
  }

  close(): void {
    this.settle();
    this.context.emit({ type: "session.closed", sessionId: this.sessionId });
  }

  private turnEvent() {
    return {
      type: "session.turn",
      sessionId: this.sessionId,
      turnId: `${this.sessionId}:turn:${this.turn}`,
    } as const;
  }

  private publishMessage({ ended }: { ended: boolean }): void {
    if (!this.message) return;
    const { kind, id } = this.message;
    // The app keeps a prompt row's first text, so a prompt is published whole.
    if (kind === "user_message" && !ended) return;
    const isReply = kind === "assistant_message";
    const text = isReply ? visibleReply(this.message.text, { ended }) : this.message.text;
    if (!text || text === this.message.shown) return;
    this.message.shown = text;
    if (isReply) {
      this.replied = true;
      this.lastReply = text;
    }
    this.row({ type: kind, id, text });
  }

  private row(item: ProviderTimelineItem): void {
    if (item.type === "tool_call") {
      if (item.status === "running") this.openRows.set(item.id, item);
      else this.openRows.delete(item.id);
    }
    this.context.emit({ type: "timeline.item", sessionId: this.sessionId, item });
  }
}

interface SpawnCall {
  description?: string;
  subagentId?: string;
  claimed: boolean;
}

class GrokSubagentObserver implements AcpSessionObserver {
  /** By native session ID, parents before their children. */
  private readonly subagents = new Map<string, Subagent>();
  /**
   * `spawn_subagent` calls by the native ID of the session that made them, then by call ID, which
   * is only unique within a session. Oldest first.
   */
  private readonly spawnCalls = new Map<string, Map<string, SpawnCall>>();

  constructor(private readonly context: AcpSessionObserverContext) {}

  /** The parent session's calls; a subagent's arrive with its transcript. */
  onToolCall(call: AcpToolCallSnapshot): void {
    this.recordSpawn(this.context.nativeSessionId, call);
  }

  onNotification({ method, params }: { method: string; params: JsonValue }): void {
    if (!UPDATE_METHODS.has(method)) return;
    const notification = notificationSchema.safeParse(params);
    if (!notification.success) return;
    const { sessionId, update } = notification.data;
    if (update.sessionUpdate === "subagent_spawned") {
      this.spawned(sessionId, update, notification.data._meta);
    } else if (update.sessionUpdate === "subagent_finished") {
      this.finished(update);
    } else {
      // Only a subagent's own session is rendered here; the parent's is the runtime's.
      const subagent = this.subagents.get(sessionId);
      if (subagent) this.transcript(subagent, update);
    }
  }

  onReady(): void {
    // A loaded session runs in a new process, so a subagent its history leaves unfinished has ended.
    if (this.context.history !== "replay") return;
    for (const subagent of this.subagents.values()) subagent.historyLoaded();
  }

  // Grok has not sent a recorded finish again, and by now the transcript has long arrived.
  onTurnEnd(): void {
    for (const subagent of this.subagents.values()) {
      if (subagent.recordedFinish) subagent.settle();
    }
  }

  onClose(): void {
    for (const subagent of [...this.subagents.values()].toReversed()) subagent.close();
  }

  private spawned(sessionId: string, update: unknown, meta: unknown): void {
    const parsed = spawnedSchema.safeParse(update);
    if (!parsed.success) return;
    const { data } = parsed;
    const childId = data.child_session_id ?? data.subagent_id;
    const recorded = recordedSpawnSchema.safeParse(meta).data?.["x.ai/replaySubagentFinish"].update;
    const known = this.subagents.get(childId);
    if (known) {
      known.recordedFinish = recorded;
      known.start();
      return;
    }
    const parentId = data.parent_session_id ?? sessionId;
    const parentSessionId =
      parentId === this.context.nativeSessionId
        ? this.context.sessionId
        : this.subagents.get(parentId)?.sessionId;
    if (!parentSessionId) return;

    const description = data.description || undefined;
    this.context.emit({
      type: "session.opened",
      sessionId: childId,
      parentSessionId,
      toolCallId: this.claimSpawnCall({
        owner: parentId,
        subagentId: data.subagent_id,
        description,
      }),
      capabilities: ["session.subsession"],
      restoration: "parent",
      // `title` is the kind of subagent and `description` its task, which names its row.
      title: data.subagent_type ?? "Subagent",
      description,
      cwd: this.context.cwd,
    });
    const subagent = new Subagent(childId, this.context);
    subagent.recordedFinish = recorded;
    this.subagents.set(childId, subagent);
    subagent.start();
  }

  private recordSpawn(owner: string, call: AcpToolCallSnapshot): void {
    const calls = this.spawnCalls.get(owner) ?? new Map<string, SpawnCall>();
    // A failed spawn started nothing; a retry with the same description must not claim it.
    if (call.status === "failed") {
      calls.delete(call.id);
      return;
    }
    if (call.detail?.type !== "sub_agent") return;
    const known = calls.get(call.id);
    calls.set(call.id, {
      description: call.detail.description ?? known?.description,
      subagentId: call.detail.childSessionId ?? known?.subagentId,
      claimed: known?.claimed ?? false,
    });
    this.spawnCalls.set(owner, calls);
  }

  // Grok names the spawning call only by the description both carry, until the call's result.
  private claimSpawnCall({
    owner,
    subagentId,
    description,
  }: {
    owner: string;
    subagentId: string;
    description: string | undefined;
  }): string | undefined {
    const calls = [...(this.spawnCalls.get(owner) ?? [])];
    const match =
      calls.find(([, call]) => call.subagentId === subagentId) ??
      calls.find(
        ([, call]) => !call.claimed && !call.subagentId && call.description === description,
      );
    if (!match) return undefined;
    const [toolCallId, call] = match;
    call.claimed = true;
    return toolCallId;
  }

  private finished(update: unknown): void {
    const parsed = finishedSchema.safeParse(update);
    if (!parsed.success) return;
    const { data } = parsed;
    this.subagents.get(data.child_session_id ?? data.subagent_id)?.finish(data);
  }

  private transcript(subagent: Subagent, update: { sessionUpdate: string }): void {
    const kind = update.sessionUpdate;
    if (Object.hasOwn(CHUNK_KINDS, kind)) {
      const chunk = chunkSchema.safeParse(update);
      if (!chunk.success) return;
      // Grok wrote this prompt to wake the subagent: no row, but what follows is a new message.
      if (kind === "user_message_chunk" && chunk.data._meta?.hideFromScrollback) {
        subagent.endMessage();
        return;
      }
      subagent.chunk(CHUNK_KINDS[kind as keyof typeof CHUNK_KINDS], chunk.data.content.text);
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      const call = subagent.toolCall(update as JsonValue);
      // A subagent's own spawns are only visible here.
      if (call) this.recordSpawn(subagent.sessionId, call);
    } else if (kind === "turn_completed") {
      // `subagent_finished` carries the outcome; this only ends the streamed reply.
      subagent.endMessage();
    }
  }
}

/** Publishes the subagents Grok streams as subsessions of the Paseo session. */
export function createGrokSubagentObserver(context: AcpSessionObserverContext): AcpSessionObserver {
  return new GrokSubagentObserver(context);
}
