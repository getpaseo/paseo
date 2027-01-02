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

function formatDisplayLabel(entry: {
  title: string | null;
  description: string | null;
  nativeSessionId: string;
}): string {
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

export interface AcpSubagentRegistryOptions {
  onWarning?: (message: string) => void;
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
    if (existing && existing.parentNativeSessionId === outerSessionId) {
      return this.patchExistingChild(existing, update);
    }

    // Single Zed-style guard: reject self-parent, root-as-child, ancestor cycles,
    // and cross-parent reparenting in one check.
    if (this.isKnownSession(update.sessionId)) {
      this.onWarning?.(
        `Rejecting subagent_update cycle or reparent for '${update.sessionId}' under '${outerSessionId}'`,
      );
      return { upserts: [], effects: [] };
    }

    return this.openNewChild(outerSessionId, update);
  }

  private openNewChild(
    parentNativeSessionId: string,
    update: AcpSubagentUpdateInput,
  ): AcpSubagentUpdateResult {
    const entry: MutableSubagentEntry = {
      nativeSessionId: update.sessionId,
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

    const metadata = this.applyMetadataPatch(entry, update);
    const effects: AcpSubagentStateEffect[] = [];
    if (!this.replaying && update.state !== undefined) {
      this.applyStatePatch(entry, update.state, effects);
    }
    this.children.set(entry.nativeSessionId, entry);

    const upsertPatch: AcpSubagentUpsertPatch = {
      id: entry.nativeSessionId,
      parentSubagentId: this.parentSubagentIdFor(entry),
      status: entry.status,
      subtitle: entry.subtitle,
    };
    if (metadata.titlePatched) {
      upsertPatch.title = entry.title;
    }
    if (metadata.descriptionPatched) {
      upsertPatch.description = entry.description;
    }
    if (entry.effectiveCwd !== null) {
      upsertPatch.cwd = entry.effectiveCwd;
    }
    return { upserts: [upsertPatch], effects };
  }

  private patchExistingChild(
    entry: MutableSubagentEntry,
    update: AcpSubagentUpdateInput,
  ): AcpSubagentUpdateResult {
    const metadata = this.applyMetadataPatch(entry, update);
    const effects: AcpSubagentStateEffect[] = [];
    const stateChanged =
      !this.replaying && update.state !== undefined
        ? this.applyStatePatch(entry, update.state, effects)
        : false;

    const upserts: AcpSubagentUpsertPatch[] = [];
    if (
      metadata.titlePatched ||
      metadata.descriptionPatched ||
      metadata.cwdChanged ||
      stateChanged
    ) {
      const upsertPatch: AcpSubagentUpsertPatch = {
        id: entry.nativeSessionId,
        parentSubagentId: this.parentSubagentIdFor(entry),
      };
      if (metadata.titlePatched) {
        upsertPatch.title = entry.title;
      }
      if (metadata.descriptionPatched) {
        upsertPatch.description = entry.description;
      }
      if (metadata.cwdChanged) {
        upsertPatch.cwd = entry.effectiveCwd;
      }
      if (stateChanged) {
        upsertPatch.status = entry.status;
        upsertPatch.subtitle = entry.subtitle;
      }
      upserts.push(upsertPatch);
    }
    if (metadata.cwdChanged) {
      upserts.push(...this.propagateCwdFrom(entry.nativeSessionId));
    }
    return { upserts, effects };
  }

  private applyMetadataPatch(
    entry: MutableSubagentEntry,
    update: AcpSubagentUpdateInput,
  ): { titlePatched: boolean; descriptionPatched: boolean; cwdChanged: boolean } {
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

  private applyStatePatch(
    entry: MutableSubagentEntry,
    stateUpdate: AcpSubagentStatePatch | null,
    effects: AcpSubagentStateEffect[],
  ): boolean {
    const previousStatus = entry.status;
    const previousSubtitle = entry.subtitle;
    const previousConfirmed = entry.hasConfirmedLiveState;

    if (stateUpdate === null) {
      entry.status = "completed";
      entry.subtitle = STATE_UNKNOWN_SUBTITLE;
      entry.isActive = false;
      entry.hasConfirmedLiveState = false;
      entry.lastErrorKey = null;
      return (
        previousStatus !== entry.status ||
        previousSubtitle !== entry.subtitle ||
        previousConfirmed !== entry.hasConfirmedLiveState
      );
    }

    switch (stateUpdate.state) {
      case "running":
      case "requires_action":
        entry.status = "running";
        entry.subtitle = null;
        entry.isActive = true;
        entry.hasConfirmedLiveState = true;
        entry.lastErrorKey = null;
        return (
          previousStatus !== entry.status ||
          previousSubtitle !== entry.subtitle ||
          previousConfirmed !== entry.hasConfirmedLiveState
        );

      case "unknown":
        // Stop presenting as confirmed running, without canceling pending permissions.
        entry.status = "completed";
        entry.subtitle = STATE_UNKNOWN_SUBTITLE;
        entry.isActive = false;
        entry.hasConfirmedLiveState = true;
        entry.lastErrorKey = null;
        return (
          previousStatus !== entry.status ||
          previousSubtitle !== entry.subtitle ||
          previousConfirmed !== entry.hasConfirmedLiveState
        );

      case "idle":
        return this.applyIdleStatePatch(entry, stateUpdate, effects);

      default:
        return false;
    }
  }

  private applyIdleStatePatch(
    entry: MutableSubagentEntry,
    stateUpdate: AcpSubagentStatePatch,
    effects: AcpSubagentStateEffect[],
  ): boolean {
    const previousStatus = entry.status;
    const previousSubtitle = entry.subtitle;
    const previousConfirmed = entry.hasConfirmedLiveState;
    const stopReason = typeof stateUpdate.stopReason === "string" ? stateUpdate.stopReason : null;

    entry.isActive = false;
    entry.hasConfirmedLiveState = true;

    if (stopReason === "cancelled") {
      entry.status = "canceled";
      entry.subtitle = null;
      entry.lastErrorKey = null;
      effects.push({ type: "cancel_own_permissions", sessionId: entry.nativeSessionId });
      effects.push({ type: "mark_open_tool_calls_canceled", sessionId: entry.nativeSessionId });
    } else if (stopReason === "error") {
      entry.status = "failed";
      entry.subtitle = null;
      const rawMessage = isObjectRecord(stateUpdate.error) ? stateUpdate.error.message : undefined;
      if (typeof rawMessage === "string" && rawMessage.length > 0) {
        this.emitFailureOnce(entry, "error", rawMessage, effects);
      } else {
        entry.lastErrorKey = null;
      }
    } else if (stopReason === "refusal") {
      entry.status = "failed";
      entry.subtitle = null;
      this.emitFailureOnce(entry, "refusal", "Subagent refused the request", effects);
    } else if (stopReason === "max_tokens") {
      entry.status = "failed";
      entry.subtitle = null;
      this.emitFailureOnce(
        entry,
        "max_tokens",
        "Subagent stopped after reaching max tokens",
        effects,
      );
    } else if (stopReason === "max_turn_requests") {
      entry.status = "failed";
      entry.subtitle = null;
      this.emitFailureOnce(
        entry,
        "max_turn_requests",
        "Subagent stopped after reaching max turn requests",
        effects,
      );
    } else {
      // Idle alone does not cancel unrelated pending permissions.
      entry.status = "completed";
      entry.subtitle = null;
      entry.lastErrorKey = null;
    }

    return (
      previousStatus !== entry.status ||
      previousSubtitle !== entry.subtitle ||
      previousConfirmed !== entry.hasConfirmedLiveState
    );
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
