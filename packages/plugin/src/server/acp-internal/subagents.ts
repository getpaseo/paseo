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
}

interface StoredSubagent {
  id: string;
  parentSessionId: string;
  title: string | null;
  description: string | null;
  status: AcpSubagentStatus;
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

    // Per ACP v1: capabilities in replayed session/load updates are historical and MUST NOT
    // become effective capabilities.
    if (!isReplay && update.capabilities !== undefined) {
      child.canCancel = canCancelFromCapabilities(update.capabilities);
    }

    const mapped = mapSubagentState({
      state: update.state,
      currentStatus: child.status,
      isReplay,
    });
    if (mapped.status !== null) {
      child.status = mapped.status;
    }

    if (isNew) {
      this.children.set(childId, child);
    }

    const record = this.snapshot(child);
    const statusChanged = !isNew && previousStatus !== record.status;
    const { cwdChanged, metadataChanged } = diffSubagentMetadata(previousSnapshot, record);
    const inheritedCwdUpdates = cwdChanged ? this.inheritingDescendantsOf(childId) : [];

    return {
      record,
      isNew,
      statusChanged,
      previousStatus,
      metadataChanged,
      cancelledNow: mapped.cancelledNow,
      errorMessage: mapped.errorMessage,
      inheritedCwdUpdates,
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

export type AssembledSessionMessageKind = "append" | "replace" | "clear" | "unchanged";

export interface AssembledSessionMessage {
  readonly kind: AssembledSessionMessageKind;
  readonly role: "user_message" | "assistant_message";
  readonly messageId: string;
  readonly effectiveMessageId: string;
  readonly previousEffectiveMessageId: string | null;
  readonly text: string;
  readonly delta: string;
  readonly textChanged: boolean;
  readonly isChunk: boolean;
}

interface StoredSessionMessage {
  senderSessionId: string | null;
  recipientSessionId: string | null;
  text: string;
  revision: number;
}

function effectiveSessionMessageId(messageId: string, revision: number): string {
  return revision === 0 ? messageId : `${messageId}#${revision}`;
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
 * Reassembles ACP v1 `session_message` and `session_message_chunk` updates per `(sessionId, messageId)`
 * and classifies direction within a child session into `user_message` (incoming) or
 * `assistant_message` (outgoing).
 */
export class AcpSessionMessageAssembler {
  private readonly messages = new Map<string, StoredSessionMessage>();

  clear(sessionId?: string): void {
    if (!sessionId) {
      this.messages.clear();
      return;
    }
    const prefix = `${sessionId}\0`;
    for (const key of this.messages.keys()) {
      if (key.startsWith(prefix)) this.messages.delete(key);
    }
  }

  applyMessage(sessionId: string, update: SessionMessage): AssembledSessionMessage | null {
    const key = `${sessionId}\0${update.messageId}`;
    const stored = this.messages.get(key) ?? {
      senderSessionId: null,
      recipientSessionId: null,
      text: "",
      revision: 0,
    };
    if (update.senderSessionId !== undefined) {
      stored.senderSessionId = update.senderSessionId ?? null;
    }
    if (update.recipientSessionId !== undefined) {
      stored.recipientSessionId = update.recipientSessionId ?? null;
    }
    const previousText = stored.text;
    const previousEffectiveId = effectiveSessionMessageId(update.messageId, stored.revision);
    this.messages.set(key, stored);

    if (update.content === undefined) {
      if (!stored.text) return null;
      return {
        kind: "unchanged",
        role: sessionMessageRole(sessionId, stored),
        messageId: update.messageId,
        effectiveMessageId: previousEffectiveId,
        previousEffectiveMessageId: null,
        text: stored.text,
        delta: "",
        textChanged: false,
        isChunk: false,
      };
    }

    const nextText =
      update.content === null || update.content.length === 0
        ? ""
        : update.content
            .map(acpContentBlockToText)
            .filter((part) => part.length > 0)
            .join("\n");

    if (!nextText) {
      stored.text = "";
      if (!previousText) return null;
      stored.revision += 1;
      return {
        kind: "clear",
        role: sessionMessageRole(sessionId, stored),
        messageId: update.messageId,
        effectiveMessageId: effectiveSessionMessageId(update.messageId, stored.revision),
        previousEffectiveMessageId: previousEffectiveId,
        text: "",
        delta: "",
        textChanged: true,
        isChunk: false,
      };
    }

    if (nextText === previousText) {
      return {
        kind: "unchanged",
        role: sessionMessageRole(sessionId, stored),
        messageId: update.messageId,
        effectiveMessageId: previousEffectiveId,
        previousEffectiveMessageId: null,
        text: stored.text,
        delta: "",
        textChanged: false,
        isChunk: false,
      };
    }

    if (previousText.length === 0 || nextText.startsWith(previousText)) {
      const delta = nextText.slice(previousText.length);
      stored.text = nextText;
      return {
        kind: "append",
        role: sessionMessageRole(sessionId, stored),
        messageId: update.messageId,
        effectiveMessageId: previousEffectiveId,
        previousEffectiveMessageId: null,
        text: stored.text,
        delta,
        textChanged: true,
        isChunk: false,
      };
    }

    stored.text = nextText;
    stored.revision += 1;
    return {
      kind: "replace",
      role: sessionMessageRole(sessionId, stored),
      messageId: update.messageId,
      effectiveMessageId: effectiveSessionMessageId(update.messageId, stored.revision),
      previousEffectiveMessageId: previousEffectiveId,
      text: stored.text,
      delta: nextText,
      textChanged: true,
      isChunk: false,
    };
  }

  applyChunk(sessionId: string, update: SessionMessageChunk): AssembledSessionMessage | null {
    const key = `${sessionId}\0${update.messageId}`;
    const stored = this.messages.get(key) ?? {
      senderSessionId: null,
      recipientSessionId: null,
      text: "",
      revision: 0,
    };
    const chunkText = acpContentBlockToText(update.content);
    this.messages.set(key, stored);
    if (!chunkText) return null;
    stored.text += chunkText;
    return {
      kind: "append",
      role: sessionMessageRole(sessionId, stored),
      messageId: update.messageId,
      effectiveMessageId: effectiveSessionMessageId(update.messageId, stored.revision),
      previousEffectiveMessageId: null,
      text: stored.text,
      delta: chunkText,
      textChanged: true,
      isChunk: true,
    };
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
