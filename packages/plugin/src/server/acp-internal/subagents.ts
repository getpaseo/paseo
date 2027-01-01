import type {
  ContentBlock,
  SessionMessage,
  SessionMessageChunk,
  StateUpdate,
  SubagentUpdate,
} from "@agentclientprotocol/sdk";

export type AcpSubagentStatus = "running" | "completed" | "failed" | "canceled";

export interface AcpSubagentRecord {
  readonly id: string;
  readonly parentSessionId: string;
  /** Direct subagent parent ID, or `null` when the immediate parent is the root session. */
  readonly parentSubagentId: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly status: AcpSubagentStatus;
  readonly ownCwd: string | null;
  readonly effectiveCwd: string;
  readonly ownAdditionalDirectories: readonly string[] | null;
  readonly canCancel: boolean;
  readonly toolCallId: string | null;
}

export interface AcpSubagentApplyResult {
  readonly record: AcpSubagentRecord;
  readonly isNew: boolean;
  readonly statusChanged: boolean;
  readonly previousStatus: AcpSubagentStatus | null;
  readonly metadataChanged: boolean;
  /** True when this live update transitioned the child to idle with `stopReason: "cancelled"`. */
  readonly cancelledNow: boolean;
  /** Present when an idle `stopReason: "error"` snapshot includes an error message. */
  readonly errorMessage: string | null;
  /** Descendants whose inherited `effectiveCwd` changed because this child's `cwd` changed. */
  readonly inheritedCwdUpdates: readonly AcpSubagentRecord[];
  /** True on any child state transition (including replay where running/idle both map to completed). */
  readonly resetFallbackMessageIds: boolean;
  /** True when pending permissions for this child must be withdrawn. */
  readonly cancelPermissions: boolean;
  /** Terminal status for still-running child tools when a live child fails or is canceled. */
  readonly terminalizeTools: "canceled" | "failed" | null;
}

interface StoredSubagent {
  id: string;
  parentSessionId: string;
  title: string | null;
  description: string | null;
  status: AcpSubagentStatus;
  lastRawState: string | null;
  ownCwd: string | null;
  ownAdditionalDirectories: readonly string[] | null;
  canCancel: boolean;
  toolCallId: string | null;
}

interface MappedState {
  status: AcpSubagentStatus | null;
  cancelledNow: boolean;
  errorMessage: string | null;
}

/**
 * Shared ACP v1 subagent state machine used by both Paseo's built-in ACP runtime and plugin ACP
 * runtime. Enforces ACP v1 tree invariants, patch semantics, effective `cwd` inheritance,
 * `session/load` replay safety, and `session` tool-call linking in one place.
 */
export class AcpSubagentRegistry {
  private rootSessionId: string | null = null;
  private rootCwd = "";
  private readonly children = new Map<string, StoredSubagent>();
  /** Pending toolCallId links seen before announcement (e.g. out-of-order replay). */
  private readonly pendingToolCallLinks = new Map<
    string,
    { ownerSessionId: string; toolCallId: string }
  >();

  reset(rootSessionId: string, rootCwd: string): void {
    this.rootSessionId = rootSessionId;
    this.rootCwd = rootCwd;
    this.children.clear();
    this.pendingToolCallLinks.clear();
  }

  /**
   * Discards confirmed live state and capabilities for all known children when beginning a
   * `session/load` or `session/resume`, per ACP v1 "What the Client keeps".
   */
  discardConfirmedState(): void {
    for (const child of this.children.values()) {
      child.canCancel = false;
      if (child.status === "running") {
        child.status = "completed";
      }
    }
  }

  isKnownSession(sessionId: string): boolean {
    if (!sessionId) return false;
    return sessionId === this.rootSessionId || this.children.has(sessionId);
  }

  isChildSession(sessionId: string): boolean {
    return this.children.has(sessionId);
  }

  hasRunningChild(): boolean {
    for (const child of this.children.values()) {
      if (child.status === "running") return true;
    }
    return false;
  }

  runningChildIds(): string[] {
    const ids: string[] = [];
    for (const child of this.children.values()) {
      if (child.status === "running") ids.push(child.id);
    }
    return ids;
  }

  childIds(): string[] {
    return [...this.children.keys()];
  }

  get(sessionId: string): AcpSubagentRecord | undefined {
    const child = this.children.get(sessionId);
    return child ? this.snapshot(child) : undefined;
  }

  effectiveCwd(sessionId: string): string | undefined {
    if (sessionId === this.rootSessionId) return this.rootCwd || undefined;
    let current = this.children.get(sessionId);
    if (!current) return undefined;
    const seen = new Set<string>();
    while (current) {
      if (current.ownCwd !== null) return current.ownCwd;
      if (seen.has(current.id)) break;
      seen.add(current.id);
      if (current.parentSessionId === this.rootSessionId) break;
      current = this.children.get(current.parentSessionId);
    }
    return this.rootCwd || undefined;
  }

  /**
   * Marks every currently `"running"` child as `"completed"` (unconfirmed) after connection loss
   * without inferring failure or cancellation, and returns the updated records.
   */
  markDisconnected(): AcpSubagentRecord[] {
    const transitioned: AcpSubagentRecord[] = [];
    for (const child of this.children.values()) {
      child.canCancel = false;
      if (child.status === "running") {
        child.status = "completed";
        transitioned.push(this.snapshot(child));
      }
    }
    return transitioned;
  }

  applySubagentUpdate(
    outerSessionId: string,
    update: SubagentUpdate,
    options?: { isReplay?: boolean },
  ): AcpSubagentApplyResult | null {
    const childId = normalizeOptionalText(update.sessionId);
    if (!childId || !this.isKnownSession(outerSessionId)) return null;
    if (childId === outerSessionId || childId === this.rootSessionId) return null;

    const existing = this.children.get(childId);
    // Reject reparenting an existing child (also prevents cycles since existing nodes already have
    // a fixed ancestor path to root).
    if (existing && existing.parentSessionId !== outerSessionId) return null;

    const isReplay = options?.isReplay === true;
    const isNew = !existing;
    const previousStatus = existing?.status ?? null;
    const previousSnapshot = existing ? this.snapshot(existing) : null;
    const child = existing ?? this.createChildRecord(outerSessionId, childId);

    applySubagentMetadataPatch(child, update);

    const { mapped, rawStateChanged } = applySubagentStatePatch({
      child,
      update,
      isNew,
      isReplay,
    });

    if (isNew) {
      this.children.set(childId, child);
    }

    const record = this.snapshot(child);
    const statusChanged = !isNew && previousStatus !== record.status;
    const { cwdChanged, metadataChanged } = diffSubagentMetadata(previousSnapshot, record);
    const inheritedCwdUpdates = cwdChanged ? this.inheritingDescendantsOf(childId) : [];
    const policy = computeChildLifecyclePolicy({
      isNew,
      isReplay,
      statusChanged,
      rawStateChanged,
      status: record.status,
      cancelledNow: mapped.cancelledNow,
    });

    return {
      record,
      isNew,
      statusChanged,
      previousStatus,
      metadataChanged,
      cancelledNow: mapped.cancelledNow,
      errorMessage: mapped.errorMessage,
      inheritedCwdUpdates,
      ...policy,
    };
  }

  private inheritingDescendantsOf(parentId: string): AcpSubagentRecord[] {
    const updated: AcpSubagentRecord[] = [];
    for (const candidate of this.children.values()) {
      if (candidate.parentSessionId !== parentId || candidate.ownCwd !== null) continue;
      updated.push(this.snapshot(candidate), ...this.inheritingDescendantsOf(candidate.id));
    }
    return updated;
  }

  private createChildRecord(outerSessionId: string, childId: string): StoredSubagent {
    const pendingLink = this.pendingToolCallLinks.get(childId);
    let toolCallId: string | null = null;
    if (pendingLink && pendingLink.ownerSessionId === outerSessionId) {
      this.pendingToolCallLinks.delete(childId);
      toolCallId = pendingLink.toolCallId;
    }
    return {
      id: childId,
      parentSessionId: outerSessionId,
      title: null,
      description: null,
      status: "completed",
      lastRawState: null,
      ownCwd: null,
      ownAdditionalDirectories: null,
      canCancel: false,
      toolCallId,
    };
  }

  /**
   * Associates a parent's spawning `toolCallId` with its direct child when the parent's tool call
   * carries a `{ type: "session", sessionId }` content item. Only links once.
   */
  linkToolCall(
    ownerSessionId: string,
    childSessionId: string,
    toolCallId: string,
  ): AcpSubagentRecord | null {
    if (!ownerSessionId || !childSessionId || !toolCallId) return null;
    const child = this.children.get(childSessionId);
    if (!child) {
      if (!this.pendingToolCallLinks.has(childSessionId)) {
        this.pendingToolCallLinks.set(childSessionId, { ownerSessionId, toolCallId });
      }
      return null;
    }
    if (child.parentSessionId !== ownerSessionId || child.toolCallId !== null) return null;
    child.toolCallId = toolCallId;
    return this.snapshot(child);
  }

  private snapshot(child: StoredSubagent): AcpSubagentRecord {
    return {
      id: child.id,
      parentSessionId: child.parentSessionId,
      parentSubagentId: child.parentSessionId === this.rootSessionId ? null : child.parentSessionId,
      title: child.title,
      description: child.description,
      status: child.status,
      ownCwd: child.ownCwd,
      effectiveCwd: this.effectiveCwd(child.id) ?? this.rootCwd,
      ownAdditionalDirectories: child.ownAdditionalDirectories,
      canCancel: child.canCancel,
      toolCallId: child.toolCallId,
    };
  }
}

function applySubagentStatePatch(input: {
  child: StoredSubagent;
  update: SubagentUpdate;
  isNew: boolean;
  isReplay: boolean;
}): { mapped: MappedState; rawStateChanged: boolean } {
  const { child, update, isNew, isReplay } = input;
  // Per ACP v1: capabilities in replayed session/load updates are historical and MUST NOT
  // become effective capabilities.
  if (!isReplay && update.capabilities !== undefined) {
    child.canCancel = canCancelFromCapabilities(update.capabilities);
  }
  const previousRawState = child.lastRawState;
  const nextRawState = rawSubagentState(update.state);
  if (nextRawState !== undefined) {
    child.lastRawState = nextRawState;
  }
  const mapped = mapSubagentState({
    state: update.state,
    currentStatus: child.status,
    isReplay,
  });
  if (mapped.status !== null) {
    child.status = mapped.status;
  }
  const rawStateChanged = !isNew && nextRawState !== undefined && nextRawState !== previousRawState;
  return { mapped, rawStateChanged };
}

function applySubagentMetadataPatch(child: StoredSubagent, update: SubagentUpdate): void {
  if (update.title !== undefined) {
    child.title = normalizeOptionalText(update.title);
  }
  if (update.description !== undefined) {
    child.description = normalizeOptionalText(update.description);
  }
  if (update.cwd !== undefined) {
    child.ownCwd = normalizeOptionalText(update.cwd);
  }
  if (update.additionalDirectories !== undefined) {
    child.ownAdditionalDirectories =
      update.additionalDirectories === null ? null : [...update.additionalDirectories];
  }
}

function canCancelFromCapabilities(capabilities: SubagentUpdate["capabilities"]): boolean {
  return (
    capabilities !== null &&
    typeof capabilities === "object" &&
    capabilities.cancel != null &&
    typeof capabilities.cancel === "object"
  );
}

function mapSubagentState(input: {
  state: StateUpdate | null | undefined;
  currentStatus: AcpSubagentStatus;
  isReplay: boolean;
}): MappedState {
  const { state, currentStatus, isReplay } = input;
  if (state === undefined) {
    return { status: null, cancelledNow: false, errorMessage: null };
  }
  if (state === null) {
    return {
      status: currentStatus === "running" ? "completed" : null,
      cancelledNow: false,
      errorMessage: null,
    };
  }

  if (state.state === "running" || state.state === "requires_action") {
    // Per ACP v1: replayed running/requires_action states do not confirm active work now.
    if (isReplay) {
      return {
        status: currentStatus === "running" ? "completed" : null,
        cancelledNow: false,
        errorMessage: null,
      };
    }
    return { status: "running", cancelledNow: false, errorMessage: null };
  }

  if (state.state === "idle") {
    const stopReason = "stopReason" in state ? state.stopReason : undefined;
    if (stopReason === "cancelled") {
      return {
        status: "canceled",
        cancelledNow: !isReplay,
        errorMessage: null,
      };
    }
    if (stopReason === "error") {
      const errorObj = "error" in state ? state.error : undefined;
      const errorMessage =
        errorObj &&
        typeof errorObj === "object" &&
        "message" in errorObj &&
        typeof errorObj.message === "string" &&
        errorObj.message.trim().length > 0
          ? errorObj.message.trim()
          : null;
      return {
        status: "failed",
        cancelledNow: false,
        errorMessage,
      };
    }
    return { status: "completed", cancelledNow: false, errorMessage: null };
  }

  if (state.state === "unknown") {
    return {
      status: currentStatus === "running" ? "completed" : null,
      cancelledNow: false,
      errorMessage: null,
    };
  }

  // Unrecognized custom/future state discriminator: leave status unchanged.
  return { status: null, cancelledNow: false, errorMessage: null };
}

export type AcpSessionMessageOp =
  | {
      readonly type: "append";
      readonly source: "session_message" | "user_message_chunk";
      readonly role: "user_message" | "assistant_message";
      readonly messageId: string | null;
      readonly effectiveMessageId: string;
      readonly text: string;
      readonly delta: string;
    }
  | {
      readonly type: "replace";
      readonly source: "session_message";
      readonly role: "user_message" | "assistant_message";
      readonly messageId: string;
      readonly effectiveMessageId: string;
      readonly previousEffectiveMessageId: string;
      readonly text: string;
      readonly delta: string;
    }
  | {
      readonly type: "clear";
      readonly source: "session_message";
      readonly role: "user_message" | "assistant_message";
      readonly messageId: string;
      readonly effectiveMessageId: string;
      readonly previousEffectiveMessageId: string;
    };

interface StoredSessionMessage {
  senderSessionId: string | null;
  recipientSessionId: string | null;
  text: string;
  emittedText: string;
  emittedRole: "user_message" | "assistant_message" | null;
  revision: number;
}

interface PendingIncomingMessage {
  readonly source: "session_message" | "user_message_chunk";
  readonly messageId: string | null;
  readonly effectiveMessageId: string;
  text: string;
}

function effectiveSessionMessageId(messageId: string, revision: number): string {
  return revision === 0 ? messageId : `${messageId}#${revision}`;
}

function rawSubagentState(state: StateUpdate | null | undefined): string | null | undefined {
  if (state === undefined) return undefined;
  if (state === null) return null;
  return state.state;
}

function computeChildLifecyclePolicy(input: {
  isNew: boolean;
  isReplay: boolean;
  statusChanged: boolean;
  rawStateChanged: boolean;
  status: AcpSubagentStatus;
  cancelledNow: boolean;
}): Pick<
  AcpSubagentApplyResult,
  "resetFallbackMessageIds" | "cancelPermissions" | "terminalizeTools"
> {
  const { isNew, isReplay, statusChanged, rawStateChanged, status, cancelledNow } = input;
  const liveStop = !isReplay && statusChanged && status !== "running";
  return {
    resetFallbackMessageIds: !isNew && (statusChanged || rawStateChanged),
    cancelPermissions: cancelledNow || liveStop,
    terminalizeTools: liveStop && (status === "canceled" || status === "failed") ? status : null,
  };
}

function diffSubagentMetadata(
  previous: AcpSubagentRecord | null,
  current: AcpSubagentRecord,
): { cwdChanged: boolean; metadataChanged: boolean } {
  if (previous === null) return { cwdChanged: false, metadataChanged: false };
  const cwdChanged = previous.effectiveCwd !== current.effectiveCwd;
  const metadataChanged =
    cwdChanged || previous.title !== current.title || previous.description !== current.description;
  return { cwdChanged, metadataChanged };
}

/**
 * Reassembles ACP v1 `session_message`, `session_message_chunk`, and legacy `user_message_chunk`
 * updates per child session, classifies direction into `user_message` (incoming) or
 * `assistant_message` (outgoing), and owns all child incoming-message buffering and flushing so
 * both ACP runtimes emit identical ordered operations.
 */
export class AcpSessionMessageAssembler {
  private readonly messages = new Map<string, StoredSessionMessage>();
  private readonly pendingIncoming = new Map<string, PendingIncomingMessage>();

  clear(sessionId?: string): void {
    if (!sessionId) {
      this.messages.clear();
      this.pendingIncoming.clear();
      return;
    }
    this.pendingIncoming.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of this.messages.keys()) {
      if (key.startsWith(prefix)) this.messages.delete(key);
    }
  }

  flush(sessionId: string): AcpSessionMessageOp[] {
    const pending = this.pendingIncoming.get(sessionId);
    if (!pending) return [];
    this.pendingIncoming.delete(sessionId);
    if (pending.source === "session_message" && pending.messageId) {
      const stored = this.messages.get(`${sessionId}\0${pending.messageId}`);
      if (stored) {
        return this.flushStoredIncoming({ messageId: pending.messageId, stored, pending });
      }
    }
    return [
      {
        type: "append",
        source: pending.source,
        role: "user_message",
        messageId: pending.messageId,
        effectiveMessageId: pending.effectiveMessageId,
        text: pending.text,
        delta: pending.text,
      },
    ];
  }

  private flushStoredIncoming(input: {
    messageId: string;
    stored: StoredSessionMessage;
    pending: PendingIncomingMessage;
  }): AcpSessionMessageOp[] {
    const { messageId, stored, pending } = input;
    if (stored.emittedRole === "user_message" && pending.text === stored.emittedText) {
      return [];
    }
    const previousEffectiveId = effectiveSessionMessageId(messageId, stored.revision);
    const sameRolePrefix =
      stored.emittedRole === "user_message" && pending.text.startsWith(stored.emittedText);
    if (stored.emittedText.length === 0 || sameRolePrefix) {
      let delta = pending.text;
      if (stored.emittedText.length > 0) {
        delta = pending.text.slice(stored.emittedText.length);
      }
      stored.emittedText = pending.text;
      stored.emittedRole = "user_message";
      return [
        {
          type: "append",
          source: "session_message",
          role: "user_message",
          messageId,
          effectiveMessageId: previousEffectiveId,
          text: pending.text,
          delta,
        },
      ];
    }
    stored.emittedText = pending.text;
    stored.emittedRole = "user_message";
    stored.revision += 1;
    return [
      {
        type: "replace",
        source: "session_message",
        role: "user_message",
        messageId,
        effectiveMessageId: effectiveSessionMessageId(messageId, stored.revision),
        previousEffectiveMessageId: previousEffectiveId,
        text: pending.text,
        delta: pending.text,
      },
    ];
  }

  flushAll(): Array<{ readonly sessionId: string; readonly ops: readonly AcpSessionMessageOp[] }> {
    const results: Array<{
      readonly sessionId: string;
      readonly ops: readonly AcpSessionMessageOp[];
    }> = [];
    for (const sessionId of this.pendingIncoming.keys()) {
      const ops = this.flush(sessionId);
      if (ops.length > 0) results.push({ sessionId, ops });
    }
    return results;
  }

  reduceUserMessageChunk(
    sessionId: string,
    input: {
      text: string;
      messageId?: string | null;
      effectiveId: string;
      hideFromScrollback?: boolean;
    },
  ): AcpSessionMessageOp[] {
    if (input.hideFromScrollback) {
      return this.flush(sessionId);
    }
    if (!input.text) return [];

    const messageId = input.messageId ?? null;
    const ops: AcpSessionMessageOp[] = [];
    const pending = this.pendingIncoming.get(sessionId);
    if (
      pending &&
      !this.isSamePendingUserChunk(pending, { messageId, effectiveId: input.effectiveId })
    ) {
      ops.push(...this.flush(sessionId));
    }

    const current = this.pendingIncoming.get(sessionId);
    if (current) {
      current.text += input.text;
    } else {
      this.pendingIncoming.set(sessionId, {
        source: "user_message_chunk",
        messageId,
        effectiveMessageId: input.effectiveId,
        text: input.text,
      });
    }
    return ops;
  }

  reduceMessage(sessionId: string, update: SessionMessage): AcpSessionMessageOp[] {
    const ops: AcpSessionMessageOp[] = [];
    const pending = this.pendingIncoming.get(sessionId);
    if (
      pending &&
      (pending.source !== "session_message" || pending.messageId !== update.messageId)
    ) {
      ops.push(...this.flush(sessionId));
    }

    const stored = this.ensureStored(sessionId, update.messageId);
    if (update.senderSessionId !== undefined) {
      stored.senderSessionId = update.senderSessionId ?? null;
    }
    if (update.recipientSessionId !== undefined) {
      stored.recipientSessionId = update.recipientSessionId ?? null;
    }

    if (update.content === undefined) return ops;

    const nextText =
      update.content === null || update.content.length === 0
        ? ""
        : update.content
            .map(acpContentBlockToText)
            .filter((part) => part.length > 0)
            .join("\n");

    const currentPending = this.pendingIncoming.get(sessionId);
    const matchesPending =
      currentPending?.source === "session_message" && currentPending.messageId === update.messageId;
    if (!nextText) {
      this.applyClear({
        sessionId,
        messageId: update.messageId,
        stored,
        matchesPending,
        ops,
      });
      return ops;
    }

    this.applyContentSnapshot({
      sessionId,
      messageId: update.messageId,
      stored,
      nextText,
      matchesPending,
      ops,
    });
    return ops;
  }

  reduceChunk(sessionId: string, update: SessionMessageChunk): AcpSessionMessageOp[] {
    const stored = this.ensureStored(sessionId, update.messageId);
    const chunkText = acpContentBlockToText(update.content);
    if (!chunkText) return [];

    const role = sessionMessageRole(sessionId, stored);
    const ops: AcpSessionMessageOp[] = [];
    const pending = this.pendingIncoming.get(sessionId);
    const samePendingSessionMessage =
      pending?.source === "session_message" && pending.messageId === update.messageId;
    if (pending && !samePendingSessionMessage) {
      ops.push(...this.flush(sessionId));
    }
    if (role === "assistant_message" && samePendingSessionMessage) {
      this.pendingIncoming.delete(sessionId);
    }

    stored.text += chunkText;
    const effectiveMessageId = effectiveSessionMessageId(update.messageId, stored.revision);
    if (role === "user_message") {
      this.pendingIncoming.set(sessionId, {
        source: "session_message",
        messageId: update.messageId,
        effectiveMessageId,
        text: stored.text,
      });
      return ops;
    }

    const roleChanged = stored.emittedText.length > 0 && stored.emittedRole !== "assistant_message";
    if (roleChanged) {
      const previousEffectiveId = effectiveMessageId;
      stored.revision += 1;
      stored.emittedText = stored.text;
      stored.emittedRole = "assistant_message";
      ops.push({
        type: "replace",
        source: "session_message",
        role: "assistant_message",
        messageId: update.messageId,
        effectiveMessageId: effectiveSessionMessageId(update.messageId, stored.revision),
        previousEffectiveMessageId: previousEffectiveId,
        text: stored.text,
        delta: stored.text,
      });
      return ops;
    }

    let delta = chunkText;
    if (stored.emittedText.length === 0) {
      delta = stored.text;
    }
    stored.emittedText = stored.text;
    stored.emittedRole = "assistant_message";
    ops.push({
      type: "append",
      source: "session_message",
      role: "assistant_message",
      messageId: update.messageId,
      effectiveMessageId,
      text: stored.text,
      delta,
    });
    return ops;
  }

  private isSamePendingUserChunk(
    pending: PendingIncomingMessage,
    incoming: { messageId: string | null; effectiveId: string },
  ): boolean {
    if (pending.source !== "user_message_chunk") return false;
    if (pending.messageId !== null && incoming.messageId !== null) {
      return pending.messageId === incoming.messageId;
    }
    return pending.effectiveMessageId === incoming.effectiveId;
  }

  private ensureStored(sessionId: string, messageId: string): StoredSessionMessage {
    const key = `${sessionId}\0${messageId}`;
    let stored = this.messages.get(key);
    if (!stored) {
      stored = {
        senderSessionId: null,
        recipientSessionId: null,
        text: "",
        emittedText: "",
        emittedRole: null,
        revision: 0,
      };
      this.messages.set(key, stored);
    }
    return stored;
  }

  private applyClear(input: {
    sessionId: string;
    messageId: string;
    stored: StoredSessionMessage;
    matchesPending: boolean;
    ops: AcpSessionMessageOp[];
  }): void {
    const { sessionId, messageId, stored, matchesPending, ops } = input;
    const previousEffectiveId = effectiveSessionMessageId(messageId, stored.revision);
    const hadEmitted = stored.emittedText.length > 0;
    const clearRole = stored.emittedRole ?? sessionMessageRole(sessionId, stored);
    stored.text = "";
    stored.emittedText = "";
    stored.emittedRole = null;
    if (matchesPending) {
      this.pendingIncoming.delete(sessionId);
    }
    if (!hadEmitted) return;
    stored.revision += 1;
    ops.push({
      type: "clear",
      source: "session_message",
      role: clearRole,
      messageId,
      effectiveMessageId: effectiveSessionMessageId(messageId, stored.revision),
      previousEffectiveMessageId: previousEffectiveId,
    });
  }

  private applyContentSnapshot(input: {
    sessionId: string;
    messageId: string;
    stored: StoredSessionMessage;
    nextText: string;
    matchesPending: boolean;
    ops: AcpSessionMessageOp[];
  }): void {
    const { sessionId, messageId, stored, nextText, matchesPending, ops } = input;
    if (matchesPending) {
      this.pendingIncoming.delete(sessionId);
    }
    const role = sessionMessageRole(sessionId, stored);
    const emittedText = stored.emittedText;
    const previousEffectiveId = effectiveSessionMessageId(messageId, stored.revision);

    if (emittedText.length === 0) {
      stored.text = nextText;
      stored.emittedText = nextText;
      stored.emittedRole = role;
      ops.push({
        type: "append",
        source: "session_message",
        role,
        messageId,
        effectiveMessageId: previousEffectiveId,
        text: nextText,
        delta: nextText,
      });
      return;
    }

    if (stored.emittedRole === role) {
      if (nextText === emittedText) {
        stored.text = nextText;
        return;
      }
      if (nextText.startsWith(emittedText)) {
        const delta = nextText.slice(emittedText.length);
        stored.text = nextText;
        stored.emittedText = nextText;
        ops.push({
          type: "append",
          source: "session_message",
          role,
          messageId,
          effectiveMessageId: previousEffectiveId,
          text: nextText,
          delta,
        });
        return;
      }
    }

    stored.text = nextText;
    stored.emittedText = nextText;
    stored.emittedRole = role;
    stored.revision += 1;
    ops.push({
      type: "replace",
      source: "session_message",
      role,
      messageId,
      effectiveMessageId: effectiveSessionMessageId(messageId, stored.revision),
      previousEffectiveMessageId: previousEffectiveId,
      text: nextText,
      delta: nextText,
    });
  }
}

function sessionMessageRole(
  sessionId: string,
  stored: Pick<StoredSessionMessage, "senderSessionId" | "recipientSessionId">,
): "user_message" | "assistant_message" {
  if (stored.senderSessionId === sessionId && stored.recipientSessionId !== sessionId) {
    return "assistant_message";
  }
  return "user_message";
}

export function acpContentBlockToText(content: ContentBlock): string {
  switch (content.type) {
    case "text":
      return content.text;
    case "resource_link":
      return content.title ?? content.uri;
    case "resource":
      return "text" in content.resource
        ? content.resource.text
        : `[resource:${content.resource.mimeType ?? "binary"}]`;
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    default:
      return "";
  }
}

/** Extracts the referenced child `sessionId` from an ACP tool call's `content` list, if present. */
export function extractSessionReference(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (
      typeof item === "object" &&
      item !== null &&
      "type" in item &&
      item.type === "session" &&
      "sessionId" in item &&
      typeof item.sessionId === "string" &&
      item.sessionId.trim().length > 0
    ) {
      return item.sessionId.trim();
    }
  }
  return undefined;
}

/** Builds Paseo's existing `sub_agent` tool-call detail for an ACP `session` content reference. */
export function buildSubAgentToolCallDetail(input: {
  childSessionId: string;
  toolTitle?: string;
  child?: Pick<AcpSubagentRecord, "title" | "description">;
}): {
  type: "sub_agent";
  subAgentType?: string;
  description?: string;
  childSessionId: string;
  // COMPAT(subagent-log): added in v0.14.1, remove after 2027-04-30.
  log: string;
} {
  const title = normalizeOptionalText(input.toolTitle);
  const subAgentType = input.child?.title ?? title ?? undefined;
  const description =
    input.child?.description ??
    (input.child?.title && title && title !== input.child.title ? title : undefined);
  return {
    type: "sub_agent",
    ...(subAgentType ? { subAgentType } : {}),
    ...(description ? { description } : {}),
    childSessionId: input.childSessionId,
    log: "",
  };
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
