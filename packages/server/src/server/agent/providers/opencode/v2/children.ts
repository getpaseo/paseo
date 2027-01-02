import { isAssistantSettled, V2Timeline } from "./timeline.js";

import {
  isSessionNotFoundError,
  type OpenCodeEvent,
  type SessionInfo,
  type SessionMessageInfo,
} from "@opencode/client";

import type { AgentStreamEvent } from "../../../agent-sdk-types.js";

import type { ProviderSubagentInputEvent } from "../../../provider-subagents/store.js";

import { syncTailMessagesByIds } from "./history.js";
import { isOpenCodeLocationNotFound, isRetryableOpenCodeError } from "../http-error.js";
import { buildOpenCodeSubagentSubtitle } from "../subagent-presentation.js";

import type { V2Api } from "./api.js";

const DEFAULT_DELTA_DEBOUNCE_MS = 50;
const DRAIN_RETRY_BASE_DELAY_MS = 250;
const DRAIN_RETRY_MAX_DELAY_MS = 4_000;
const DRAIN_MAX_RETRIES = 5;
const MAX_CHILD_TAIL_IDS = 32;

interface ChildrenOptions {
  client(): V2Api;
  id: string;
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
  lastAppliedActiveEpoch: number;
  lastSyncedActiveEpoch: number;
  retryAttempts: number;
  retryCooldownUntil: number;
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
    lastAppliedActiveEpoch: 0,
    lastSyncedActiveEpoch: 0,
    retryAttempts: 0,
    retryCooldownUntil: 0,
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
  private readonly pendingChildren = new Map<string, number>();
  private readonly inFlightChildren = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushDueAt: number | null = null;
  private draining: Promise<void> | null = null;
  private activityEpoch = 0;
  private activeSnapshotEpoch = 0;
  private closed = false;
  constructor(private readonly options: ChildrenOptions) {}
  close() {
    this.closed = true;
    this.clearFlushTimer();
    this.pendingChildren.clear();
    this.inFlightChildren.clear();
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
    this.flushDueAt = null;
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
    const now = Date.now();
    if (child) {
      child.settled = false;
      this.markActivity(child);
      if (
        !this.pendingChildren.has(sessionID) &&
        !this.inFlightChildren.has(sessionID) &&
        now >= child.retryCooldownUntil
      ) {
        child.retryAttempts = 0;
      }
    }
    const dueAt = Math.max(now + delayMs, child?.retryCooldownUntil ?? 0);
    const existing = this.pendingChildren.get(sessionID);
    if (existing === undefined) {
      this.pendingChildren.set(sessionID, dueAt);
    } else if (!child || (child.retryAttempts === 0 && now >= child.retryCooldownUntil)) {
      this.pendingChildren.set(sessionID, Math.min(existing, dueAt));
    }
    if (!this.draining) this.scheduleNextFlush();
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
  private scheduleNextFlush() {
    if (this.closed || this.pendingChildren.size === 0) {
      this.clearFlushTimer();
      return;
    }
    let nextDueAt = Infinity;
    for (const dueAt of this.pendingChildren.values()) {
      if (dueAt < nextDueAt) nextDueAt = dueAt;
    }
    this.scheduleFlush(nextDueAt);
  }
  private scheduleFlush(dueAt: number) {
    if (this.closed) return;
    if (this.flushTimer && this.flushDueAt !== null && this.flushDueAt <= dueAt) return;
    this.clearFlushTimer();
    this.flushDueAt = dueAt;
    const delayMs = Math.max(0, dueAt - Date.now());
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushDueAt = null;
      void this.drainQueued(dueAt);
    }, delayMs);
    this.flushTimer.unref();
  }
  private requeueAfterFailure({ childID, activeEpoch }: { childID: string; activeEpoch: number }) {
    if (this.closed) return;
    const child = this.children.get(childID);
    if (!child || activeEpoch < child.lastSyncedActiveEpoch) return;
    if (child.retryAttempts >= DRAIN_MAX_RETRIES) {
      child.retryCooldownUntil = Date.now() + DRAIN_RETRY_MAX_DELAY_MS;
      const existing = this.pendingChildren.get(childID);
      if (existing !== undefined) {
        this.pendingChildren.set(childID, Math.max(existing, child.retryCooldownUntil));
      }
      return;
    }
    child.retryAttempts += 1;
    const delayMs = Math.min(
      DRAIN_RETRY_MAX_DELAY_MS,
      DRAIN_RETRY_BASE_DELAY_MS * 2 ** (child.retryAttempts - 1),
    );
    const dueAt = Date.now() + delayMs;
    const existing = this.pendingChildren.get(childID);
    this.pendingChildren.set(childID, existing === undefined ? dueAt : Math.max(existing, dueAt));
  }
  private popDueChildren(cutoffMs: number): string[] {
    const due: string[] = [];
    for (const [childID, dueAt] of this.pendingChildren) {
      if (dueAt <= cutoffMs) {
        due.push(childID);
        this.pendingChildren.delete(childID);
      }
    }
    return due;
  }
  private drainQueued(scheduledDueAt: number): Promise<void> {
    if (this.draining) return this.draining;
    this.draining = this.runDrain(Math.max(Date.now(), scheduledDueAt)).finally(() => {
      this.draining = null;
      if (!this.closed && this.pendingChildren.size > 0) {
        this.scheduleNextFlush();
      }
    });
    return this.draining;
  }
  private async runDrain(cutoffMs: number) {
    const childIDs = this.popDueChildren(cutoffMs);
    if (childIDs.length === 0) return;

    for (const childID of childIDs) this.inFlightChildren.add(childID);
    const snapshotEpoch = this.activityEpoch;
    const activeEpoch = ++this.activeSnapshotEpoch;
    try {
      let active: Record<string, unknown>;
      try {
        active = await this.options.client().session.active();
      } catch (error) {
        this.handleActiveDrainError({ error, childIDs, activeEpoch });
        return;
      }
      if (this.closed) return;

      for (const childID of childIDs) {
        if (this.closed) return;
        await this.reconcileQueuedChild({ childID, active, snapshotEpoch, activeEpoch });
      }
    } finally {
      for (const childID of childIDs) this.inFlightChildren.delete(childID);
    }
  }
  private handleActiveDrainError({
    error,
    childIDs,
    activeEpoch,
  }: {
    error: unknown;
    childIDs: readonly string[];
    activeEpoch: number;
  }) {
    if (this.closed) return;
    this.options.reportError?.(error);
    if (!isRetryableOpenCodeError(error)) return;
    for (const childID of childIDs) {
      this.requeueAfterFailure({ childID, activeEpoch });
    }
  }
  private async reconcileQueuedChild({
    childID,
    active,
    snapshotEpoch,
    activeEpoch,
  }: {
    childID: string;
    active: Record<string, unknown>;
    snapshotEpoch: number;
    activeEpoch: number;
  }) {
    const initial = this.children.get(childID);
    if (!initial) return;
    try {
      const info = await this.options.client().session.get({ sessionID: childID });
      if (this.closed) return;
      const current = this.children.get(childID);
      if (current === initial) {
        await this.reconcileChild({
          info,
          parentID: current.parentID,
          active,
          snapshotEpoch,
          activeEpoch,
          force: true,
        });
        if (
          this.children.get(childID) === initial &&
          activeEpoch < current.lastAppliedActiveEpoch &&
          current.lastSyncedActiveEpoch < current.lastAppliedActiveEpoch
        ) {
          this.requeueAfterFailure({ childID, activeEpoch });
        }
      }
    } catch (error) {
      const current = this.children.get(childID);
      if (isSessionNotFoundError(error)) {
        if (current === initial && activeEpoch >= current.lastAppliedActiveEpoch) {
          this.remove(childID);
        }
      } else if (!this.closed) {
        this.options.reportError?.(error);
        if (current === initial && isRetryableOpenCodeError(error)) {
          this.requeueAfterFailure({ childID, activeEpoch });
        }
      }
    }
  }
  async reconcile(parentID: string) {
    const snapshotEpoch = this.activityEpoch;
    const activeEpoch = ++this.activeSnapshotEpoch;
    const active = await this.options.client().session.active();
    if (this.closed) return;
    await this.reconcileTree({ parentID, active, snapshotEpoch, activeEpoch });
  }
  private async reconcileTree({
    parentID,
    active,
    snapshotEpoch,
    activeEpoch,
  }: {
    parentID: string;
    active: Record<string, unknown>;
    snapshotEpoch: number;
    activeEpoch: number;
  }) {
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
        const outcome = await this.reconcileChild({
          info: child,
          parentID,
          active,
          snapshotEpoch,
          activeEpoch,
        });
        if (this.closed) return;
        if (outcome !== "unchanged" || this.hasKnownChildren(child.id)) {
          await this.reconcileTree({ parentID: child.id, active, snapshotEpoch, activeEpoch });
        }
      }
      cursor = page.cursor.next ?? undefined;
    } while (cursor);
    // Updates can move a live child ahead of the cursor. Confirm deletion before pruning.
    for (const [id, previousChild] of previous) {
      if (seen.has(id) || this.closed) continue;
      let info: SessionInfo;
      try {
        info = await this.options.client().session.get({ sessionID: id });
      } catch (error) {
        const current = this.children.get(id);
        if (
          isSessionNotFoundError(error) &&
          current === previousChild &&
          activeEpoch >= current.lastAppliedActiveEpoch
        ) {
          this.remove(id);
        }
        continue;
      }
      if (this.closed) return;
      const outcome = await this.reconcileChild({
        info,
        parentID,
        active,
        snapshotEpoch,
        activeEpoch,
      });
      if (this.closed) return;
      if (outcome !== "unchanged" || this.hasKnownChildren(id)) {
        await this.reconcileTree({ parentID: id, active, snapshotEpoch, activeEpoch });
      }
    }
  }
  private remove(id: string) {
    this.inFlightChildren.delete(id);
    if (this.pendingChildren.delete(id) && !this.draining) {
      this.scheduleNextFlush();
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
      !this.pendingChildren.has(info.id) &&
      !this.inFlightChildren.has(info.id) &&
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
  private async syncChildTimeline({
    child,
    info,
    status,
    snapshotEpoch,
    activeEpoch,
  }: {
    child: Child;
    info: SessionInfo;
    status: ChildStatus;
    snapshotEpoch: number;
    activeEpoch: number;
  }): Promise<void> {
    const fetched = await syncTailMessagesByIds(this.options.client(), info.id, child.tailIds);
    if (
      this.closed ||
      this.children.get(info.id) !== child ||
      activeEpoch < child.lastAppliedActiveEpoch
    ) {
      return;
    }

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
    if (
      this.closed ||
      this.children.get(info.id) !== child ||
      activeEpoch < child.lastAppliedActiveEpoch
    ) {
      return;
    }
    child.timeline.flushStreams(emitTimeline);
    if (
      this.closed ||
      this.children.get(info.id) !== child ||
      activeEpoch < child.lastAppliedActiveEpoch
    ) {
      return;
    }

    if (fetched.length > 0) {
      child.tailIds = mergeTailIds(child.tailIds, fetched);
    }
    this.clearCompletedRetry({ id: info.id, child, snapshotEpoch, activeEpoch });
    this.updateChildSettlement(child, info, status, fetched, snapshotEpoch);
  }
  private clearCompletedRetry({
    id,
    child,
    snapshotEpoch,
    activeEpoch,
  }: {
    id: string;
    child: Child;
    snapshotEpoch: number;
    activeEpoch: number;
  }): void {
    child.lastSyncedActiveEpoch = Math.max(child.lastSyncedActiveEpoch, activeEpoch);
    child.retryAttempts = 0;
    child.retryCooldownUntil = 0;
    if (child.lastActivityEpoch <= snapshotEpoch && this.pendingChildren.delete(id)) {
      if (!this.draining) this.scheduleNextFlush();
    }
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
  private async reconcileChild({
    info,
    parentID,
    active,
    snapshotEpoch,
    activeEpoch,
    force,
  }: {
    info: SessionInfo;
    parentID: string;
    active: Record<string, unknown>;
    snapshotEpoch: number;
    activeEpoch: number;
    force?: boolean;
  }): Promise<"updated" | "unchanged"> {
    const status = resolveChildStatus(info, active);
    const { presentation, signature } = buildChildPresentation(info, this.options.id, status);
    const existing = this.children.get(info.id);
    if (existing && activeEpoch < existing.lastAppliedActiveEpoch) {
      return "unchanged";
    }
    if (!force && this.isUnchangedSettled(existing, info, status, signature)) {
      return "unchanged";
    }

    let child: Child | null;
    try {
      await this.options.reconcilePermissions(info.id);
      if (this.closed) return "unchanged";
      // A child removed while permissions reconciled (e.g. via session.deleted) must not be resurrected.
      if (existing && this.children.get(info.id) !== existing) return "unchanged";
      child = await this.ensureAdoptedChild(info.id, parentID);
    } catch (error) {
      // A child can outlive its worktree. Its runtime cannot be restored until the location returns.
      if (isOpenCodeLocationNotFound(error)) return "unchanged";
      throw error;
    }
    if (!child || activeEpoch < child.lastAppliedActiveEpoch) return "unchanged";

    child.lastAppliedActiveEpoch = activeEpoch;
    if (child.signature !== signature) {
      child.signature = signature;
      this.options.emit({ type: "provider_subagent", provider: "opencode", event: presentation });
    }

    await this.syncChildTimeline({ child, info, status, snapshotEpoch, activeEpoch });
    return "updated";
  }
}
