import { randomUUID } from "node:crypto";
import path from "node:path";

export type AcpSubagentPhase = "live" | "replaying";

export type AcpSubagentStatus = "running" | "completed" | "failed" | "canceled";

export interface AcpSubagentCapabilities {
  cancel: boolean;
}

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

export interface AcpSubagentCapabilitiesPatch {
  cancel?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface AcpSubagentUpdateInput {
  sessionId: string;
  title?: string | null;
  description?: string | null;
  capabilities?: AcpSubagentCapabilitiesPatch | null;
  state?: AcpSubagentStatePatch | null;
  cwd?: string | null;
  additionalDirectories?: readonly string[] | null;
}

export interface AcpSubagentRecord {
  readonly nativeSessionId: string;
  readonly parentNativeSessionId: string;
  readonly title: string | null;
  readonly description: string | null;
  readonly cwd: string | null;
  readonly effectiveCwd: string | null;
  readonly additionalDirectories: readonly string[] | null;
  readonly effectiveAdditionalDirectories: readonly string[];
  readonly capabilities: AcpSubagentCapabilities;
  readonly status: AcpSubagentStatus;
  readonly subtitle: string | null;
  readonly hasConfirmedLiveState: boolean;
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

export type AcpSubagentUpdateResult =
  | { kind: "ignored"; reason: "unknown_parent" | "cycle_or_reparent" }
  | {
      kind: "opened";
      child: AcpSubagentRecord;
      phase: AcpSubagentPhase;
      upsertPatch: AcpSubagentUpsertPatch;
      effects: AcpSubagentStateEffect[];
    }
  | {
      kind: "updated";
      child: AcpSubagentRecord;
      phase: AcpSubagentPhase;
      metadataChanged: boolean;
      stateChanged: boolean;
      capabilitiesChanged: boolean;
      upsertPatch: AcpSubagentUpsertPatch | null;
      descendantPatches: AcpSubagentUpsertPatch[];
      effects: AcpSubagentStateEffect[];
    };

export interface AcpSubagentSettlement {
  child: AcpSubagentRecord;
  upsertPatch: AcpSubagentUpsertPatch;
}

interface MutableSubagentEntry {
  nativeSessionId: string;
  parentNativeSessionId: string;
  title: string | null;
  description: string | null;
  cwd: string | null;
  effectiveCwd: string | null;
  additionalDirectories: string[] | null;
  effectiveAdditionalDirectories: string[];
  capabilities: AcpSubagentCapabilities;
  status: AcpSubagentStatus;
  subtitle: string | null;
  hasConfirmedLiveState: boolean;
  isActive: boolean;
  toolCallId: string | null;
  lastErrorKey: string | null;
  replayedDuringLoad: boolean;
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
    additionalDirectories: entry.additionalDirectories ? [...entry.additionalDirectories] : null,
    effectiveAdditionalDirectories: [...entry.effectiveAdditionalDirectories],
    capabilities: { ...entry.capabilities },
    status: entry.status,
    subtitle: entry.subtitle,
    hasConfirmedLiveState: entry.hasConfirmedLiveState,
    isActive: entry.isActive,
    toolCallId: entry.toolCallId,
    displayLabel: formatDisplayLabel(entry),
  };
}

function mapCapabilitiesPatch(patch: AcpSubagentCapabilitiesPatch | null): AcpSubagentCapabilities {
  if (patch === null || typeof patch !== "object") {
    return { cancel: false };
  }
  const cancel = patch.cancel;
  return { cancel: cancel !== null && cancel !== undefined && typeof cancel === "object" };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface AcpSubagentRegistryOptions {
  onWarning?: (message: string) => void;
}

/**
 * Instance-owned tracker for ACP v1 child sessions, directory inheritance,
 * replay/live phase separation, capabilities, and work-state transitions.
 */
export class AcpSubagentRegistry {
  private readonly onWarning?: (message: string) => void;
  private rootSessionId: string | null = null;
  private rootCwd: string | null = null;
  private rootAdditionalDirectories: string[] = [];
  private phase: AcpSubagentPhase = "live";
  private readonly children = new Map<string, MutableSubagentEntry>();

  constructor(options: AcpSubagentRegistryOptions = {}) {
    this.onWarning = options.onWarning;
  }

  get currentPhase(): AcpSubagentPhase {
    return this.phase;
  }

  setRootSessionId(
    rootSessionId: string,
    rootCwd?: string | null,
    rootAdditionalDirectories?: readonly string[],
  ): void {
    if (this.rootSessionId !== null && this.rootSessionId !== rootSessionId) {
      this.children.clear();
      this.phase = "live";
    }
    this.rootSessionId = rootSessionId;
    if (rootCwd !== undefined) {
      this.rootCwd = rootCwd && path.isAbsolute(rootCwd) ? rootCwd : null;
    }
    if (rootAdditionalDirectories !== undefined) {
      this.rootAdditionalDirectories = rootAdditionalDirectories.filter((dir) =>
        path.isAbsolute(dir),
      );
    }
    this.recomputeAllDescendants();
  }

  updateRootDirectories(
    rootCwd?: string | null,
    rootAdditionalDirectories?: readonly string[],
  ): AcpSubagentUpsertPatch[] {
    if (rootCwd !== undefined) {
      if (rootCwd === null) {
        this.rootCwd = null;
      } else if (this.validateAbsolutePath(rootCwd, "root cwd")) {
        this.rootCwd = rootCwd;
      }
    }
    if (rootAdditionalDirectories !== undefined) {
      const validated = this.validateAdditionalDirectories(rootAdditionalDirectories, "root");
      if (validated !== undefined) {
        this.rootAdditionalDirectories = validated;
      }
    }
    return this.recomputeAllDescendants();
  }

  beginLoad(rootSessionId?: string, rootCwd?: string | null): void {
    if (rootSessionId !== undefined) {
      this.setRootSessionId(rootSessionId, rootCwd);
    }
    this.discardLiveStateAndCapabilities();
    for (const entry of this.children.values()) {
      entry.replayedDuringLoad = false;
    }
    this.phase = "replaying";
  }

  beginResume(rootSessionId?: string, rootCwd?: string | null): void {
    if (rootSessionId !== undefined) {
      this.setRootSessionId(rootSessionId, rootCwd);
    }
    this.discardLiveStateAndCapabilities();
    this.phase = "live";
  }

  discardLiveStateAndCapabilities(): void {
    for (const entry of this.children.values()) {
      entry.capabilities = { cancel: false };
      entry.isActive = false;
      entry.hasConfirmedLiveState = false;
      entry.status = "completed";
      entry.subtitle = STATE_UNKNOWN_SUBTITLE;
      entry.lastErrorKey = null;
    }
  }

  /**
   * Ends the `session/load` replay phase and returns children announced during
   * replay (or left unconfirmed) that have not received a live state snapshot.
   */
  endLoad(): AcpSubagentSettlement[] {
    this.phase = "live";
    const unconfirmed: AcpSubagentSettlement[] = [];
    for (const entry of this.children.values()) {
      if (entry.hasConfirmedLiveState) continue;
      if (
        !entry.replayedDuringLoad &&
        entry.status === "completed" &&
        entry.subtitle === STATE_UNKNOWN_SUBTITLE
      ) {
        continue;
      }
      entry.status = "completed";
      entry.subtitle = STATE_UNKNOWN_SUBTITLE;
      entry.isActive = false;
      entry.replayedDuringLoad = false;
      unconfirmed.push({
        child: snapshotEntry(entry),
        upsertPatch: {
          id: entry.nativeSessionId,
          parentSubagentId: this.parentSubagentIdFor(entry),
          status: "completed",
          subtitle: STATE_UNKNOWN_SUBTITLE,
        },
      });
    }
    return unconfirmed;
  }

  abortLoad(): void {
    this.discardLiveStateAndCapabilities();
    this.phase = "live";
  }

  onDisconnect(): AcpSubagentSettlement[] {
    const settlements: AcpSubagentSettlement[] = [];
    for (const entry of this.children.values()) {
      entry.capabilities = { cancel: false };
      if (!entry.isActive) continue;
      entry.isActive = false;
      entry.hasConfirmedLiveState = false;
      entry.status = "completed";
      entry.subtitle = DISCONNECTED_SUBTITLE;
      entry.lastErrorKey = null;
      settlements.push({
        child: snapshotEntry(entry),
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

  getChildren(): AcpSubagentRecord[] {
    return Array.from(this.children.values(), snapshotEntry);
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

  getEffectiveAdditionalDirectories(sessionId: string): string[] {
    if (this.isRoot(sessionId)) return [...this.rootAdditionalDirectories];
    const entry = this.children.get(sessionId);
    return entry ? [...entry.effectiveAdditionalDirectories] : [];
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
    // Unknown outer session cannot announce or patch children.
    if (!this.isKnownSession(outerSessionId)) {
      this.onWarning?.(`Ignoring subagent_update from unknown parent session '${outerSessionId}'`);
      return { kind: "ignored", reason: "unknown_parent" };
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
      return { kind: "ignored", reason: "cycle_or_reparent" };
    }

    return this.openNewChild(outerSessionId, update);
  }

  reset(): void {
    this.rootSessionId = null;
    this.rootCwd = null;
    this.rootAdditionalDirectories = [];
    this.phase = "live";
    this.children.clear();
  }

  private openNewChild(
    parentNativeSessionId: string,
    update: AcpSubagentUpdateInput,
  ): Extract<AcpSubagentUpdateResult, { kind: "opened" }> {
    const parentEffectiveCwd = this.getEffectiveCwd(parentNativeSessionId);
    const parentEffectiveDirs = this.getEffectiveAdditionalDirectories(parentNativeSessionId);

    const entry: MutableSubagentEntry = {
      nativeSessionId: update.sessionId,
      parentNativeSessionId,
      title: null,
      description: null,
      cwd: null,
      effectiveCwd: parentEffectiveCwd,
      additionalDirectories: null,
      effectiveAdditionalDirectories: parentEffectiveDirs,
      capabilities: { cancel: false },
      status: "completed",
      subtitle: STATE_UNKNOWN_SUBTITLE,
      hasConfirmedLiveState: false,
      isActive: false,
      toolCallId: null,
      lastErrorKey: null,
      replayedDuringLoad: this.phase === "replaying",
    };

    const metadata = this.applyMetadataPatch(entry, update);
    const effects: AcpSubagentStateEffect[] = [];

    if (this.phase === "live") {
      if ("capabilities" in update && update.capabilities !== undefined) {
        entry.capabilities = mapCapabilitiesPatch(update.capabilities);
      }
      if ("state" in update && update.state !== undefined) {
        this.applyStatePatch(entry, update.state, effects);
      }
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

    return {
      kind: "opened",
      child: snapshotEntry(entry),
      phase: this.phase,
      upsertPatch,
      effects,
    };
  }

  private patchExistingChild(
    entry: MutableSubagentEntry,
    update: AcpSubagentUpdateInput,
  ): Extract<AcpSubagentUpdateResult, { kind: "updated" }> {
    if (this.phase === "replaying") {
      entry.replayedDuringLoad = true;
    }

    const previousEffectiveCwd = entry.effectiveCwd;
    const previousEffectiveDirs = entry.effectiveAdditionalDirectories;
    const metadata = this.applyMetadataPatch(entry, update);
    const descendantPatches =
      previousEffectiveCwd !== entry.effectiveCwd ||
      !arraysEqual(previousEffectiveDirs, entry.effectiveAdditionalDirectories)
        ? this.propagateDirectoriesFrom(entry.nativeSessionId)
        : [];

    let capabilitiesChanged = false;
    let stateChanged = false;
    const effects: AcpSubagentStateEffect[] = [];

    if (this.phase === "live") {
      if ("capabilities" in update && update.capabilities !== undefined) {
        const nextCaps = mapCapabilitiesPatch(update.capabilities);
        if (nextCaps.cancel !== entry.capabilities.cancel) {
          entry.capabilities = nextCaps;
          capabilitiesChanged = true;
        }
      }
      if ("state" in update && update.state !== undefined) {
        stateChanged = this.applyStatePatch(entry, update.state, effects);
      }
    }

    const metadataChanged =
      metadata.titlePatched || metadata.descriptionPatched || metadata.cwdChanged;

    let upsertPatch: AcpSubagentUpsertPatch | null = null;
    if (metadataChanged || stateChanged) {
      upsertPatch = {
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
    }

    return {
      kind: "updated",
      child: snapshotEntry(entry),
      phase: this.phase,
      metadataChanged,
      stateChanged,
      capabilitiesChanged,
      upsertPatch,
      descendantPatches,
      effects,
    };
  }

  private applyMetadataPatch(
    entry: MutableSubagentEntry,
    update: AcpSubagentUpdateInput,
  ): { titlePatched: boolean; descriptionPatched: boolean; cwdChanged: boolean } {
    let titlePatched = false;
    if ("title" in update && update.title !== undefined) {
      if (entry.title !== update.title) {
        entry.title = update.title;
        titlePatched = true;
      }
    }

    let descriptionPatched = false;
    if ("description" in update && update.description !== undefined) {
      if (entry.description !== update.description) {
        entry.description = update.description;
        descriptionPatched = true;
      }
    }

    const previousEffectiveCwd = entry.effectiveCwd;
    if ("cwd" in update && update.cwd !== undefined) {
      if (update.cwd === null) {
        entry.cwd = null;
      } else if (this.validateAbsolutePath(update.cwd, `subagent '${entry.nativeSessionId}' cwd`)) {
        entry.cwd = update.cwd;
      }
    }
    entry.effectiveCwd = entry.cwd ?? this.getEffectiveCwd(entry.parentNativeSessionId);

    if ("additionalDirectories" in update && update.additionalDirectories !== undefined) {
      if (update.additionalDirectories === null) {
        entry.additionalDirectories = null;
      } else {
        const validated = this.validateAdditionalDirectories(
          update.additionalDirectories,
          `subagent '${entry.nativeSessionId}'`,
        );
        if (validated !== undefined) {
          entry.additionalDirectories = validated;
        }
      }
    }
    entry.effectiveAdditionalDirectories =
      entry.additionalDirectories !== null
        ? [...entry.additionalDirectories]
        : this.getEffectiveAdditionalDirectories(entry.parentNativeSessionId);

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
        // Preserve current confirmed/unconfirmed state on unrecognized states.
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
        const errorKey = `error:${rawMessage}`;
        if (entry.lastErrorKey !== errorKey) {
          entry.lastErrorKey = errorKey;
          effects.push({
            type: "emit_error",
            sessionId: entry.nativeSessionId,
            message: rawMessage,
          });
        }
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

  private validateAbsolutePath(value: string, label: string): boolean {
    if (path.isAbsolute(value)) return true;
    this.onWarning?.(`Ignoring relative path for ${label}: '${value}'`);
    return false;
  }

  private validateAdditionalDirectories(
    dirs: readonly string[],
    label: string,
  ): string[] | undefined {
    if (dirs.length === 0) return [];
    const valid: string[] = [];
    for (const dir of dirs) {
      if (this.validateAbsolutePath(dir, `${label} additionalDirectories`)) {
        valid.push(dir);
      }
    }
    return valid.length > 0 ? valid : undefined;
  }

  private recomputeAllDescendants(): AcpSubagentUpsertPatch[] {
    if (this.rootSessionId === null) return [];
    return this.propagateDirectoriesFrom(this.rootSessionId);
  }

  private propagateDirectoriesFrom(parentSessionId: string): AcpSubagentUpsertPatch[] {
    const parentEffectiveCwd = this.getEffectiveCwd(parentSessionId);
    const parentEffectiveDirs = this.getEffectiveAdditionalDirectories(parentSessionId);
    const patches: AcpSubagentUpsertPatch[] = [];

    for (const entry of this.children.values()) {
      if (entry.parentNativeSessionId !== parentSessionId) continue;

      const previousEffectiveCwd = entry.effectiveCwd;
      const previousEffectiveDirs = entry.effectiveAdditionalDirectories;

      if (entry.cwd === null) {
        entry.effectiveCwd = parentEffectiveCwd;
      }
      if (entry.additionalDirectories === null) {
        entry.effectiveAdditionalDirectories = [...parentEffectiveDirs];
      }

      const cwdChanged = previousEffectiveCwd !== entry.effectiveCwd;
      const dirsChanged = !arraysEqual(previousEffectiveDirs, entry.effectiveAdditionalDirectories);

      if (cwdChanged) {
        patches.push({
          id: entry.nativeSessionId,
          parentSubagentId: this.parentSubagentIdFor(entry),
          cwd: entry.effectiveCwd,
        });
      }

      if (cwdChanged || dirsChanged) {
        patches.push(...this.propagateDirectoriesFrom(entry.nativeSessionId));
      }
    }

    return patches;
  }

  private parentSubagentIdFor(entry: MutableSubagentEntry): string | null {
    return entry.parentNativeSessionId === this.rootSessionId ? null : entry.parentNativeSessionId;
  }
}

export type AcpSessionMessageDirection = "outgoing" | "incoming" | "unknown";

export interface AcpSessionMessageUpsertInput {
  sessionUpdate: "session_message";
  messageId?: string | null;
  senderSessionId?: string | null;
  recipientSessionId?: string | null;
  senderMessageId?: string | null;
  recipientMessageId?: string | null;
  content?: readonly unknown[] | null;
}

export interface AcpSessionMessageChunkInput {
  sessionUpdate: "session_message_chunk";
  messageId?: string | null;
  content: unknown;
}

export type AcpSessionMessageInput = AcpSessionMessageUpsertInput | AcpSessionMessageChunkInput;

export interface AcpAssembledMessage {
  targetSessionId: string;
  messageId: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  senderMessageId: string | null;
  recipientMessageId: string | null;
  content: unknown[];
  text: string;
  direction: AcpSessionMessageDirection;
  lockedDirection: AcpSessionMessageDirection;
}

interface BufferedSessionMessage {
  targetSessionId: string;
  messageId: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  senderMessageId: string | null;
  recipientMessageId: string | null;
  content: unknown[];
  hasPendingEmit: boolean;
}

interface EmittedSessionMessageRecord {
  direction: AcpSessionMessageDirection;
  lastText: string;
  senderSessionId: string | null;
  recipientSessionId: string | null;
  senderMessageId: string | null;
  recipientMessageId: string | null;
  content: unknown[];
}

export function inferSessionMessageDirection(
  targetSessionId: string,
  senderSessionId: string | null | undefined,
  recipientSessionId: string | null | undefined,
): AcpSessionMessageDirection {
  // Matches Zed acp_thread.rs:413-425.
  if (senderSessionId === targetSessionId) return "outgoing";
  if (recipientSessionId === targetSessionId) return "incoming";
  if (senderSessionId != null) return "incoming";
  if (recipientSessionId != null) return "outgoing";
  return "unknown";
}

export function contentBlockToText(block: unknown): string {
  if (!isObjectRecord(block)) return "";
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "resource_link":
      if (typeof block.title === "string") return block.title;
      if (typeof block.uri === "string") return block.uri;
      return "";
    case "resource": {
      const resource = isObjectRecord(block.resource) ? block.resource : null;
      if (!resource) return "";
      if (typeof resource.text === "string") return resource.text;
      const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "binary";
      return `[resource:${mimeType}]`;
    }
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    default:
      return "";
  }
}

export function renderSessionMessageContent(content: readonly unknown[]): string {
  return content.map(contentBlockToText).join("");
}

export interface AcpSessionMessageAssemblerOptions {
  createMessageId?: () => string;
}

/**
 * Single state machine assembling ACP v1 `session_message` upserts and
 * `session_message_chunk` streams per `(sessionId, messageId)`.
 *
 * Buffers chunks until flushed on a non-matching update, state/turn boundary,
 * or end of replay/turn. Retains participant-only headers across interleaved
 * message IDs until renderable content arrives. Never retypes an emitted row.
 */
export class AcpSessionMessageAssembler {
  private readonly createMessageId: () => string;
  private readonly pendingBySession = new Map<string, Map<string, BufferedSessionMessage>>();
  private readonly activeMessageIdBySession = new Map<string, string>();
  private readonly emittedBySession = new Map<string, Map<string, EmittedSessionMessageRecord>>();

  constructor(options: AcpSessionMessageAssemblerOptions = {}) {
    this.createMessageId = options.createMessageId ?? (() => randomUUID());
  }

  apply(targetSessionId: string, update: AcpSessionMessageInput): AcpAssembledMessage[] {
    const flushed: AcpAssembledMessage[] = [];
    const hasExplicitId = typeof update.messageId === "string" && update.messageId.length > 0;
    const messageId = hasExplicitId ? update.messageId! : this.createMessageId();

    const activeMessageId = this.activeMessageIdBySession.get(targetSessionId);
    if (activeMessageId !== undefined && (!hasExplicitId || activeMessageId !== messageId)) {
      this.flushSingleMessage(targetSessionId, activeMessageId, flushed);
    }

    const emittedRecord = hasExplicitId
      ? this.emittedBySession.get(targetSessionId)?.get(messageId)
      : undefined;

    if (emittedRecord) {
      this.applyToEmitted(targetSessionId, messageId, emittedRecord, update, flushed);
      return flushed;
    }

    const sessionPending = this.getOrCreatePendingMap(targetSessionId);
    let buffer = hasExplicitId ? sessionPending.get(messageId) : undefined;
    if (!buffer) {
      buffer = {
        targetSessionId,
        messageId,
        senderSessionId: null,
        recipientSessionId: null,
        senderMessageId: null,
        recipientMessageId: null,
        content: [],
        hasPendingEmit: false,
      };
      sessionPending.set(messageId, buffer);
    }

    if (update.sessionUpdate === "session_message") {
      this.patchParticipants(buffer, update);
      if ("content" in update && update.content !== undefined) {
        buffer.content = update.content === null ? [] : [...update.content];
      }
      buffer.hasPendingEmit = true;
    } else {
      buffer.content.push(update.content);
      buffer.hasPendingEmit = true;
    }

    this.activeMessageIdBySession.set(targetSessionId, messageId);
    return flushed;
  }

  hasRenderableActiveMessage(targetSessionId: string): boolean {
    const activeMessageId = this.activeMessageIdBySession.get(targetSessionId);
    if (activeMessageId === undefined) return false;
    const buffer = this.pendingBySession.get(targetSessionId)?.get(activeMessageId);
    if (!buffer || !buffer.hasPendingEmit) return false;
    return renderSessionMessageContent(buffer.content).length > 0;
  }

  flushSession(targetSessionId: string): AcpAssembledMessage[] {
    const sessionPending = this.pendingBySession.get(targetSessionId);
    if (!sessionPending) return [];
    const results: AcpAssembledMessage[] = [];
    for (const messageId of Array.from(sessionPending.keys())) {
      this.flushSingleMessage(targetSessionId, messageId, results);
    }
    return results;
  }

  flushAll(): AcpAssembledMessage[] {
    const sessionIds = Array.from(this.pendingBySession.keys());
    const results: AcpAssembledMessage[] = [];
    for (const sessionId of sessionIds) {
      results.push(...this.flushSession(sessionId));
    }
    return results;
  }

  clearSession(targetSessionId: string): void {
    this.pendingBySession.delete(targetSessionId);
    this.activeMessageIdBySession.delete(targetSessionId);
    this.emittedBySession.delete(targetSessionId);
  }

  reset(): void {
    this.pendingBySession.clear();
    this.activeMessageIdBySession.clear();
    this.emittedBySession.clear();
  }

  private flushSingleMessage(
    targetSessionId: string,
    messageId: string,
    out: AcpAssembledMessage[],
  ): void {
    const sessionPending = this.pendingBySession.get(targetSessionId);
    const buffer = sessionPending?.get(messageId);
    if (!sessionPending || !buffer) return;

    if (this.activeMessageIdBySession.get(targetSessionId) === messageId) {
      this.activeMessageIdBySession.delete(targetSessionId);
    }

    const text = renderSessionMessageContent(buffer.content);
    if (!buffer.hasPendingEmit || text.length === 0) {
      // Keep participant-only headers until content arrives so interleaved
      // messages never drop sender/recipient attribution.
      return;
    }

    sessionPending.delete(messageId);
    if (sessionPending.size === 0) {
      this.pendingBySession.delete(targetSessionId);
    }

    const direction = inferSessionMessageDirection(
      targetSessionId,
      buffer.senderSessionId,
      buffer.recipientSessionId,
    );

    const emittedMap = this.getOrCreateEmittedMap(targetSessionId);
    emittedMap.set(buffer.messageId, {
      direction,
      lastText: text,
      senderSessionId: buffer.senderSessionId,
      recipientSessionId: buffer.recipientSessionId,
      senderMessageId: buffer.senderMessageId,
      recipientMessageId: buffer.recipientMessageId,
      content: [...buffer.content],
    });

    out.push({
      targetSessionId,
      messageId: buffer.messageId,
      senderSessionId: buffer.senderSessionId,
      recipientSessionId: buffer.recipientSessionId,
      senderMessageId: buffer.senderMessageId,
      recipientMessageId: buffer.recipientMessageId,
      content: [...buffer.content],
      text,
      direction,
      lockedDirection: direction,
    });
  }

  private getOrCreatePendingMap(targetSessionId: string): Map<string, BufferedSessionMessage> {
    let map = this.pendingBySession.get(targetSessionId);
    if (!map) {
      map = new Map();
      this.pendingBySession.set(targetSessionId, map);
    }
    return map;
  }

  private applyToEmitted(
    targetSessionId: string,
    messageId: string,
    record: EmittedSessionMessageRecord,
    update: AcpSessionMessageInput,
    out: AcpAssembledMessage[],
  ): void {
    if (update.sessionUpdate === "session_message") {
      this.patchParticipants(record, update);
      if ("content" in update && update.content !== undefined) {
        record.content = update.content === null ? [] : [...update.content];
      }
    } else {
      record.content.push(update.content);
    }

    const text = renderSessionMessageContent(record.content);
    if (text === record.lastText) return;
    record.lastText = text;
    if (text.length === 0) return;

    out.push({
      targetSessionId,
      messageId,
      senderSessionId: record.senderSessionId,
      recipientSessionId: record.recipientSessionId,
      senderMessageId: record.senderMessageId,
      recipientMessageId: record.recipientMessageId,
      content: [...record.content],
      text,
      direction: record.direction,
      lockedDirection: record.direction,
    });
  }

  private patchParticipants(
    target: {
      senderSessionId: string | null;
      recipientSessionId: string | null;
      senderMessageId: string | null;
      recipientMessageId: string | null;
    },
    update: AcpSessionMessageUpsertInput,
  ): void {
    if ("senderSessionId" in update && update.senderSessionId !== undefined) {
      target.senderSessionId = update.senderSessionId;
    }
    if ("recipientSessionId" in update && update.recipientSessionId !== undefined) {
      target.recipientSessionId = update.recipientSessionId;
    }
    if ("senderMessageId" in update && update.senderMessageId !== undefined) {
      target.senderMessageId = update.senderMessageId;
    }
    if ("recipientMessageId" in update && update.recipientMessageId !== undefined) {
      target.recipientMessageId = update.recipientMessageId;
    }
  }

  private getOrCreateEmittedMap(targetSessionId: string): Map<string, EmittedSessionMessageRecord> {
    let map = this.emittedBySession.get(targetSessionId);
    if (!map) {
      map = new Map();
      this.emittedBySession.set(targetSessionId, map);
    }
    return map;
  }
}

export type AcpSessionMessageRenderIntent =
  | { kind: "omit" }
  | { kind: "assistant_message"; messageId: string; text: string }
  | { kind: "user_message"; messageId: string; text: string }
  | { kind: "notification"; level: "info"; message: string };

export function mapSessionMessageToRenderIntent(input: {
  message: AcpAssembledMessage;
  isRoot: boolean;
  isKnownChild: (sessionId: string) => boolean;
  getChildLabel: (sessionId: string) => string | undefined;
}): AcpSessionMessageRenderIntent {
  const { message, isRoot, isKnownChild, getChildLabel } = input;
  const direction = message.lockedDirection;

  if (!isRoot) {
    if (direction === "outgoing") {
      return { kind: "assistant_message", messageId: message.messageId, text: message.text };
    }
    if (direction === "incoming") {
      return { kind: "user_message", messageId: message.messageId, text: message.text };
    }
    return { kind: "notification", level: "info", message: message.text };
  }

  if (direction === "outgoing") {
    if (message.recipientSessionId !== null && isKnownChild(message.recipientSessionId)) {
      return { kind: "omit" };
    }
    return { kind: "assistant_message", messageId: message.messageId, text: message.text };
  }

  if (direction === "incoming") {
    const label =
      message.senderSessionId !== null
        ? (getChildLabel(message.senderSessionId) ?? message.senderSessionId)
        : null;
    return {
      kind: "notification",
      level: "info",
      message: label ? `From ${label}:\n${message.text}` : message.text,
    };
  }

  return { kind: "notification", level: "info", message: message.text };
}

/** Extracts unique `{ type: "session", sessionId }` IDs from ACP tool call content. */
export function extractSessionContentIds(content: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of content) {
    if (!isObjectRecord(item)) continue;
    if (item.type !== "session") continue;
    if (typeof item.sessionId !== "string" || item.sessionId.length === 0) continue;
    if (seen.has(item.sessionId)) continue;
    seen.add(item.sessionId);
    ids.push(item.sessionId);
  }
  return ids;
}

/** Returns true when tool call content carries rich non-session text, diff, or terminal output. */
export function hasRichNonSessionOutput(content: readonly unknown[] | null | undefined): boolean {
  if (!Array.isArray(content)) return false;
  for (const item of content) {
    if (!isObjectRecord(item)) continue;
    if (item.type === "session") continue;
    if (item.type === "diff" || item.type === "terminal") return true;
    if (item.type === "content" && contentBlockToText(item.content).length > 0) return true;
  }
  return false;
}

/**
 * Collapses a tool call to `detail.type = "sub_agent"` only when it references
 * a single session and has no rich non-session text, diff, or terminal output.
 */
export function shouldCollapseToSubAgentDetail(
  sessionIds: readonly string[],
  content: readonly unknown[] | null | undefined,
): boolean {
  return sessionIds.length === 1 && !hasRichNonSessionOutput(content);
}
