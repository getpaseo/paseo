import path from "node:path";

export type AcpSubagentStatus = "running" | "completed" | "failed" | "canceled";

export interface AcpSubagentStateError {
  code?: number;
  message?: string;
  data?: unknown;
}

export interface AcpSubagentStatePatch {
  state: string;
  stopReason?: string | null;
  error?: AcpSubagentStateError | null;
  [key: string]: unknown;
}

export interface AcpSubagentUpdateInput {
  sessionId: string;
  title?: string | null;
  description?: string | null;
  state?: AcpSubagentStatePatch | null;
  cwd?: string | null;
}

export interface AcpSubagentRecord {
  readonly nativeSessionId: string;
  readonly parentNativeSessionId: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly cwd: string | null;
  readonly effectiveCwd: string | null;
  readonly status: AcpSubagentStatus;
  readonly subtitle: string | null;
  readonly isActive: boolean;
  readonly toolCallId: string | null;
  readonly displayLabel: string;
}

export interface AcpSubagentUpsertPatch {
  id: string;
  parentSubagentId: string | null;
  title?: string | null;
  description?: string | null;
  cwd?: string | null;
  status?: AcpSubagentStatus;
  subtitle?: string | null;
  toolCallId?: string | null;
}

export type AcpSubagentStateEffect =
  | { type: "cancel_own_permissions"; sessionId: string }
  | { type: "mark_open_tool_calls_canceled"; sessionId: string }
  | { type: "emit_error"; sessionId: string; message: string };

export interface AcpSubagentUpdateResult {
  /** Child rows to upsert, the updated child first. */
  upserts: AcpSubagentUpsertPatch[];
  effects: AcpSubagentStateEffect[];
}

export interface AcpSubagentSettlement {
  childSessionId: string;
  upsertPatch: AcpSubagentUpsertPatch;
}

interface MutableSubagentEntry {
  nativeSessionId: string;
  parentNativeSessionId: string;
  title: string | null;
  description: string | null;
  cwd: string | null;
  effectiveCwd: string | null;
  status: AcpSubagentStatus;
  subtitle: string | null;
  hasConfirmedLiveState: boolean;
  isActive: boolean;
  toolCallId: string | null;
  lastErrorKey: string | null;
}

const STATE_UNKNOWN_SUBTITLE = "State unknown";
const DISCONNECTED_SUBTITLE = "Disconnected";

function formatDisplayLabel(entry: MutableSubagentEntry): string {
  const title = entry.title?.trim();
  if (title) return title;
  const description = entry.description?.trim();
  if (description) return description;
  return entry.nativeSessionId;
}

function snapshotEntry(entry: MutableSubagentEntry): AcpSubagentRecord {
  return {
    nativeSessionId: entry.nativeSessionId,
    parentNativeSessionId: entry.parentNativeSessionId,
    title: entry.title,
    description: entry.description,
    cwd: entry.cwd,
    effectiveCwd: entry.effectiveCwd,
    status: entry.status,
    subtitle: entry.subtitle,
    isActive: entry.isActive,
    toolCallId: entry.toolCallId,
    displayLabel: formatDisplayLabel(entry),
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const FAILURE_MESSAGES: Record<string, string> = {
  refusal: "Subagent refused the request",
  max_tokens: "Subagent stopped after reaching max tokens",
  max_turn_requests: "Subagent stopped after reaching max turn requests",
};

/** The failure a stop reason reports: its message, null without one, undefined if none. */
function failureFor(stopReason: string, error: unknown): string | null | undefined {
  if (stopReason !== "error") {
    return Object.hasOwn(FAILURE_MESSAGES, stopReason) ? FAILURE_MESSAGES[stopReason] : undefined;
  }
  const message = isObjectRecord(error) ? error.message : undefined;
  return typeof message === "string" && message.length > 0 ? message : null;
}

export interface AcpSubagentRegistryOptions {
  onWarning?: (message: string) => void;
}

/** Which parts of a child an update changed, and so belong in its patch. */
interface ChangedFields {
  title: boolean;
  description: boolean;
  cwd: boolean;
  state: boolean;
}

/** Which metadata fields changed during an update patch. */
interface MetadataPatchResult {
  titlePatched: boolean;
  descriptionPatched: boolean;
  cwdChanged: boolean;
}

/**
 * State of one session's ACP v1 child sessions: identity, cwd inheritance,
 * replay/live phase, and work-state transitions.
 */
export class AcpSubagentRegistry {
  private readonly onWarning?: (message: string) => void;
  private rootSessionId: string | null = null;
  private rootCwd: string | null = null;
  private replaying = false;
  private readonly children = new Map<string, MutableSubagentEntry>();

  constructor(options: AcpSubagentRegistryOptions = {}) {
    this.onWarning = options.onWarning;
  }

  get isReplaying(): boolean {
    return this.replaying;
  }

  setRoot(rootSessionId: string, rootCwd: string | null): void {
    this.rootSessionId = rootSessionId;
    this.rootCwd = rootCwd && path.isAbsolute(rootCwd) ? rootCwd : null;
  }

  /**
   * `session/load` replay is history: children it announces stay completed with
   * an unknown state until a live update reports otherwise.
   */
  beginReplay(): void {
    this.replaying = true;
  }

  endReplay(): void {
    this.replaying = false;
  }

  /** Settles active children; their live state can no longer be observed. */
  disconnect(): AcpSubagentSettlement[] {
    const settlements: AcpSubagentSettlement[] = [];
    for (const entry of this.children.values()) {
      if (!entry.isActive) continue;
      entry.isActive = false;
      entry.hasConfirmedLiveState = false;
      entry.status = "completed";
      entry.subtitle = DISCONNECTED_SUBTITLE;
      entry.lastErrorKey = null;
      settlements.push({
        childSessionId: entry.nativeSessionId,
        upsertPatch: {
          id: entry.nativeSessionId,
          parentSubagentId: this.parentSubagentIdFor(entry),
          status: "completed",
          subtitle: DISCONNECTED_SUBTITLE,
        },
      });
    }
    return settlements;
  }

  isRoot(sessionId: string): boolean {
    return this.rootSessionId !== null && sessionId === this.rootSessionId;
  }

  isKnownSession(sessionId: string): boolean {
    return this.isRoot(sessionId) || this.children.has(sessionId);
  }

  getChild(sessionId: string): AcpSubagentRecord | undefined {
    const entry = this.children.get(sessionId);
    return entry ? snapshotEntry(entry) : undefined;
  }

  hasActiveChildren(): boolean {
    for (const entry of this.children.values()) {
      if (entry.isActive) return true;
    }
    return false;
  }

  getEffectiveCwd(sessionId: string): string | null {
    if (this.isRoot(sessionId)) return this.rootCwd;
    return this.children.get(sessionId)?.effectiveCwd ?? null;
  }

  linkToolCallId(
    ownerSessionId: string,
    childSessionId: string,
    toolCallId: string,
  ): AcpSubagentUpsertPatch | null {
    const entry = this.children.get(childSessionId);
    if (!entry) return null;
    if (entry.parentNativeSessionId !== ownerSessionId) return null;
    if (entry.toolCallId !== null) return null;
    entry.toolCallId = toolCallId;
    return {
      id: entry.nativeSessionId,
      parentSubagentId: this.parentSubagentIdFor(entry),
      toolCallId,
    };
  }

  applySubagentUpdate(
    outerSessionId: string,
    update: AcpSubagentUpdateInput,
  ): AcpSubagentUpdateResult {
    if (!this.isKnownSession(outerSessionId)) {
      this.onWarning?.(`Ignoring subagent_update from unknown parent session '${outerSessionId}'`);
      return { upserts: [], effects: [] };
    }

    const existing = this.children.get(update.sessionId);
    const isPatch = existing?.parentNativeSessionId === outerSessionId;
    // Single Zed-style guard: reject self-parent, root-as-child, ancestor cycles,
    // and cross-parent reparenting in one check.
    if (!isPatch && this.isKnownSession(update.sessionId)) {
      this.onWarning?.(
        `Rejecting subagent_update cycle or reparent for '${update.sessionId}' under '${outerSessionId}'`,
      );
      return { upserts: [], effects: [] };
    }

    const entry = existing ?? this.newEntry(outerSessionId, update.sessionId);
    const metadata = this.applyMetadataPatch(entry, update);
    const effects: AcpSubagentStateEffect[] = [];
    // Replayed state is history, never a live report.
    const stateChanged =
      !this.replaying &&
      update.state !== undefined &&
      this.applyStatePatch(entry, update.state, effects);
    this.children.set(entry.nativeSessionId, entry);

    // A new child is announced with its whole state; a known one with what changed.
    const upserts = this.upsertsFor(entry, {
      title: metadata.titlePatched,
      description: metadata.descriptionPatched,
      cwd: isPatch ? metadata.cwdChanged : entry.effectiveCwd !== null,
      state: isPatch ? stateChanged : true,
    });
    if (metadata.cwdChanged) {
      upserts.push(...this.propagateCwdFrom(entry.nativeSessionId));
    }
    return { upserts, effects };
  }

  private newEntry(parentNativeSessionId: string, nativeSessionId: string): MutableSubagentEntry {
    return {
      nativeSessionId,
      parentNativeSessionId,
      title: null,
      description: null,
      cwd: null,
      effectiveCwd: this.getEffectiveCwd(parentNativeSessionId),
      status: "completed",
      subtitle: STATE_UNKNOWN_SUBTITLE,
      hasConfirmedLiveState: false,
      isActive: false,
      toolCallId: null,
      lastErrorKey: null,
    };
  }

  private upsertsFor(
    entry: MutableSubagentEntry,
    changed: ChangedFields,
  ): AcpSubagentUpsertPatch[] {
    if (!changed.title && !changed.description && !changed.cwd && !changed.state) return [];
    const patch: AcpSubagentUpsertPatch = {
      id: entry.nativeSessionId,
      parentSubagentId: this.parentSubagentIdFor(entry),
    };
    if (changed.title) patch.title = entry.title;
    if (changed.description) patch.description = entry.description;
    if (changed.cwd) patch.cwd = entry.effectiveCwd;
    if (changed.state) {
      patch.status = entry.status;
      patch.subtitle = entry.subtitle;
    }
    return [patch];
  }

  private applyMetadataPatch(
    entry: MutableSubagentEntry,
    update: AcpSubagentUpdateInput,
  ): MetadataPatchResult {
    let titlePatched = false;
    if (update.title !== undefined && entry.title !== update.title) {
      entry.title = update.title;
      titlePatched = true;
    }

    let descriptionPatched = false;
    if (update.description !== undefined && entry.description !== update.description) {
      entry.description = update.description;
      descriptionPatched = true;
    }

    const previousEffectiveCwd = entry.effectiveCwd;
    if (update.cwd === null) {
      entry.cwd = null;
    } else if (update.cwd !== undefined) {
      if (path.isAbsolute(update.cwd)) {
        entry.cwd = update.cwd;
      } else {
        this.onWarning?.(
          `Ignoring relative path for subagent '${entry.nativeSessionId}' cwd: '${update.cwd}'`,
        );
      }
    }
    entry.effectiveCwd = entry.cwd ?? this.getEffectiveCwd(entry.parentNativeSessionId);

    return {
      titlePatched,
      descriptionPatched,
      cwdChanged: previousEffectiveCwd !== entry.effectiveCwd,
    };
  }

  /** Returns whether what the child reports as its state changed. */
  private applyStatePatch(
    entry: MutableSubagentEntry,
    stateUpdate: AcpSubagentStatePatch | null,
    effects: AcpSubagentStateEffect[],
  ): boolean {
    const { status, subtitle, hasConfirmedLiveState } = entry;
    if (stateUpdate === null) {
      this.leaveRunning(entry, { confirmed: false });
    } else {
      this.applyReportedState(entry, stateUpdate, effects);
    }
    return (
      status !== entry.status ||
      subtitle !== entry.subtitle ||
      hasConfirmedLiveState !== entry.hasConfirmedLiveState
    );
  }

  /** An unrecognized state leaves the child as it was. */
  private applyReportedState(
    entry: MutableSubagentEntry,
    stateUpdate: AcpSubagentStatePatch,
    effects: AcpSubagentStateEffect[],
  ): void {
    switch (stateUpdate.state) {
      case "unknown":
        // Stop presenting as confirmed running, without canceling pending permissions.
        this.leaveRunning(entry, { confirmed: true });
        break;
      case "running":
      case "requires_action":
        entry.status = "running";
        entry.subtitle = null;
        entry.isActive = true;
        entry.hasConfirmedLiveState = true;
        entry.lastErrorKey = null;
        break;
      case "idle":
        this.settleIdle(entry, stateUpdate, effects);
        break;
      default:
        break;
    }
  }

  private leaveRunning(entry: MutableSubagentEntry, options: { confirmed: boolean }): void {
    entry.status = "completed";
    entry.subtitle = STATE_UNKNOWN_SUBTITLE;
    entry.isActive = false;
    entry.hasConfirmedLiveState = options.confirmed;
    entry.lastErrorKey = null;
  }

  private settleIdle(
    entry: MutableSubagentEntry,
    stateUpdate: AcpSubagentStatePatch,
    effects: AcpSubagentStateEffect[],
  ): void {
    const stopReason = typeof stateUpdate.stopReason === "string" ? stateUpdate.stopReason : "";
    entry.subtitle = null;
    entry.isActive = false;
    entry.hasConfirmedLiveState = true;

    if (stopReason === "cancelled") {
      entry.status = "canceled";
      entry.lastErrorKey = null;
      effects.push({ type: "cancel_own_permissions", sessionId: entry.nativeSessionId });
      effects.push({ type: "mark_open_tool_calls_canceled", sessionId: entry.nativeSessionId });
      return;
    }

    const failure = failureFor(stopReason, stateUpdate.error);
    if (failure === undefined) {
      // Idle alone does not cancel unrelated pending permissions.
      entry.status = "completed";
      entry.lastErrorKey = null;
      return;
    }
    entry.status = "failed";
    if (failure === null) {
      entry.lastErrorKey = null;
    } else {
      this.emitFailureOnce(entry, stopReason, failure, effects);
    }
  }

  private emitFailureOnce(
    entry: MutableSubagentEntry,
    reason: string,
    message: string,
    effects: AcpSubagentStateEffect[],
  ): void {
    const key = `${reason}:${message}`;
    if (entry.lastErrorKey === key) return;
    entry.lastErrorKey = key;
    effects.push({ type: "emit_error", sessionId: entry.nativeSessionId, message });
  }

  private propagateCwdFrom(parentSessionId: string): AcpSubagentUpsertPatch[] {
    const parentEffectiveCwd = this.getEffectiveCwd(parentSessionId);
    const patches: AcpSubagentUpsertPatch[] = [];
    for (const entry of this.children.values()) {
      if (entry.parentNativeSessionId !== parentSessionId) continue;
      if (entry.cwd !== null || entry.effectiveCwd === parentEffectiveCwd) continue;
      entry.effectiveCwd = parentEffectiveCwd;
      patches.push({
        id: entry.nativeSessionId,
        parentSubagentId: this.parentSubagentIdFor(entry),
        cwd: entry.effectiveCwd,
      });
      patches.push(...this.propagateCwdFrom(entry.nativeSessionId));
    }
    return patches;
  }

  private parentSubagentIdFor(entry: MutableSubagentEntry): string | null {
    return entry.parentNativeSessionId === this.rootSessionId ? null : entry.parentNativeSessionId;
  }
}
