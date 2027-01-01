import type {
  AcpSessionObserver,
  AcpSessionObserverContext,
  AcpSessionObserverEvent,
  AcpToolCallSnapshot,
} from "@getpaseo/plugin/server/acp";
import type { JsonValue, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { mapGrokToolCall, stripSubagentMachineBlocks } from "./tool-calls.js";

const SESSION_NOTIFICATION_METHODS = new Set([
  "session/update",
  "_x.ai/session_notification",
  "x.ai/session_notification",
  "_x.ai/session/update",
  "x.ai/session/update",
]);

const SUBAGENT_TERMINAL_STATES = new Map<string, "completed" | "failed" | "canceled">([
  ["completed", "completed"],
  ["success", "completed"],
  ["succeeded", "completed"],
  ["failed", "failed"],
  ["error", "failed"],
  ["cancelled", "canceled"],
  ["canceled", "canceled"],
  ["killed", "canceled"],
  ["stopped", "canceled"],
]);

const envelopeSchema = z.looseObject({
  sessionId: z.string().min(1),
  update: z.record(z.string(), z.unknown()),
});

const spawnedSchema = z.looseObject({
  sessionUpdate: z.literal("subagent_spawned"),
  subagent_id: z.string().trim().min(1),
  child_session_id: z.string().trim().min(1).optional(),
  parent_session_id: z.string().trim().min(1).optional(),
  parent_prompt_id: z.string().optional(),
  subagent_type: z.string().nullish(),
  description: z.string().nullish(),
});

const progressSchema = z.looseObject({
  sessionUpdate: z.literal("subagent_progress"),
  subagent_id: z.string().trim().min(1),
  child_session_id: z.string().trim().min(1).optional(),
  tokens_used: z.number().int().nonnegative().optional(),
});

const finishedSchema = z.looseObject({
  sessionUpdate: z.literal("subagent_finished"),
  subagent_id: z.string().trim().min(1),
  child_session_id: z.string().trim().min(1).optional(),
  status: z.string(),
  output: z.string().nullish(),
  error: z.string().nullish().catch(undefined),
  tokens_used: z.number().int().nonnegative().optional(),
});

const turnCompletedSchema = z.looseObject({
  sessionUpdate: z.literal("turn_completed"),
  stop_reason: z.string().optional(),
});

const textContentSchema = z.object({ type: z.literal("text"), text: z.string() });

interface ChunkStream {
  kind: "user_message" | "reasoning" | "assistant_message";
  id: string;
  text: string;
}

interface ChildState {
  childSessionId: string;
  parentBoundaryId: string;
  parentNativeId: string;
  toolCallId?: string;
  title?: string;
  description?: string;
  opened: boolean;
  closed: boolean;
  turnNumber: number;
  turnRunning: boolean;
  blockSequence: number;
  activeChunk: ChunkStream | null;
  emittedAssistantMessage: boolean;
  tokensUsed: number;
  toolCalls: Map<string, AcpToolCallSnapshot>;
}

interface SpawnToolRecord {
  id: string;
  description?: string;
  childSessionId?: string;
}

function asJsonValue(value: unknown): JsonValue {
  return value === undefined ? null : (value as JsonValue);
}

function chunkItemKind(sessionUpdate: string): ChunkStream["kind"] {
  if (sessionUpdate === "user_message_chunk") return "user_message";
  if (sessionUpdate === "agent_thought_chunk") return "reasoning";
  return "assistant_message";
}

function childStopState(reason: string | undefined): "completed" | "failed" | "canceled" {
  if (reason === "cancelled") return "canceled";
  if (reason === "error" || reason === "rate_limit") return "failed";
  return "completed";
}

function readLocationPath(loc: unknown): string | undefined {
  if (typeof loc === "string") return loc;
  if (typeof loc === "object" && loc !== null && "path" in loc && typeof loc.path === "string") {
    return loc.path;
  }
  return undefined;
}

function readMergedLocations(
  raw: unknown,
  fallback: readonly string[] | undefined,
): readonly string[] {
  if (!Array.isArray(raw)) return fallback ?? [];
  return raw.map(readLocationPath).filter((value): value is string => Boolean(value));
}

function mergeToolCallUpdate(
  rawId: string,
  update: Record<string, unknown>,
  previous: AcpToolCallSnapshot | undefined,
): AcpToolCallSnapshot {
  const status = update.status !== undefined ? readToolStatus(update.status) : previous?.status;
  return {
    id: rawId,
    name: previous?.name,
    title: typeof update.title === "string" ? update.title : (previous?.title ?? rawId),
    kind: typeof update.kind === "string" ? update.kind : previous?.kind,
    status: status ?? "pending",
    input: update.rawInput !== undefined ? asJsonValue(update.rawInput) : (previous?.input ?? null),
    output:
      update.rawOutput !== undefined ? asJsonValue(update.rawOutput) : (previous?.output ?? null),
    content: update.content !== undefined ? asJsonValue(update.content) : previous?.content,
    locations: readMergedLocations(update.locations, previous?.locations),
  };
}

function readToolStatus(value: unknown): AcpToolCallSnapshot["status"] {
  if (value === "in_progress" || value === "completed" || value === "failed") return value;
  return "pending";
}

function toToolCallItem(snapshot: AcpToolCallSnapshot): ProviderTimelineItem {
  const detail = snapshot.detail ?? {
    type: "unknown" as const,
    input: snapshot.input,
    output: snapshot.output,
  };
  const name = snapshot.name ?? snapshot.title;
  if (snapshot.status === "failed") {
    return {
      id: snapshot.id,
      type: "tool_call",
      callId: snapshot.id,
      name,
      status: "failed",
      error: snapshot.output ?? { message: "Tool failed" },
      detail,
    };
  }
  return {
    id: snapshot.id,
    type: "tool_call",
    callId: snapshot.id,
    name,
    status: snapshot.status === "completed" ? "completed" : "running",
    error: null,
    detail,
  };
}

class GrokSubagentObserver implements AcpSessionObserver {
  private readonly children = new Map<string, ChildState>();
  private readonly aliasToChildId = new Map<string, string>();
  private readonly spawnTools: SpawnToolRecord[] = [];
  private closed = false;

  constructor(private readonly context: AcpSessionObserverContext) {}

  onToolCall(toolCall: AcpToolCallSnapshot): void {
    if (this.closed) return;
    if (toolCall.name !== "spawn_subagent" && toolCall.title !== "spawn_subagent") return;
    const input =
      typeof toolCall.input === "object" &&
      toolCall.input !== null &&
      !Array.isArray(toolCall.input)
        ? (toolCall.input as Record<string, unknown>)
        : undefined;
    const output =
      typeof toolCall.output === "object" &&
      toolCall.output !== null &&
      !Array.isArray(toolCall.output)
        ? (toolCall.output as Record<string, unknown>)
        : undefined;
    const description =
      typeof input?.description === "string" ? input.description.trim() : undefined;
    const childSessionId =
      typeof output?.subagent_id === "string" ? output.subagent_id.trim() : undefined;
    const existing = this.spawnTools.find((record) => record.id === toolCall.id);
    if (existing) {
      if (description) existing.description = description;
      if (childSessionId) existing.childSessionId = childSessionId;
      return;
    }
    this.spawnTools.push({ id: toolCall.id, description, childSessionId });
  }

  onNotification(notification: { method: string; params: JsonValue }): void {
    if (this.closed || !SESSION_NOTIFICATION_METHODS.has(notification.method)) return;
    const parsed = envelopeSchema.safeParse(notification.params);
    if (!parsed.success) return;
    const { sessionId, update } = parsed.data;

    const spawned = spawnedSchema.safeParse(update);
    if (spawned.success) {
      this.handleSpawned(sessionId, spawned.data);
      return;
    }
    const progress = progressSchema.safeParse(update);
    if (progress.success) {
      this.handleProgress(progress.data);
      return;
    }
    const finished = finishedSchema.safeParse(update);
    if (finished.success) {
      this.handleFinished(finished.data);
      return;
    }

    if (
      sessionId === this.context.nativeSessionId &&
      (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
    ) {
      this.recordParentToolUpdate(update);
      return;
    }

    const child = this.resolveChild(sessionId);
    if (!child || !child.opened || child.closed) return;
    this.handleChildUpdate(child, update);
  }

  private recordParentToolUpdate(update: Record<string, unknown>): void {
    const rawId = update.toolCallId;
    if (typeof rawId !== "string" || !rawId) return;
    const title = typeof update.title === "string" ? update.title : undefined;
    const existing = this.spawnTools.find((record) => record.id === rawId);
    if (!existing && title !== "spawn_subagent") return;
    const input =
      typeof update.rawInput === "object" &&
      update.rawInput !== null &&
      !Array.isArray(update.rawInput)
        ? (update.rawInput as Record<string, unknown>)
        : undefined;
    const output =
      typeof update.rawOutput === "object" &&
      update.rawOutput !== null &&
      !Array.isArray(update.rawOutput)
        ? (update.rawOutput as Record<string, unknown>)
        : undefined;
    const description =
      typeof input?.description === "string" ? input.description.trim() : undefined;
    const childSessionId =
      typeof output?.subagent_id === "string" ? output.subagent_id.trim() : undefined;
    if (existing) {
      if (description) existing.description = description;
      if (childSessionId) existing.childSessionId = childSessionId;
      return;
    }
    this.spawnTools.push({ id: rawId, description, childSessionId });
  }

  onClose(): void {
    if (this.closed) return;
    this.closed = true;
    // Close descendants before parents so every subsession closes cleanly.
    const open = [...this.children.values()].filter((child) => child.opened && !child.closed);
    for (const child of open.toReversed()) {
      this.closeChild(child);
    }
  }

  private resolveChild(id: string): ChildState | undefined {
    const mapped = this.aliasToChildId.get(id) ?? id;
    return this.children.get(mapped);
  }

  private findMatchingToolCallId(
    childId: string,
    description: string | undefined,
  ): string | undefined {
    const byChild = this.spawnTools.find((record) => record.childSessionId === childId);
    if (byChild) return byChild.id;
    if (!description) return undefined;
    const byDescription = this.spawnTools.find(
      (record) => !record.childSessionId && record.description === description,
    );
    if (byDescription) {
      byDescription.childSessionId = childId;
      return byDescription.id;
    }
    return undefined;
  }

  private handleSpawned(envelopeSessionId: string, data: z.infer<typeof spawnedSchema>): void {
    const childSessionId = data.child_session_id ?? data.subagent_id;
    if (childSessionId === this.context.nativeSessionId) return;
    const existing = this.children.get(childSessionId);
    if (existing?.opened && !existing.closed) return;

    const parentNativeId = data.parent_session_id ?? envelopeSessionId;
    const parentChild =
      parentNativeId === this.context.nativeSessionId
        ? undefined
        : this.resolveChild(parentNativeId);
    const parentBoundaryId =
      parentChild?.opened && !parentChild.closed
        ? parentChild.childSessionId
        : this.context.sessionId;
    const description = data.description?.trim() || undefined;
    const title = description ?? (data.subagent_type?.trim() || "Subagent");
    const toolCallId =
      parentBoundaryId === this.context.sessionId
        ? this.findMatchingToolCallId(childSessionId, description)
        : undefined;

    const child: ChildState = {
      childSessionId,
      parentBoundaryId,
      parentNativeId,
      toolCallId,
      title,
      description,
      opened: true,
      closed: false,
      turnNumber: 0,
      turnRunning: false,
      blockSequence: 0,
      activeChunk: null,
      emittedAssistantMessage: false,
      tokensUsed: 0,
      toolCalls: new Map(),
    };
    this.children.set(childSessionId, child);
    this.aliasToChildId.set(data.subagent_id, childSessionId);

    this.emit({
      type: "session.opened",
      sessionId: childSessionId,
      parentSessionId: parentBoundaryId,
      ...(toolCallId ? { toolCallId } : {}),
      capabilities: ["session.subsession"],
      restoration: "parent",
      title,
      ...(description ? { description } : {}),
      cwd: this.context.cwd,
    });
    this.startTurn(child);
  }

  private handleProgress(data: z.infer<typeof progressSchema>): void {
    const child = this.resolveChild(data.child_session_id ?? data.subagent_id);
    if (!child || !child.opened || child.closed) return;
    if (data.tokens_used && data.tokens_used > 0) {
      child.tokensUsed = data.tokens_used;
    }
  }

  private handleFinished(data: z.infer<typeof finishedSchema>): void {
    const child = this.resolveChild(data.child_session_id ?? data.subagent_id);
    if (!child || !child.opened || child.closed) return;
    if (data.tokens_used && data.tokens_used > 0) {
      child.tokensUsed = data.tokens_used;
    }
    const state = SUBAGENT_TERMINAL_STATES.get(data.status);
    if (!state) return;

    if (state === "completed" && !child.emittedAssistantMessage) {
      const cleaned = stripSubagentMachineBlocks(data.output ?? "");
      if (cleaned) {
        this.emitItem(child, {
          id: `${child.childSessionId}:result:${child.turnNumber}`,
          type: "assistant_message",
          text: cleaned,
        });
        child.emittedAssistantMessage = true;
      }
    }

    const errorMessage = state === "failed" ? data.error?.trim() || "Subagent failed" : undefined;
    if (errorMessage) {
      this.emitItem(child, {
        id: `${child.childSessionId}:err:${child.turnNumber}`,
        type: "error",
        message: errorMessage,
      });
    }
    this.finishTurn(child, state, errorMessage);
  }

  private handleChildUpdate(child: ChildState, update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    if (
      kind === "user_message_chunk" ||
      kind === "agent_thought_chunk" ||
      kind === "agent_message_chunk"
    ) {
      const content = textContentSchema.safeParse(update.content);
      if (!content.success) return;
      this.ensureTurnStarted(child);
      const itemKind = chunkItemKind(kind);
      if (!child.activeChunk || child.activeChunk.kind !== itemKind) {
        child.activeChunk = {
          kind: itemKind,
          id: `${child.childSessionId}:${itemKind}:${++child.blockSequence}`,
          text: "",
        };
      }
      child.activeChunk.text += content.data.text;
      const cleaned = stripSubagentMachineBlocks(child.activeChunk.text);
      if (!cleaned) return;
      if (itemKind === "assistant_message") {
        child.emittedAssistantMessage = true;
      }
      this.emitItem(child, {
        id: child.activeChunk.id,
        type: itemKind,
        text: cleaned,
      });
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.ensureTurnStarted(child);
      child.activeChunk = null;
      this.handleChildToolCall(child, update);
      return;
    }

    const completed = turnCompletedSchema.safeParse(update);
    if (completed.success && child.turnRunning) {
      this.finishTurn(child, childStopState(completed.data.stop_reason));
    }
  }

  private handleChildToolCall(child: ChildState, update: Record<string, unknown>): void {
    const rawId = update.toolCallId;
    if (typeof rawId !== "string" || !rawId) return;
    const previous = child.toolCalls.get(rawId);
    const merged = mergeToolCallUpdate(rawId, update, previous);
    const mapped = mapGrokToolCall(merged, {
      sessionId: child.childSessionId,
      previous,
    });
    child.toolCalls.set(rawId, mapped);
    this.emitItem(child, toToolCallItem(mapped));
  }

  private ensureTurnStarted(child: ChildState): void {
    if (!child.turnRunning) this.startTurn(child);
  }

  private startTurn(child: ChildState): void {
    if (child.closed || child.turnRunning) return;
    child.turnNumber += 1;
    child.turnRunning = true;
    child.activeChunk = null;
    child.emittedAssistantMessage = false;
    this.emit({
      type: "session.turn",
      sessionId: child.childSessionId,
      turnId: `${child.childSessionId}:turn:${child.turnNumber}`,
      state: "started",
    });
  }

  private finishTurn(
    child: ChildState,
    state: "completed" | "failed" | "canceled",
    errorMessage?: string,
  ): void {
    if (child.closed || !child.turnRunning) return;
    child.turnRunning = false;
    child.activeChunk = null;
    const turnId = `${child.childSessionId}:turn:${child.turnNumber}`;
    if (state === "failed") {
      this.emit({
        type: "session.turn",
        sessionId: child.childSessionId,
        turnId,
        state: "failed",
        error: { message: errorMessage ?? "Subagent turn failed" },
      });
      return;
    }
    this.emit({
      type: "session.turn",
      sessionId: child.childSessionId,
      turnId,
      state,
    });
  }

  private closeChild(child: ChildState): void {
    if (child.closed) return;
    if (child.turnRunning) {
      this.finishTurn(child, "canceled");
    }
    child.closed = true;
    this.emit({ type: "session.closed", sessionId: child.childSessionId });
  }

  private emitItem(child: ChildState, item: ProviderTimelineItem): void {
    if (child.closed || !child.opened) return;
    this.emit({ type: "timeline.item", sessionId: child.childSessionId, item });
  }

  private emit(event: AcpSessionObserverEvent): void {
    this.context.emit(event);
  }
}

export function createGrokSubagentObserver(context: AcpSessionObserverContext): AcpSessionObserver {
  return new GrokSubagentObserver(context);
}
