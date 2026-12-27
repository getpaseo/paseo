import { isAssistantSettled, V2Timeline } from "./timeline.js";

import {
  isSessionNotFoundError,
  type OpenCodeEvent,
  type SessionInfo,
  type SessionMessageInfo,
} from "@opencode/client";

import type { AgentStreamEvent, HeldProviderSubagent } from "../../../agent-sdk-types.js";

import type { ProviderSubagentInputEvent } from "../../../provider-subagents/store.js";

import { syncTailMessagesByIds } from "./history.js";
import { isOpenCodeLocationNotFound } from "../http-error.js";
import { buildOpenCodeSubagentSubtitle } from "../subagent-presentation.js";

import type { V2Api } from "./api.js";

const DEFAULT_DELTA_DEBOUNCE_MS = 50;
const MAX_CHILD_TAIL_IDS = 32;
// Messages per page when continuing a held child. A settled child usually overlaps on the first.
const HELD_CHILD_PAGE_LIMIT = 4;

interface ChildrenOptions {
  client(): V2Api;
  id: string;
  /**
   * Children whose history Paseo already holds. Each one's first sync continues from what Paseo
   * recorded: Paseo appends what is emitted, so replaying a held child would duplicate it.
   */
  held?: readonly HeldProviderSubagent[];
  emit(event: AgentStreamEvent): void;
  reconcilePermissions(id: string): Promise<void>;
  hasPendingPermissions?: (id: string) => boolean;
  /** Prepares a descendant session for the current connection. */
  adoptChild?: (id: string) => Promise<void>;
  reportError?: (error: unknown) => void;
  deltaDebounceMs?: number;
}
interface Child {
  parentID: string;
  adopted: boolean;
  timeline: V2Timeline | null;
  tailIds: string[];
  lastSettledId: string | null;
  timelineCutId: string | null;
  lastUpdated: number | null;
  lastActivityEpoch: number;
  settled: boolean;
  signature?: string;
}

type ChildStatus = "running" | "failed" | "canceled" | "completed";

function createChildState(parentID: string): Child {
  return {
    parentID,
    adopted: false,
    timeline: new V2Timeline(),
    tailIds: [],
    lastSettledId: null,
    timelineCutId: null,
    lastUpdated: null,
    lastActivityEpoch: 0,
    settled: false,
  };
}

function resolveChildStatus(info: SessionInfo, active: Record<string, unknown>): ChildStatus {
  if (active[info.id]) return "running";
  if (info.outcome === "failed") return "failed";
  if (info.outcome === "interrupted") return "canceled";
  return "completed";
}

function buildChildPresentation(
  info: SessionInfo,
  rootSessionId: string,
  status: ChildStatus,
): { presentation: ProviderSubagentInputEvent; signature: string } {
  const subtitle = buildOpenCodeSubagentSubtitle({
    agentName: info.agent,
    modelId: info.model?.id,
    variant: info.model?.variant,
    totalTokens:
      info.tokens.input +
      info.tokens.output +
      info.tokens.reasoning +
      info.tokens.cache.read +
      info.tokens.cache.write,
  });
  const presentation: ProviderSubagentInputEvent = {
    type: "upsert",
    id: info.id,
    parentSubagentId: info.parentID === rootSessionId ? null : info.parentID,
    title: info.title ?? null,
    ...(subtitle ? { subtitle } : {}),
    status,
    cwd: info.location.directory,
    timestamp: new Date(info.time.updated).toISOString(),
  };
  return { presentation, signature: JSON.stringify(presentation) };
}

function mergeTailIds(
  existing: readonly string[],
  fetched: readonly SessionMessageInfo[],
): string[] {
  if (fetched.length === 0) return [...existing];
  const merged = [...existing];
  const seen = new Set(merged);
  for (const message of fetched) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    merged.push(message.id);
  }
  return merged.length > MAX_CHILD_TAIL_IDS ? merged.slice(-MAX_CHILD_TAIL_IDS) : merged;
}

function isDebouncedChildEvent(type: OpenCodeEvent["type"]): boolean {
  return (
    type === "session.tool.input.delta" ||
    type === "session.tool.progress" ||
    type === "session.compaction.delta"
  );
}

export class SessionChildren {
  private readonly children = new Map<string, Child>();
  private readonly held: Map<string, HeldProviderSubagent>;
  private readonly pendingChildren = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushDelay: number | null = null;
  private pendingDelay: number | null = null;
  private draining: Promise<void> | null = null;
  private activityEpoch = 0;
  private closed = false;
  constructor(private readonly options: ChildrenOptions) {
    this.held = new Map((options.held ?? []).map((child) => [child.id, child]));
  }
  close() {
    this.closed = true;
    this.clearFlushTimer();
    this.pendingDelay = null;
    this.pendingChildren.clear();
    this.children.clear();
  }
  resetStreams() {
    for (const child of this.children.values()) {
      child.timeline?.resetStreams();
    }
  }
  private clearFlushTimer() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.flushDelay = null;
  }
  async restoreAdoptions() {
    const { adoptChild } = this.options;
    if (!adoptChild) return;
    for (const id of this.children.keys()) {
      try {
        await adoptChild(id);
      } catch (error) {
        if (isSessionNotFoundError(error)) this.remove(id);
        else if (!isOpenCodeLocationNotFound(error)) throw error;
      }
    }
  }
  private hasKnownChildren(parentID: string): boolean {
    for (const child of this.children.values()) {
      if (child.parentID === parentID) return true;
    }
    return false;
  }
  private markActivity(child: Child) {
    child.lastActivityEpoch = ++this.activityEpoch;
  }
  private canStreamLive(child: Child, assistantMessageID: string): boolean {
    return (
      child.signature !== undefined &&
      Boolean(child.timeline?.hasSnapshotAssistant(assistantMessageID))
    );
  }
  private emitChildTimeline(id: string, event: Extract<AgentStreamEvent, { type: "timeline" }>) {
    this.options.emit({
      type: "provider_subagent",
      provider: "opencode",
      event: {
        type: "timeline",
        id,
        item: event.item,
        timestamp: event.timestamp,
      },
    });
  }
  private queueChild(sessionID: string, delayMs: number) {
    const child = this.children.get(sessionID);
    if (child) this.markActivity(child);
    this.pendingChildren.add(sessionID);
    this.pendingDelay = this.pendingDelay === null ? delayMs : Math.min(this.pendingDelay, delayMs);
    if (!this.draining) this.scheduleFlush(this.pendingDelay);
  }
  private handleSessionCreated(event: Extract<OpenCodeEvent, { type: "session.created" }>): void {
    const parentID = event.data.parentID;
    const sessionID = event.data.sessionID;
    if (!parentID || !sessionID) return;
    if (parentID !== this.options.id && !this.children.has(parentID)) return;
    if (!this.children.has(sessionID)) {
      this.children.set(sessionID, createChildState(parentID));
    }
    this.queueChild(sessionID, 0);
  }
  private handleStreamEvent(sessionID: string, child: Child, event: OpenCodeEvent): boolean {
    if (event.type === "session.text.started" || event.type === "session.reasoning.started") {
      child.settled = false;
      this.markActivity(child);
      child.timeline ??= new V2Timeline();
      child.timeline.startPart({
        assistantMessageID: event.data.assistantMessageID,
        ordinal: event.data.ordinal,
        type: event.type === "session.text.started" ? "text" : "reasoning",
      });
      if (!this.canStreamLive(child, event.data.assistantMessageID)) {
        this.queueChild(sessionID, this.options.deltaDebounceMs ?? DEFAULT_DELTA_DEBOUNCE_MS);
      }
      return true;
    }
    if (event.type !== "session.text.delta" && event.type !== "session.reasoning.delta") {
      return false;
    }
    child.settled = false;
    this.markActivity(child);
    const identity = {
      assistantMessageID: event.data.assistantMessageID,
      ordinal: event.data.ordinal,
      type: event.type === "session.text.delta" ? ("text" as const) : ("reasoning" as const),
    };
    if (
      this.canStreamLive(child, identity.assistantMessageID) &&
      child.timeline?.isStreaming(identity)
    ) {
      const streamed = child.timeline.delta({ ...identity, delta: event.data.delta });
      if (streamed && streamed.type === "timeline") {
        this.emitChildTimeline(sessionID, streamed);
      }
      return true;
    }
    // Keep stream offsets aligned while waiting for upsert and snapshot sync to establish
    // the assistant message, so subsequent deltas stream locally without polling HTTP.
    child.timeline?.bufferDelta({ ...identity, delta: event.data.delta });
    this.queueChild(sessionID, this.options.deltaDebounceMs ?? DEFAULT_DELTA_DEBOUNCE_MS);
    return true;
  }
  /**
   * Non-blocking SSE event hook: removes deleted children immediately, applies live
   * text/reasoning deltas locally, and coalesces other child reconciliations asynchronously.
   */
  enqueue(event: OpenCodeEvent) {
    if (this.closed) return;
    if (event.type === "session.deleted") {
      this.remove(event.data.sessionID);
      return;
    }
    if (event.type === "form.created") {
      if (this.children.has(event.data.form.sessionID)) {
        this.queueChild(event.data.form.sessionID, 0);
      }
      return;
    }
    if (event.type === "session.created") {
      this.handleSessionCreated(event);
      return;
    }
    if (!("sessionID" in event.data) || typeof event.data.sessionID !== "string") return;
    const sessionID = event.data.sessionID;
    const child = this.children.get(sessionID);
    if (!child) return;
    if (this.handleStreamEvent(sessionID, child, event)) return;

    const eventDelay = isDebouncedChildEvent(event.type)
      ? (this.options.deltaDebounceMs ?? DEFAULT_DELTA_DEBOUNCE_MS)
      : 0;
    this.queueChild(sessionID, eventDelay);
  }
  private scheduleFlush(delayMs: number) {
    if (this.closed) return;
    if (this.flushTimer && this.flushDelay !== null && this.flushDelay <= delayMs) return;
    this.clearFlushTimer();
    this.flushDelay = delayMs;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushDelay = null;
      void this.drainQueued();
    }, delayMs);
    this.flushTimer.unref();
  }
  private drainQueued(): Promise<void> {
    if (this.draining) return this.draining;
    this.draining = this.runDrain().finally(() => {
      this.draining = null;
      if (!this.closed && this.pendingChildren.size > 0) {
        this.scheduleFlush(this.pendingDelay ?? 0);
      }
    });
    return this.draining;
  }
  private async runDrain() {
    const childIDs = [...this.pendingChildren];
    this.pendingChildren.clear();
    this.pendingDelay = null;
    if (childIDs.length === 0) return;

    const snapshotEpoch = this.activityEpoch;
    let active: Record<string, unknown>;
    try {
      active = await this.options.client().session.active();
    } catch (error) {
      if (!this.closed) this.options.reportError?.(error);
      return;
    }
    if (this.closed) return;

    for (const childID of childIDs) {
      if (this.closed) return;
      if (!this.children.has(childID)) continue;
      try {
        const info = await this.options.client().session.get({ sessionID: childID });
        if (this.closed) return;
        const current = this.children.get(childID);
        if (current) {
          await this.reconcileChild(info, current.parentID, active, snapshotEpoch, { force: true });
        }
      } catch (error) {
        if (isSessionNotFoundError(error)) this.remove(childID);
        else if (!this.closed) this.options.reportError?.(error);
      }
    }
  }
  async reconcile(parentID: string) {
    const snapshotEpoch = this.activityEpoch;
    const active = await this.options.client().session.active();
    if (this.closed) return;
    await this.reconcileTree(parentID, active, snapshotEpoch);
  }
  private async reconcileTree(
    parentID: string,
    active: Record<string, unknown>,
    snapshotEpoch: number,
  ) {
    const previous = [...this.children].filter(([, child]) => child.parentID === parentID);
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.options.client().session.list({
        ...(cursor ? { cursor } : { parentID }),
        limit: 100,
      });
      if (this.closed) return;
      for (const child of page.data) {
        seen.add(child.id);
        const outcome = await this.reconcileChild(child, parentID, active, snapshotEpoch);
        if (this.closed) return;
        if (outcome !== "unchanged" || this.hasKnownChildren(child.id)) {
          await this.reconcileTree(child.id, active, snapshotEpoch);
        }
      }
      cursor = page.cursor.next ?? undefined;
    } while (cursor);
    // Updates can move a live child ahead of the cursor. Confirm deletion before pruning.
    for (const [id] of previous) {
      if (seen.has(id) || this.closed) continue;
      let info: SessionInfo;
      try {
        info = await this.options.client().session.get({ sessionID: id });
      } catch (error) {
        if (isSessionNotFoundError(error)) this.remove(id);
        continue;
      }
      if (this.closed) return;
      const outcome = await this.reconcileChild(info, parentID, active, snapshotEpoch);
      if (this.closed) return;
      if (outcome !== "unchanged" || this.hasKnownChildren(id)) {
        await this.reconcileTree(id, active, snapshotEpoch);
      }
    }
  }
  private remove(id: string) {
    this.pendingChildren.delete(id);
    if (this.pendingChildren.size === 0) {
      this.pendingDelay = null;
      this.clearFlushTimer();
    }
    if (!this.children.delete(id)) return;
    // OpenCode deletes a session's descendants with it.
    for (const [childID, child] of this.children) {
      if (child.parentID === id) this.remove(childID);
    }
    this.options.emit({
      type: "provider_subagent",
      provider: "opencode",
      event: { type: "remove", id },
    });
  }
  private isUnchangedSettled(
    child: Child | undefined,
    info: SessionInfo,
    status: ChildStatus,
    signature: string,
  ): boolean {
    return Boolean(
      child &&
      child.adopted &&
      child.settled &&
      status !== "running" &&
      child.lastUpdated === info.time.updated &&
      child.signature === signature &&
      !this.options.hasPendingPermissions?.(info.id),
    );
  }
  private async ensureAdoptedChild(id: string, parentID: string): Promise<Child | null> {
    let child = this.children.get(id);
    if (!child) {
      child = createChildState(parentID);
      this.children.set(id, child);
    }
    if (!child.adopted) {
      await this.options.adoptChild?.(id);
      if (this.closed || this.children.get(id) !== child) return null;
      child.adopted = true;
    }
    return child;
  }
  /**
   * On a held child's first sync, continues after the last message Paseo recorded: the sync reads
   * back only to that message, and the cut keeps it and everything before it from being emitted.
   * Returns true when the child was seeded this way.
   */
  private continueHeldChild(id: string, child: Child): boolean {
    const held = this.held.get(id);
    if (!held) return false;
    this.held.delete(id);
    if (child.lastUpdated !== null || child.tailIds.length > 0) return false;
    child.tailIds = [held.lastMessageId];
    child.lastSettledId = held.lastMessageId;
    child.timelineCutId = held.lastMessageId;
    return true;
  }
  private async syncChildTimeline(
    child: Child,
    info: SessionInfo,
    status: ChildStatus,
    snapshotEpoch: number,
  ): Promise<void> {
    // Messages can carry whole images, so a held child reads its newest few at a time.
    const options = this.continueHeldChild(info.id, child)
      ? { limit: HELD_CHILD_PAGE_LIMIT }
      : undefined;
    const fetched = await syncTailMessagesByIds(
      this.options.client(),
      info.id,
      child.tailIds,
      options,
    );
    if (this.closed || this.children.get(info.id) !== child) return;

    child.timeline ??= new V2Timeline();
    const cutIndex = child.timelineCutId
      ? fetched.findLastIndex((message) => message.id === child.timelineCutId)
      : -1;
    const toProcess = cutIndex >= 0 ? fetched.slice(cutIndex + 1) : fetched;

    const emitTimeline = (event: AgentStreamEvent) => {
      if (event.type === "timeline") {
        this.emitChildTimeline(info.id, event);
      }
    };
    await child.timeline.messages(toProcess, emitTimeline);
    if (this.closed || this.children.get(info.id) !== child) return;
    child.timeline.flushStreams(emitTimeline);
    if (this.closed || this.children.get(info.id) !== child) return;

    if (fetched.length > 0) {
      child.tailIds = mergeTailIds(child.tailIds, fetched);
    }
    this.updateChildSettlement(child, info, status, fetched, snapshotEpoch);
  }
  private updateChildSettlement(
    child: Child,
    info: SessionInfo,
    status: ChildStatus,
    fetched: readonly SessionMessageInfo[],
    snapshotEpoch: number,
  ): void {
    const hasUnsettledAssistant = fetched.some(
      (message) => message.type === "assistant" && !isAssistantSettled(message),
    );
    const hasNewActivity = child.lastActivityEpoch > snapshotEpoch;
    const hasTimelineUnsettled = child.timeline?.hasUnsettledAssistants() ?? false;
    const canSettle =
      status !== "running" &&
      !hasUnsettledAssistant &&
      !hasNewActivity &&
      !hasTimelineUnsettled &&
      !this.pendingChildren.has(info.id) &&
      !this.options.hasPendingPermissions?.(info.id);
    child.lastUpdated =
      child.lastUpdated === null
        ? info.time.updated
        : Math.max(child.lastUpdated, info.time.updated);
    if (canSettle) {
      if (fetched.length > 0) {
        child.lastSettledId = fetched.at(-1)!.id;
      }
      child.timelineCutId = child.lastSettledId;
      child.settled = true;
      child.timeline = null;
    } else {
      child.settled = false;
    }
  }
  private async reconcileChild(
    info: SessionInfo,
    parentID: string,
    active: Record<string, unknown>,
    snapshotEpoch: number,
    options?: { force?: boolean },
  ): Promise<"updated" | "unchanged"> {
    const status = resolveChildStatus(info, active);
    const { presentation, signature } = buildChildPresentation(info, this.options.id, status);
    if (
      !options?.force &&
      this.isUnchangedSettled(this.children.get(info.id), info, status, signature)
    ) {
      return "unchanged";
    }

    let child: Child | null;
    try {
      await this.options.reconcilePermissions(info.id);
      if (this.closed) return "unchanged";
      child = await this.ensureAdoptedChild(info.id, parentID);
    } catch (error) {
      // A child can outlive its worktree. Its runtime cannot be restored until the location returns.
      if (isOpenCodeLocationNotFound(error)) return "unchanged";
      throw error;
    }
    if (!child) return "unchanged";

    if (child.signature !== signature) {
      child.signature = signature;
      this.options.emit({ type: "provider_subagent", provider: "opencode", event: presentation });
    }

    await this.syncChildTimeline(child, info, status, snapshotEpoch);
    return "updated";
  }
}
