import type {
  AcpSessionObserver,
  AcpSessionObserverContext,
  AcpSessionObserverEvent,
  AcpToolCallSnapshot,
} from "@getpaseo/plugin/server/acp";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import {
  buildToolCallItem,
  type CreatedSubagentRecord,
  decodeTranscriptArgs,
  defaultTranscriptPath,
  extractSystemMessageBody,
  extractUserInputText,
  fileUriToLocalPath,
  formatSwarmSubtitle,
  genericToolStatus,
  IDLE_NOTICE_RE,
  isIdleFollowUpStep,
  isNonBlankString,
  isSafeSessionId,
  JsonlFileReader,
  messageTimestamp,
  omitToolCallPayload,
  parseCreatedSubagent,
  parseIsoTimestamp,
  parseManagedSubagentsList,
  parseRawStep,
  parseRawToolCalls,
  parseSwarmAdded,
  parseSwarmKilled,
  parseSwarmStatusSnapshot,
  parseSwarmSwitched,
  parseSwarmTitled,
  type RawTranscriptStep,
  type RawTranscriptToolCall,
  resolveAntigravityAppDataDir,
  resolveChildTranscriptPath,
  SENDER_RE,
  stepCompletedTimestamp,
  stripTimestampHeaders,
  SUBAGENT_CREATED_MARKER,
  SWARM_BOARD_MESSAGE_RE,
  SWARM_BOARD_WAKE_RE,
  SWARM_MODEL_SWITCH_RE,
  type SwarmAddedRecord,
  swarmDiskMemberState,
  SwarmDiskStateReader,
  type SwarmLifecycleState,
  type SwarmMemberDiskRecord,
  type SwarmStatusMember,
  trimmedString,
} from "./subagent-transcript.js";
import {
  buildSubAgentDetail,
  type JsonValue,
  mapTranscriptToolDetail,
  mapUpdateStepsTodo,
  parseInvokeSubagentInput,
  parseManageSubagentsInput,
  parseSendMessageInput,
  parseSwarmInput,
} from "./tool-calls.js";

export { resolveAntigravityAppDataDir } from "./subagent-transcript.js";

const POLL_INTERVAL_MS = 250;
const SWARM_IDLE_POLL_INTERVAL_MS = 1_000;
const POLL_READ_CONCURRENCY = 16;
const UNMATCHED_INVOKE_GRACE_MS = 10_000;
const MAX_CHILD_EMITTED_BYTES = 2 * 1024 * 1024;
const MAX_CHILD_ITEMS = 200;
const MAX_SUBAGENT_DEPTH = 8;

function canHaveSubagents(owner: TranscriptOwnerState): boolean {
  return owner.depth < MAX_SUBAGENT_DEPTH;
}

interface PendingTranscriptToolCall {
  callId: string;
  name: string;
  args: JsonValue;
  isInvokeSubagent: boolean;
  isSwarmAdd: boolean;
  todoItem: Extract<ProviderTimelineItem, { type: "todo" }> | null;
  emittedRunning: boolean;
}

interface AcpInvokeInvocation {
  toolCallId: string;
  rawName: string;
  isSwarm: boolean;
  isBatchSwarm: boolean;
  expectedCount: number;
  role?: string;
  typeName?: string;
  prompt?: string;
  model?: string;
  status: "running" | "completed" | "canceled" | "failed";
  error: JsonValue | null;
  matchedChildIds: string[];
  finishedAt: number | null;
}

interface TranscriptOwnerState {
  id: string;
  transcriptPath: string;
  reader: JsonlFileReader;
  pendingToolCalls: PendingTranscriptToolCall[];
  pendingToolCallHead: number;
  fallbackStepIndex: number;
  depth: number;
}

interface RunningTurnState {
  phase: "running";
  wakeTimestamp: number | null;
  sawPlannerResponse: boolean;
  lastPlannerHadToolCalls: boolean;
  parentReceivedMessage: boolean;
  lastPlannerStatus?: string;
  lastError?: string;
}

type ChildLifecycle =
  | { phase: "hidden" }
  | { phase: "idle" }
  | RunningTurnState
  | { phase: "closed" };

interface ChildState extends TranscriptOwnerState {
  parentId: string;
  toolCallId: string | null;
  role?: string;
  typeName?: string;
  prompt?: string;
  swarmName?: string;
  model?: string;
  swarmState?: SwarmLifecycleState;
  swarmTask?: string;
  lastPublishedSubtitle?: string;
  cwd: string;
  lifecycle: ChildLifecycle;
  turnNumber: number;
  lifecycleRevision: number;
  emittedItemIds: Set<string>;
  emittedBytes: number;
}

interface StepContext {
  owner: TranscriptOwnerState;
  childOwner: ChildState | null;
  step: RawTranscriptStep;
  stepIndex: number;
  stepStatus: string | undefined;
  timestamp: string | undefined;
  emit: boolean;
}

interface InvocationDescriptor {
  role?: string;
  typeName?: string;
  prompt?: string;
}

function toolSnapshotStatus(
  status: AcpToolCallSnapshot["status"],
): "running" | "completed" | "failed" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "running";
}

function isNumberedGroupMember(memberName: string, baseName: string): boolean {
  const prefix = `${baseName}-`;
  if (!memberName.startsWith(prefix)) return false;
  const suffix = memberName.slice(prefix.length);
  return /^\d+$/.test(suffix);
}

function roleMatchScore(
  candidateRole: string | undefined,
  argsRole: string | undefined,
  allowBatchPrefix: boolean,
): number | null {
  if (!argsRole || !candidateRole) return 0;
  if (candidateRole === argsRole) return 4;
  if (allowBatchPrefix && isNumberedGroupMember(argsRole, candidateRole)) return 3;
  return null;
}

function promptMatchScore(
  candidatePrompt: string | undefined,
  argsPrompt: string | undefined,
  allowBatchPrefix: boolean,
): number | null {
  if (!argsPrompt || !candidatePrompt) return 0;
  if (argsPrompt === candidatePrompt) return 8;
  const candidatePrefix = candidatePrompt.slice(0, 64);
  const argsPrefix = argsPrompt.slice(0, 64);
  const matched =
    argsPrompt.startsWith(candidatePrefix) ||
    candidatePrompt.startsWith(argsPrefix) ||
    (allowBatchPrefix && argsPrompt.includes(candidatePrefix));
  return matched ? 4 : null;
}

function invokeMatchScore(
  candidate: InvocationDescriptor,
  args: InvocationDescriptor,
  allowBatchPrefix = false,
): number {
  const roleScore = roleMatchScore(candidate.role, args.role, allowBatchPrefix);
  if (roleScore === null) return 0;
  if (args.typeName && candidate.typeName && candidate.typeName !== args.typeName) return 0;
  const promptScore = promptMatchScore(candidate.prompt, args.prompt, allowBatchPrefix);
  if (promptScore === null) return 0;
  const typeScore = args.typeName && candidate.typeName ? 2 : 0;
  return roleScore + promptScore + typeScore;
}

function swarmExpectedCount(parsed: ReturnType<typeof parseSwarmInput>): number {
  if (parsed?.tasks && parsed.tasks.length > 0) return parsed.tasks.length;
  if (parsed?.n && parsed.n > 1) return parsed.n;
  return 1;
}

function mergeInvocationMetadata(
  fields: {
    role?: string;
    typeName?: string;
    prompt?: string;
    model?: string;
  },
  existing: AcpInvokeInvocation | undefined,
): Pick<AcpInvokeInvocation, "role" | "typeName" | "prompt" | "model"> {
  return {
    role: fields.role ?? existing?.role,
    typeName: fields.typeName ?? existing?.typeName,
    prompt: fields.prompt ?? existing?.prompt,
    model: fields.model ?? existing?.model,
  };
}

function buildSpawnInvocation(
  toolCall: AcpToolCallSnapshot,
  rawName: string,
  isSwarm: boolean,
  fields: {
    role?: string;
    typeName?: string;
    prompt?: string;
    model?: string;
    isBatchSwarm: boolean;
    expectedCount: number;
  },
  existing: AcpInvokeInvocation | undefined,
  status: AcpInvokeInvocation["status"],
): AcpInvokeInvocation {
  const error = status === "failed" ? (toolCall.output ?? { message: "Tool failed" }) : null;
  const finishedAt = status === "running" ? null : (existing?.finishedAt ?? Date.now());
  return {
    toolCallId: toolCall.id,
    rawName,
    isSwarm,
    isBatchSwarm: fields.isBatchSwarm || (existing?.isBatchSwarm ?? false),
    expectedCount: Math.max(fields.expectedCount, existing?.expectedCount ?? 1),
    ...mergeInvocationMetadata(fields, existing),
    status,
    error,
    matchedChildIds: existing?.matchedChildIds ?? [],
    finishedAt,
  };
}

function defaultSwarmLifecycleState(phase: ChildLifecycle["phase"]): SwarmLifecycleState {
  if (phase === "running") return "working";
  if (phase === "closed") return "killed";
  return "waiting";
}

function plannerTerminalState(lastPlannerStatus?: string): "completed" | "canceled" | "failed" {
  if (lastPlannerStatus === "CANCELED") return "canceled";
  if (lastPlannerStatus === "ERROR") return "failed";
  return "completed";
}

function isOpenChild(child: ChildState): boolean {
  return child.lifecycle.phase === "idle" || child.lifecycle.phase === "running";
}

function hasPendingToolCalls(owner: TranscriptOwnerState): boolean {
  return owner.pendingToolCallHead < owner.pendingToolCalls.length;
}

function clearPendingToolCalls(owner: TranscriptOwnerState): void {
  owner.pendingToolCalls.length = 0;
  owner.pendingToolCallHead = 0;
}

function shiftPendingToolCall(owner: TranscriptOwnerState): PendingTranscriptToolCall | undefined {
  if (owner.pendingToolCallHead >= owner.pendingToolCalls.length) {
    return undefined;
  }
  const pending = owner.pendingToolCalls[owner.pendingToolCallHead++];
  if (owner.pendingToolCallHead >= owner.pendingToolCalls.length) {
    owner.pendingToolCalls.length = 0;
    owner.pendingToolCallHead = 0;
  } else if (
    owner.pendingToolCallHead >= 64 &&
    owner.pendingToolCallHead * 2 >= owner.pendingToolCalls.length
  ) {
    owner.pendingToolCalls.splice(0, owner.pendingToolCallHead);
    owner.pendingToolCallHead = 0;
  }
  return pending;
}

function isTurnSettled(child: ChildState): boolean {
  return (
    child.lifecycle.phase === "running" &&
    child.lifecycle.sawPlannerResponse &&
    !child.lifecycle.lastPlannerHadToolCalls &&
    !hasPendingToolCalls(child)
  );
}

class AntigravitySubagentObserver implements AcpSessionObserver {
  private readonly rootOwner: TranscriptOwnerState;
  private readonly swarmDisk: SwarmDiskStateReader;
  private readonly children = new Map<string, ChildState>();
  private readonly childrenByParent = new Map<string, ChildState[]>();
  private readonly acpInvocations = new Map<string, AcpInvokeInvocation>();
  private readonly baseline: Promise<void> | null;
  private readonly handledTerminalCalls = new Set<string>();
  private swarmTitle?: string;
  private swarmPlanTasks: Record<string, string> = {};
  private inReplay: boolean;
  private suppressTranscriptWakes = false;
  private closed = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollIntervalMs: number | null = null;
  private lane: Promise<void> = Promise.resolve();
  private pollQueued = false;
  private prefetchedLines: Map<string, string[]> | null = null;

  constructor(
    private readonly context: AcpSessionObserverContext,
    private readonly appDataDir: string,
  ) {
    this.inReplay = context.history === "replay";
    this.swarmDisk = new SwarmDiskStateReader(appDataDir, context.nativeSessionId);
    const rootTranscriptPath = defaultTranscriptPath(appDataDir, context.nativeSessionId);
    this.rootOwner = {
      id: context.sessionId,
      transcriptPath: rootTranscriptPath,
      reader: new JsonlFileReader(rootTranscriptPath),
      pendingToolCalls: [],
      pendingToolCallHead: 0,
      fallbackStepIndex: 0,
      depth: 0,
    };
    // Seeding failures must not block the parent session from opening; live polling continues.
    this.baseline =
      context.history === "skip"
        ? this.enqueue(() => this.seedBaseline()).catch(() => undefined)
        : null;
  }

  onToolCall(toolCall: AcpToolCallSnapshot): void {
    if (this.closed) return;
    if (toolCall.name === "invoke_subagent") {
      this.recordInvokeSubagent(toolCall, toolCall.name);
      return;
    }
    if (toolCall.name === "swarm") {
      this.handleSwarmToolCall(toolCall);
      return;
    }
    if (
      toolCall.name === "post_message" ||
      toolCall.name === "swarm_wait" ||
      toolCall.name === "read_board"
    ) {
      if (!this.inReplay) this.requestPollAfterActivity();
      return;
    }
    this.handleCompletedLifecycleCall(toolCall);
  }

  private handleSwarmToolCall(toolCall: AcpToolCallSnapshot): void {
    const parsed = parseSwarmInput(toolCall.input);
    if (parsed?.action === "add") {
      this.recordSwarmAdd(toolCall);
      return;
    }
    if (this.inReplay || toolCall.status !== "completed") return;
    if (this.handledTerminalCalls.has(toolCall.id)) return;
    if (this.handleSwarmAction(toolCall.input)) this.handledTerminalCalls.add(toolCall.id);
  }

  private handleCompletedLifecycleCall(toolCall: AcpToolCallSnapshot): void {
    if (this.inReplay || toolCall.status !== "completed") return;
    // ACP can repeat a completed snapshot when rawOutput or content arrives later; the lifecycle
    // effect must run once per call, not once per snapshot.
    if (this.handledTerminalCalls.has(toolCall.id)) return;
    // Mark handled only once the input parses: a first snapshot without rawInput must not suppress
    // a later one that carries the action.
    if (toolCall.name === "send_message") {
      if (this.handleSendMessage(toolCall.input)) this.handledTerminalCalls.add(toolCall.id);
    } else if (toolCall.name === "manage_subagents") {
      if (this.handleManageSubagents(toolCall.input)) this.handledTerminalCalls.add(toolCall.id);
    }
  }

  onTurnEnd(outcome: { turnId: string; state: "completed" | "failed" | "canceled" }): void {
    if (this.closed) return;
    for (const invocation of this.acpInvocations.values()) {
      if (invocation.status !== "running") continue;
      invocation.status = outcome.state;
      invocation.error = outcome.state === "failed" ? { message: "Turn failed" } : null;
      invocation.finishedAt ??= Date.now();
      this.emitMatchedInvocation(invocation);
    }
    this.requestPollAfterActivity();
  }

  async onReady(): Promise<void> {
    if (this.closed) return;
    if (this.inReplay) {
      this.inReplay = false;
      await this.enqueue(async () => {
        this.suppressTranscriptWakes = true;
        try {
          await this.pollAll(true);
        } finally {
          this.suppressTranscriptWakes = false;
        }
      });
      return;
    }
    if (this.baseline) {
      await this.baseline;
      await this.enqueue(async () => {
        await this.reconcileSwarmDiskState({ emit: true, onlyLive: true });
      });
      this.syncPollingTimer();
    }
  }

  async onClose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopPollingTimer();
    await this.lane;
    this.closeChildren(this.rootOwner.id, { allowClosed: true });
  }

  // --- ACP invocation correlation ---

  private recordInvokeSubagent(toolCall: AcpToolCallSnapshot, rawName: string): void {
    const parsed = parseInvokeSubagentInput(toolCall.input);
    this.recordSpawnInvocation(toolCall, rawName, false, {
      role: parsed?.role,
      typeName: parsed?.typeName,
      prompt: parsed?.prompt,
      model: parsed?.model,
      isBatchSwarm: false,
      expectedCount: 1,
    });
  }

  private recordSwarmAdd(toolCall: AcpToolCallSnapshot): void {
    const parsed = parseSwarmInput(toolCall.input);
    const expectedCount = swarmExpectedCount(parsed);
    this.recordSpawnInvocation(toolCall, toolCall.name ?? "swarm", true, {
      role: parsed?.name,
      typeName: "swarm",
      prompt: parsed?.brief,
      model: parsed?.model,
      isBatchSwarm: expectedCount > 1,
      expectedCount,
    });
  }

  private recordSpawnInvocation(
    toolCall: AcpToolCallSnapshot,
    rawName: string,
    isSwarm: boolean,
    fields: {
      role?: string;
      typeName?: string;
      prompt?: string;
      model?: string;
      isBatchSwarm: boolean;
      expectedCount: number;
    },
  ): void {
    const existing = this.acpInvocations.get(toolCall.id);
    const status = toolSnapshotStatus(toolCall.status);
    const invocation = buildSpawnInvocation(toolCall, rawName, isSwarm, fields, existing, status);
    this.acpInvocations.set(toolCall.id, invocation);
    this.reconcileAcpInvocation(invocation);
    this.requestPollAfterActivity();
  }

  /**
   * Links an invocation to a child the transcript already opened, which happens when polling is
   * active for another child and the transcript exposes the new child before its ACP call arrives.
   */
  private reconcileAcpInvocation(invocation: AcpInvokeInvocation): void {
    // A failed attempt never spawned a child, so it must not claim one created by a retry that
    // used the same role and prompt.
    if (invocation.status !== "failed" && invocation.status !== "canceled") {
      while (invocation.matchedChildIds.length < invocation.expectedCount) {
        const child = this.findUnlinkedChild(invocation);
        if (!child) break;
        invocation.matchedChildIds.push(child.id);
        child.toolCallId = invocation.toolCallId;
      }
    }
    this.emitMatchedInvocation(invocation);
  }

  private findUnlinkedChild(invocation: AcpInvokeInvocation): ChildState | null {
    let best: ChildState | null = null;
    let bestScore = 0;
    for (const child of this.children.values()) {
      // Hidden baseline children are historical, not discoveries from this session's live work.
      if (
        child.lifecycle.phase === "hidden" ||
        child.toolCallId !== null ||
        child.parentId !== this.rootOwner.id ||
        (child.swarmName !== undefined) !== invocation.isSwarm
      ) {
        continue;
      }
      const score = invokeMatchScore(
        invocation,
        {
          role: child.role,
          typeName: child.typeName,
          prompt: child.prompt,
        },
        invocation.isBatchSwarm,
      );
      if (score > bestScore) {
        best = child;
        bestScore = score;
      }
    }
    return best;
  }

  private claimAcpInvocation(
    childId: string,
    args: InvocationDescriptor,
    isSwarm: boolean,
  ): AcpInvokeInvocation | null {
    let best: AcpInvokeInvocation | null = null;
    let bestScore = 0;
    for (const candidate of this.acpInvocations.values()) {
      if (candidate.matchedChildIds.length >= candidate.expectedCount) continue;
      if (candidate.matchedChildIds.includes(childId)) continue;
      if (candidate.isSwarm !== isSwarm) continue;
      if (candidate.status === "failed" || candidate.status === "canceled") continue;
      const score = invokeMatchScore(candidate, args, candidate.isBatchSwarm);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    if (best) best.matchedChildIds.push(childId);
    return best;
  }

  private emitMatchedInvocation(invocation: AcpInvokeInvocation): void {
    // Batch swarm adds link multiple children through their session.opened toolCallId rather than
    // collapsing the parent tool call onto a single childSessionId.
    if (invocation.isBatchSwarm || invocation.matchedChildIds.length !== 1) return;
    const child = this.children.get(invocation.matchedChildIds[0]!);
    if (child) this.emitParentSubagentToolCall(invocation, child);
  }

  // --- ACP tool-call lifecycle triggers ---

  private handleSendMessage(input: JsonValue): boolean {
    const recipient = parseSendMessageInput(input)?.recipient;
    if (!recipient) return false;
    if (!isSafeSessionId(recipient)) return true;
    this.enqueueWake(recipient);
    return true;
  }

  private enqueueWake(childId: string): void {
    // Capture when the wake is scheduled: a poll queued ahead of it may already start and finish
    // the recipient's follow-up turn, and the wake must not start another empty turn afterwards.
    const scheduledRevision = this.children.get(childId)?.lifecycleRevision;
    void this.enqueue(() => this.wakeChild(childId, scheduledRevision));
  }

  private async wakeChild(childId: string, scheduledRevision: number | undefined): Promise<void> {
    // A hidden baseline child is opened by this wake-up. Start its turn before the parent drains
    // its idle notice, or that notice arrives with no running turn to settle.
    const target = this.children.get(childId);
    let wasHidden = false;
    if (target && target.lifecycle.phase === "hidden") {
      wasHidden = true;
      this.openChildAncestors(target);
      if (this.openChild(target)) this.startChildTurn(target);
    }
    const turnBefore = this.children.get(childId)?.turnNumber ?? 0;
    await this.pollAll(false);
    const child = this.children.get(childId);
    if (!child || child.lifecycle.phase === "closed") return;
    if (child.lifecycle.phase === "hidden") this.openChild(child);
    // The poll can consume the follow-up reply and finish its turn; starting another would leave
    // the child stuck running with no further transcript records to settle it.
    const unchanged =
      scheduledRevision === undefined
        ? child.turnNumber === turnBefore
        : child.lifecycleRevision === scheduledRevision;
    if (!wasHidden && child.lifecycle.phase === "idle" && unchanged) {
      this.startChildTurn(child);
    }
    await this.pollAll(false);
  }

  private handleManageSubagents(input: JsonValue): boolean {
    const parsed = parseManageSubagentsInput(input);
    if (!parsed) return false;
    if (parsed.action === "kill" && parsed.conversationIds) {
      const ids = parsed.conversationIds;
      this.enqueueAfterPoll(() => {
        for (const id of ids) this.closeChildTree(id);
      });
    } else if (parsed.action === "kill_all") {
      // The tool call's own position in the transcript decides what it kills. Snapshot the
      // children that exist now: a spawn that lands before the queued poll drains is a later
      // record and must survive.
      const targets = [...(this.childrenByParent.get(this.rootOwner.id) ?? [])].map(
        (child) => child.id,
      );
      this.enqueueAfterPoll(() => {
        for (const id of targets) this.closeChildTree(id);
      });
    } else if (parsed.action === "list") {
      this.schedulePoll();
    }
    return true;
  }

  private handleSwarmAction(input: JsonValue): boolean {
    const parsed = parseSwarmInput(input);
    if (!parsed?.action) return false;
    if (parsed.action === "kill" && parsed.name) {
      const name = parsed.name;
      this.enqueueAfterPoll(() => {
        for (const child of this.findSwarmWorkersByName(this.rootOwner, name)) {
          this.closeChildTree(child.id, { swarmKilled: true });
        }
      });
    } else if (parsed.action === "title" && parsed.title) {
      const title = parsed.title;
      this.enqueueAfterPoll(() => {
        this.updateSwarmTitle(title);
      });
    } else if (parsed.action === "model") {
      const targetName = parsed.name;
      const model = parsed.model;
      this.enqueueAfterPoll(() => {
        if (targetName && model) {
          for (const child of this.findSwarmWorkersByName(this.rootOwner, targetName)) {
            child.model = model;
            this.publishChildMetadataIfChanged(child);
          }
        }
      });
      this.requestPollAfterActivity();
    } else if (parsed.action === "status") {
      this.schedulePoll();
    }
    return true;
  }

  private findSwarmWorkersByName(owner: TranscriptOwnerState, name: string): ChildState[] {
    const scope =
      owner.id === this.rootOwner.id
        ? [...this.children.values()].filter(
            (child) => child.swarmName !== undefined && isOpenChild(child),
          )
        : (this.childrenByParent.get(owner.id) ?? []).filter(
            (child) => child.swarmName !== undefined && isOpenChild(child),
          );
    if (name === "all") return scope;
    const directExact = (this.childrenByParent.get(owner.id) ?? []).filter(
      (child) => child.swarmName === name && isOpenChild(child),
    );
    if (directExact.length > 0) return directExact;
    const anyExact = scope.filter((child) => child.swarmName === name);
    if (anyExact.length > 0) return anyExact;
    const directGroup = (this.childrenByParent.get(owner.id) ?? []).filter(
      (child) =>
        child.swarmName !== undefined &&
        isNumberedGroupMember(child.swarmName, name) &&
        isOpenChild(child),
    );
    if (directGroup.length > 0 || owner.id !== this.rootOwner.id) return directGroup;
    return scope.filter(
      (child) => child.swarmName !== undefined && isNumberedGroupMember(child.swarmName, name),
    );
  }

  // --- Polling and serialization lane ---

  private requestPollAfterActivity(): void {
    if (this.inReplay) return;
    this.schedulePoll();
    this.syncPollingTimer();
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.lane.then(() => (this.closed ? undefined : operation()));
    this.lane = next.catch(() => undefined);
    return next;
  }

  private enqueueAfterPoll(action: () => void): void {
    void this.enqueue(async () => {
      await this.pollAll(false);
      action();
      this.syncPollingTimer();
    });
  }

  private schedulePoll(): void {
    if (this.closed || this.inReplay || this.pollQueued) return;
    this.pollQueued = true;
    void this.enqueue(async () => {
      this.pollQueued = false;
      await this.pollAll(false);
    });
  }

  private syncPollingTimer(): void {
    if (this.closed || this.inReplay) {
      this.stopPollingTimer();
      return;
    }
    const now = Date.now();
    const hasRunningChild = [...this.children.values()].some(
      (child) => child.lifecycle.phase === "running",
    );
    const hasPendingInvoke = [...this.acpInvocations.values()].some(
      (inv) =>
        inv.matchedChildIds.length < inv.expectedCount &&
        (inv.finishedAt === null || now - inv.finishedAt < UNMATCHED_INVOKE_GRACE_MS),
    );
    const hasOpenSwarmWorker = [...this.children.values()].some(
      (child) => child.swarmName !== undefined && isOpenChild(child),
    );
    let desiredInterval: number | null = null;
    if (hasRunningChild || hasPendingInvoke) {
      desiredInterval = POLL_INTERVAL_MS;
    } else if (hasOpenSwarmWorker) {
      desiredInterval = SWARM_IDLE_POLL_INTERVAL_MS;
    }
    if (desiredInterval !== null) {
      if (this.pollIntervalMs !== desiredInterval) {
        this.stopPollingTimer();
        this.pollIntervalMs = desiredInterval;
        this.pollTimer = setInterval(() => {
          this.schedulePoll();
        }, desiredInterval);
        this.pollTimer.unref?.();
      }
    } else {
      this.stopPollingTimer();
    }
  }

  private stopPollingTimer(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollIntervalMs = null;
  }

  private async seedBaseline(): Promise<void> {
    // Walk every historical transcript so nested descendants stay addressable; nothing is emitted.
    const queue: TranscriptOwnerState[] = [this.rootOwner];
    const visited = new Set<string>([this.rootOwner.id]);
    for (let index = 0; index < queue.length; index += 1) {
      const owner = queue[index]!;
      const lines = await owner.reader.readNewLines();
      for (const line of lines) {
        const step = parseRawStep(line);
        if (!step) continue;
        await this.processStep(owner, step, { emit: false });
      }
      for (const child of this.childrenByParent.get(owner.id) ?? []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        queue.push(child);
      }
    }
    await Promise.all([...this.children.values()].map((child) => child.reader.seekToEnd()));
  }

  private async pollAll(finalizeReplay: boolean): Promise<void> {
    let progressed = true;
    while (progressed && !this.closed) {
      const diskProgressed = await this.reconcileSwarmDiskState({
        emit: true,
        onlyLive: false,
      });
      const linesProgressed = await this.pollOwnersOnce();
      progressed = diskProgressed || linesProgressed;
    }

    // Drain any children whose parent received a turn-completion signal after their last read.
    this.settleChildTurns();
    if (finalizeReplay && !this.closed) this.finishReplayTurns();
    this.syncPollingTimer();
  }

  /** Reads and processes new lines for the root and every open child. Returns whether any were read. */
  private async pollOwnersOnce(): Promise<boolean> {
    let progressed = false;
    const owners: TranscriptOwnerState[] = [
      this.rootOwner,
      ...[...this.children.values()].filter(isOpenChild),
    ];
    if (owners.length === 0) return false;

    const prefetched = new Map<string, string[]>();
    for (let start = 0; start < owners.length; start += POLL_READ_CONCURRENCY) {
      if (this.closed) return progressed;
      const end = Math.min(start + POLL_READ_CONCURRENCY, owners.length);
      const batch = owners.slice(start, end);
      const batchLines = await Promise.all(
        batch.map((owner) => (this.isOpenOwner(owner.id) ? owner.reader.readNewLines() : [])),
      );
      for (let i = 0; i < batch.length; i += 1) {
        prefetched.set(batch[i]!.id, batchLines[i]!);
      }
    }

    this.prefetchedLines = prefetched;
    try {
      for (const owner of owners) {
        if (this.closed) return progressed;
        // The snapshot is stale once an earlier owner's lines killed this one.
        if (!this.isOpenOwner(owner.id)) continue;
        const lines = prefetched.get(owner.id);
        prefetched.delete(owner.id);
        if (!lines || lines.length === 0) continue;
        progressed = true;
        await this.processLines(owner, lines);
      }
      return progressed;
    } finally {
      this.prefetchedLines = null;
    }
  }

  private async readOwnerLines(owner: TranscriptOwnerState): Promise<string[]> {
    const prefetched = this.prefetchedLines?.get(owner.id);
    if (prefetched !== undefined) {
      this.prefetchedLines!.delete(owner.id);
      if (prefetched.length > 0) return prefetched;
    }
    return owner.reader.readNewLines();
  }

  private async processLines(owner: TranscriptOwnerState, lines: string[]): Promise<void> {
    for (const line of lines) {
      // An owner can kill itself mid-batch; its later records describe a session that is gone.
      if (this.closed || !this.isOpenOwner(owner.id)) return;
      const step = parseRawStep(line);
      if (step) await this.processStep(owner, step, { emit: true });
    }
  }

  private isOpenOwner(ownerId: string): boolean {
    if (ownerId === this.rootOwner.id) return true;
    const child = this.children.get(ownerId);
    return child !== undefined && isOpenChild(child);
  }

  private settleChildTurns(): void {
    for (const child of this.children.values()) {
      if (this.closed) return;
      if (
        child.lifecycle.phase === "running" &&
        child.lifecycle.parentReceivedMessage &&
        isTurnSettled(child)
      ) {
        this.finishChildTurn(child, "completed");
      }
    }
  }

  private finishReplayTurns(): void {
    for (const child of this.children.values()) {
      if (!isOpenChild(child)) continue;
      if (hasPendingToolCalls(child)) {
        // A transcript can end between a planner tool call and its GENERIC result (for example
        // an interrupted CLI run). Replay does not poll again once the child stops running, so
        // settle admitted rows before closing the turn.
        this.cancelPendingToolCalls(child);
        clearPendingToolCalls(child);
      }
      if (child.lifecycle.phase === "running") {
        this.finishChildTurn(
          child,
          plannerTerminalState(child.lifecycle.lastPlannerStatus),
          child.lifecycle.lastError,
        );
      }
    }
  }

  // --- Transcript step dispatch ---

  private nextStepIndex(owner: TranscriptOwnerState, step: RawTranscriptStep): number {
    if (typeof step.step_index === "number" && Number.isFinite(step.step_index)) {
      owner.fallbackStepIndex = Math.max(owner.fallbackStepIndex, step.step_index + 1);
      return step.step_index;
    }
    const next = owner.fallbackStepIndex;
    owner.fallbackStepIndex += 1;
    return next;
  }

  private async processStep(
    owner: TranscriptOwnerState,
    step: RawTranscriptStep,
    options: { emit: boolean },
  ): Promise<void> {
    const ctx: StepContext = {
      owner,
      childOwner: owner.id === this.rootOwner.id ? null : (this.children.get(owner.id) ?? null),
      step,
      stepIndex: this.nextStepIndex(owner, step),
      stepStatus: typeof step.status === "string" ? step.status : undefined,
      timestamp: typeof step.created_at === "string" ? step.created_at : undefined,
      emit: options.emit,
    };
    switch (step.type) {
      case "USER_INPUT":
        this.processUserInput(ctx);
        return;
      case "SYSTEM_MESSAGE":
        await this.processSystemMessage(ctx);
        return;
      case "ERROR_MESSAGE":
        this.processErrorMessage(ctx);
        return;
      case "PLANNER_RESPONSE":
        this.processPlannerResponse(ctx);
        return;
      case "GENERIC":
        await this.processGenericStep(ctx);
        return;
    }
  }

  private processUserInput({ childOwner, step, stepIndex, timestamp, emit }: StepContext): void {
    if (!childOwner || !emit || typeof step.content !== "string") return;
    const text = extractUserInputText(step.content);
    if (!text) return;
    this.emitChildItem(
      childOwner,
      { type: "user_message", id: `${childOwner.id}:user:${stepIndex}`, text },
      timestamp,
    );
  }

  private async processSystemMessage(ctx: StepContext): Promise<void> {
    const content = ctx.step.content;
    if (typeof content !== "string") return;
    const sender = SENDER_RE.exec(content)?.[1];
    // Only a system-authored notice settles a turn; message bodies can quote this phrase.
    const idleMatch =
      sender === "system" ? IDLE_NOTICE_RE.exec(extractSystemMessageBody(content)) : null;
    if (idleMatch) {
      await this.settleIdleChild(
        idleMatch[1]!,
        ctx.emit,
        messageTimestamp(content) ?? parseIsoTimestamp(ctx.step.created_at),
      );
      return;
    }
    if (ctx.childOwner?.swarmName !== undefined && ctx.emit) {
      const body = extractSystemMessageBody(content);
      const isSwarmWake =
        (sender === "system" && SWARM_BOARD_MESSAGE_RE.test(body)) ||
        SWARM_BOARD_WAKE_RE.test(content) ||
        SWARM_MODEL_SWITCH_RE.test(content);
      if (isSwarmWake) {
        if (ctx.childOwner.lifecycle.phase === "idle") {
          const wakeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(ctx.step.created_at);
          this.startChildTurn(ctx.childOwner, wakeTimestamp);
        }
        return;
      }
    }
    if (!sender || sender === "system") return;
    if (await this.handleSentChildMessage(ctx, sender, content)) return;
    this.handleParentMessage(ctx, sender, content);
  }

  private async settleIdleChild(
    childId: string,
    emit: boolean,
    idleTimestamp: number | null,
  ): Promise<void> {
    const target = this.children.get(childId);
    if (!target || !emit || !isOpenChild(target)) return;
    const crossed = await this.drainChildLines(target, idleTimestamp);
    if (crossed || target.lifecycle.phase !== "running") return;
    if (
      idleTimestamp !== null &&
      target.lifecycle.wakeTimestamp !== null &&
      idleTimestamp < target.lifecycle.wakeTimestamp
    ) {
      return;
    }
    if (hasPendingToolCalls(target)) return;
    this.finishChildTurn(
      target,
      plannerTerminalState(target.lifecycle.lastPlannerStatus),
      target.lifecycle.lastError,
    );
  }

  /** Returns true when the sender is a child of `owner`, whether or not its turn finished. */
  private async handleSentChildMessage(
    ctx: StepContext,
    senderId: string,
    content: string,
  ): Promise<boolean> {
    const { owner, step, emit } = ctx;
    const sentChild = this.children.get(senderId);
    if (!sentChild || sentChild.parentId !== owner.id || !isOpenChild(sentChild) || !emit) {
      return false;
    }
    if (sentChild.lifecycle.phase === "running") {
      sentChild.lifecycle.parentReceivedMessage = true;
    }
    await this.drainChildTranscript(sentChild);
    if (isTurnSettled(sentChild)) this.finishChildTurn(sentChild, "completed");
    // The message woke this owner, so its next planner steps belong to a new turn.
    const waking = this.children.get(owner.id);
    if (waking && waking.lifecycle.phase === "idle") {
      const wakeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(step.created_at);
      this.startChildTurn(waking, wakeTimestamp);
    }
    return true;
  }

  private isAncestorSender(child: ChildState, senderId: string): boolean {
    let parentId = child.parentId;
    for (;;) {
      if (parentId === this.rootOwner.id) return senderId === this.context.nativeSessionId;
      const parent = this.children.get(parentId);
      if (!parent) return false;
      if (parent.id === senderId) return true;
      parentId = parent.parentId;
    }
  }

  private handleParentMessage(ctx: StepContext, sender: string, content: string): void {
    const { childOwner, step, stepIndex, timestamp, emit } = ctx;
    if (!childOwner || !emit || !this.isAncestorSender(childOwner, sender)) return;
    const wakeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(step.created_at);
    if (childOwner.lifecycle.phase === "idle") {
      this.startChildTurn(childOwner, wakeTimestamp);
    } else if (childOwner.lifecycle.phase === "running" && wakeTimestamp !== null) {
      childOwner.lifecycle.wakeTimestamp = wakeTimestamp;
    }
    const body = extractSystemMessageBody(content);
    if (!body) return;
    this.emitChildItem(
      childOwner,
      { type: "user_message", id: `${childOwner.id}:user:${stepIndex}`, text: body },
      timestamp,
    );
  }

  private processErrorMessage({ childOwner, stepIndex, step, timestamp, emit }: StepContext): void {
    if (!childOwner || !emit) return;
    const message = trimmedString(step.error) ?? trimmedString(step.content) ?? "Subagent error";
    if (childOwner.lifecycle.phase === "running") {
      childOwner.lifecycle.lastError = message;
    }
    this.emitChildItem(
      childOwner,
      { type: "error", id: `${childOwner.id}:err:${stepIndex}`, message },
      timestamp,
    );
  }

  private processPlannerResponse(ctx: StepContext): void {
    const { childOwner, step, stepIndex, timestamp, emit } = ctx;
    this.flushTrailingToolCalls(ctx);
    const toolCalls = parseRawToolCalls(step);
    this.recordPlannerState(ctx, toolCalls.length > 0);
    for (const [idx, rawCall] of toolCalls.entries()) {
      this.registerPlannerToolCall(ctx, rawCall, idx);
    }
    if (childOwner && emit && isNonBlankString(step.content)) {
      this.emitChildItem(
        childOwner,
        {
          type: "assistant_message",
          id: `${childOwner.id}:msg:${stepIndex}`,
          text: step.content,
        },
        timestamp,
      );
    }
    this.finishFailedPlannerTurn(ctx, toolCalls.length);
  }

  /** Flushes trailing running calls from an earlier planner step that produced no GENERIC line. */
  private flushTrailingToolCalls({ owner, childOwner, timestamp, emit }: StepContext): void {
    if (childOwner && emit) {
      for (let i = owner.pendingToolCallHead; i < owner.pendingToolCalls.length; i += 1) {
        const pending = owner.pendingToolCalls[i]!;
        if (!pending.emittedRunning) continue;
        this.emitChildItem(
          childOwner,
          buildToolCallItem({
            id: pending.callId,
            name: pending.name,
            status: "completed",
            detail: mapTranscriptToolDetail(pending.name, pending.args),
          }),
          timestamp,
        );
      }
    }
    clearPendingToolCalls(owner);
  }

  private recordPlannerState(ctx: StepContext, hadToolCalls: boolean): void {
    const { childOwner, step, stepStatus, stepIndex, timestamp, emit } = ctx;
    if (!childOwner) return;
    if (childOwner.lifecycle.phase === "running") {
      childOwner.lifecycle.sawPlannerResponse = true;
      childOwner.lifecycle.lastPlannerHadToolCalls = hadToolCalls;
      childOwner.lifecycle.lastPlannerStatus = stepStatus;
      if (isNonBlankString(step.error)) childOwner.lifecycle.lastError = step.error.trim();
    }
    if (emit && isNonBlankString(step.thinking)) {
      this.emitChildItem(
        childOwner,
        {
          type: "reasoning",
          id: `${childOwner.id}:reason:${stepIndex}`,
          text: step.thinking.trim(),
        },
        timestamp,
      );
    }
  }

  private registerPlannerToolCall(
    ctx: StepContext,
    rawCall: RawTranscriptToolCall,
    idx: number,
  ): void {
    const { owner, childOwner, stepIndex, timestamp, emit } = ctx;
    const name = typeof rawCall.name === "string" ? rawCall.name : "tool";
    const args = decodeTranscriptArgs(rawCall.args);
    const callId = `${owner.id}:call:${stepIndex}:${idx}`;
    const todoItem = name === "update_steps" ? mapUpdateStepsTodo(args) : null;
    let emittedRunning = false;
    if (childOwner && emit && !(name === "update_steps" && todoItem)) {
      emittedRunning = this.emitChildItem(
        childOwner,
        buildToolCallItem({
          id: callId,
          name,
          status: "running",
          detail: mapTranscriptToolDetail(name, args),
        }),
        timestamp,
      );
    }
    owner.pendingToolCalls.push({
      callId,
      name,
      args,
      isInvokeSubagent: name === "invoke_subagent",
      isSwarmAdd: name === "swarm" && parseSwarmInput(args)?.action === "add",
      todoItem,
      emittedRunning,
    });
  }

  private finishFailedPlannerTurn(ctx: StepContext, toolCallCount: number): void {
    const { childOwner, stepStatus, emit } = ctx;
    if (!childOwner || !emit || childOwner.lifecycle.phase !== "running" || toolCallCount > 0) {
      return;
    }
    if (stepStatus === "CANCELED") {
      this.finishChildTurn(childOwner, "canceled", childOwner.lifecycle.lastError);
    } else if (stepStatus === "ERROR") {
      this.finishChildTurn(childOwner, "failed", childOwner.lifecycle.lastError);
    }
  }

  private tryHandleSpawnGenericStep(
    owner: TranscriptOwnerState,
    childOwner: ChildState | null,
    pending: PendingTranscriptToolCall | undefined,
    status: "completed" | "canceled" | "failed",
    rawContent: string,
    emit: boolean,
    timestamp?: string,
  ): boolean {
    if (pending?.isInvokeSubagent && rawContent.includes(SUBAGENT_CREATED_MARKER)) {
      const created = parseCreatedSubagent(rawContent);
      if (!created) return false;
      const expanded = this.handleDiscoveredChild(owner, pending, created, { emit, timestamp });
      if (!expanded && childOwner && emit) {
        this.emitUnexpandedChildNote(
          childOwner,
          pending,
          `Subagent ${created.conversationId} was not expanded`,
          timestamp,
        );
      }
      return true;
    }
    if (pending?.isSwarmAdd && status === "completed") {
      const addedList = parseSwarmAdded(rawContent);
      if (addedList.length === 0) return false;
      const expanded = this.handleDiscoveredSwarmWorkers(owner, pending, addedList, {
        emit,
        timestamp,
      });
      if (!expanded && childOwner && emit) {
        const names = addedList.map((entry) => entry.name ?? entry.conversationId).join(", ");
        this.emitUnexpandedChildNote(
          childOwner,
          pending,
          `Swarm worker ${names} was not expanded`,
          timestamp,
        );
      }
      return true;
    }
    return false;
  }

  private emitUnexpandedChildNote(
    childOwner: ChildState,
    pending: PendingTranscriptToolCall,
    text: string,
    timestamp?: string,
  ): void {
    this.emitChildItem(
      childOwner,
      buildToolCallItem({
        id: pending.callId,
        name: pending.name,
        status: "completed",
        detail: { type: "plain_text", label: pending.name, text },
      }),
      timestamp,
    );
  }

  private async processGenericStep(ctx: StepContext): Promise<void> {
    const { owner, childOwner, step, stepStatus, timestamp, emit } = ctx;
    const pending = shiftPendingToolCall(owner);
    const rawContent = typeof step.content === "string" ? stripTimestampHeaders(step.content) : "";
    const outputText = rawContent.trim().length > 0 ? rawContent : undefined;
    const status = genericToolStatus(stepStatus);

    if (
      this.tryHandleSpawnGenericStep(
        owner,
        childOwner,
        pending,
        status,
        rawContent,
        emit,
        timestamp,
      )
    ) {
      return;
    }
    if (pending?.name === "manage_subagents" && status === "completed") {
      const listTimestamp = stepCompletedTimestamp(step.content, step.created_at);
      await this.applyManageSubagentsResult(owner, pending.args, rawContent, emit, listTimestamp);
    } else if (pending?.name === "swarm" && status === "completed") {
      const listTimestamp = stepCompletedTimestamp(step.content, step.created_at);
      await this.applySwarmResult(owner, pending.args, rawContent, emit, listTimestamp);
    }
    this.scheduleTranscriptSendWake(childOwner, emit, pending, status);
    if (childOwner && emit && pending) {
      this.emitGenericToolResult(childOwner, pending, ctx, outputText);
    }
    this.settleChildAfterSwarmWait(owner, childOwner, pending, status, emit);
  }

  private settleChildAfterSwarmWait(
    owner: TranscriptOwnerState,
    childOwner: ChildState | null,
    pending: PendingTranscriptToolCall | undefined,
    status: "completed" | "canceled" | "failed",
    emit: boolean,
  ): void {
    if (
      pending?.name !== "swarm_wait" ||
      status !== "completed" ||
      !childOwner ||
      !emit ||
      childOwner.lifecycle.phase !== "running" ||
      hasPendingToolCalls(owner)
    ) {
      return;
    }
    this.finishChildTurn(
      childOwner,
      plannerTerminalState(childOwner.lifecycle.lastPlannerStatus),
      childOwner.lifecycle.lastError,
    );
  }

  private async applySwarmResult(
    owner: TranscriptOwnerState,
    args: JsonValue,
    rawContent: string,
    emit: boolean,
    listTimestamp: number | null,
  ): Promise<void> {
    const parsed = parseSwarmInput(args);
    if (!parsed?.action) return;
    if (parsed.action === "kill") {
      await this.applySwarmKillResult(owner, parsed, rawContent, emit);
    } else if (parsed.action === "title") {
      const title = parseSwarmTitled(rawContent) ?? parsed.title;
      if (title) this.updateSwarmTitle(title);
    } else if (parsed.action === "model") {
      this.applySwarmModelResult(owner, parsed, rawContent, emit);
    } else if (parsed.action === "status") {
      await this.applySwarmStatusResult(owner, rawContent, emit, listTimestamp);
    }
  }

  private async applySwarmKillResult(
    owner: TranscriptOwnerState,
    parsed: NonNullable<ReturnType<typeof parseSwarmInput>>,
    rawContent: string,
    emit: boolean,
  ): Promise<void> {
    const names = parseSwarmKilled(rawContent) ?? (parsed.name ? [parsed.name] : []);
    for (const name of names) {
      for (const target of this.findSwarmWorkersByName(owner, name)) {
        if (emit) await this.drainChildTree(target);
        this.closeChildTree(target.id, { swarmKilled: true });
      }
    }
  }

  private applySwarmModelResult(
    owner: TranscriptOwnerState,
    parsed: NonNullable<ReturnType<typeof parseSwarmInput>>,
    rawContent: string,
    emit: boolean,
  ): void {
    const switched = parseSwarmSwitched(rawContent);
    const model = switched?.model ?? parsed.model;
    let names: string[] = [];
    if (switched && switched.names.length > 0) {
      names = switched.names;
    } else if (parsed.name) {
      names = [parsed.name];
    }
    if (!model || names.length === 0) return;
    for (const name of names) {
      for (const target of this.findSwarmWorkersByName(owner, name)) {
        target.model = model;
        if (emit) this.publishChildMetadataIfChanged(target);
      }
    }
  }

  private async applySwarmStatusResult(
    owner: TranscriptOwnerState,
    rawContent: string,
    emit: boolean,
    listTimestamp: number | null,
  ): Promise<void> {
    const snapshot = parseSwarmStatusSnapshot(rawContent);
    if (!snapshot) return;
    if (snapshot.title) this.updateSwarmTitle(snapshot.title);
    for (const member of snapshot.members) {
      if (member.role === "coordinator") continue;
      await this.applySwarmStatusMember(owner, member, emit, listTimestamp);
    }
  }

  private async applySwarmStatusMember(
    owner: TranscriptOwnerState,
    member: SwarmStatusMember,
    emit: boolean,
    listTimestamp: number | null,
  ): Promise<void> {
    const targets = this.findSwarmWorkersByName(owner, member.name);
    const memberModel = trimmedString(member.model_display_name ?? member.model);
    for (const target of targets) {
      if (memberModel) target.model = memberModel;
    }
    if (member.killed || member.state === "killed") {
      for (const target of targets) {
        if (emit) await this.drainChildTree(target);
        this.closeChildTree(target.id, { swarmKilled: true });
      }
      return;
    }
    if (!emit) return;
    if (member.state === "stopped" || member.state === "waiting") {
      for (const target of targets) {
        target.swarmState = member.state;
        await this.settleIdleChild(target.id, true, listTimestamp);
        this.publishChildMetadataIfChanged(target);
      }
      return;
    }
    if (member.state === "working") {
      for (const target of targets) {
        target.swarmState = "working";
        if (target.lifecycle.phase === "idle") {
          this.startChildTurn(target, listTimestamp);
        } else {
          this.publishChildMetadataIfChanged(target);
        }
      }
      return;
    }
    for (const target of targets) {
      this.publishChildMetadataIfChanged(target);
    }
  }

  private async applyManageSubagentsResult(
    owner: TranscriptOwnerState,
    args: JsonValue,
    rawContent: string,
    emit: boolean,
    listTimestamp: number | null,
  ): Promise<void> {
    const managed = parseManageSubagentsInput(args);
    if (managed?.action === "kill" && managed.conversationIds) {
      for (const targetId of managed.conversationIds) {
        if (emit) {
          const target = this.children.get(targetId);
          if (target) await this.drainChildTree(target);
        }
        this.closeChildTree(targetId);
      }
    } else if (managed?.action === "kill_all") {
      if (emit) {
        for (const target of this.childrenByParent.get(owner.id) ?? []) {
          await this.drainChildTree(target);
        }
      }
      this.closeChildren(owner.id);
    } else if (managed?.action === "list" && emit) {
      const list = parseManagedSubagentsList(rawContent);
      if (!list) return;
      for (const entry of list) {
        if (entry.state === "idle") {
          await this.settleIdleChild(entry.conversationId, true, listTimestamp);
        }
      }
    }
  }

  private scheduleTranscriptSendWake(
    childOwner: ChildState | null,
    emit: boolean,
    pending: PendingTranscriptToolCall | undefined,
    status: "completed" | "canceled" | "failed",
  ): void {
    if (
      !childOwner ||
      !emit ||
      this.suppressTranscriptWakes ||
      pending?.name !== "send_message" ||
      status !== "completed"
    ) {
      return;
    }
    const recipient = parseSendMessageInput(pending.args)?.recipient;
    if (recipient && isSafeSessionId(recipient)) this.enqueueWake(recipient);
  }

  private emitGenericToolResult(
    childOwner: ChildState,
    pending: PendingTranscriptToolCall,
    { step, stepStatus, timestamp }: StepContext,
    outputText: string | undefined,
  ): void {
    const status = genericToolStatus(stepStatus);
    if (pending.name === "update_steps" && pending.todoItem && status === "completed") {
      this.emitChildItem(childOwner, pending.todoItem, timestamp);
      return;
    }
    this.emitChildItem(
      childOwner,
      buildToolCallItem({
        id: pending.callId,
        name: pending.name,
        status,
        detail: mapTranscriptToolDetail(pending.name, pending.args, outputText),
        error:
          status === "failed" ? (trimmedString(step.error) ?? outputText ?? "Tool failed") : null,
      }),
      timestamp,
    );
  }

  // --- Child transcript draining ---

  private async drainChildTranscript(child: ChildState): Promise<void> {
    await this.drainChildLines(child, null);
  }

  private async drainChildLines(child: ChildState, idleTimestamp: number | null): Promise<boolean> {
    if (!isOpenChild(child) || this.closed) return false;
    let crossed = false;
    let lines = await this.readOwnerLines(child);
    while (lines.length > 0 && !this.closed && isOpenChild(child)) {
      for (const line of lines) {
        if (this.closed || !isOpenChild(child)) break;
        const step = parseRawStep(line);
        if (!step) continue;
        if (isIdleFollowUpStep(step, idleTimestamp, crossed)) {
          // The idle signal describes the turn before this later follow-up, so close that turn
          // first and let the follow-up start its own turn instead of completing with the signal.
          if (child.lifecycle.phase === "running") {
            this.finishChildTurn(
              child,
              plannerTerminalState(child.lifecycle.lastPlannerStatus),
              child.lifecycle.lastError,
            );
          }
          crossed = true;
        }
        await this.processStep(child, step, { emit: true });
      }
      lines = await child.reader.readNewLines();
    }
    return crossed;
  }

  private async drainChildTree(child: ChildState): Promise<void> {
    await this.drainChildTranscript(child);
    for (const descendant of this.childrenByParent.get(child.id) ?? []) {
      await this.drainChildTree(descendant);
    }
  }

  // --- Child discovery & explicit lifecycle transitions ---

  private handleDiscoveredChild(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    created: CreatedSubagentRecord,
    options: { emit: boolean; timestamp?: string },
  ): boolean {
    const invokeInput = parseInvokeSubagentInput(pending.args);
    return this.registerDiscoveredChild(
      owner,
      pending,
      {
        childId: created.conversationId,
        role: invokeInput?.role,
        typeName: invokeInput?.typeName,
        prompt: invokeInput?.prompt,
        cwd: fileUriToLocalPath(created.workspaceUris?.[0]),
        logAbsoluteUri: created.logAbsoluteUri,
        isSwarm: false,
      },
      options,
    );
  }

  private handleDiscoveredSwarmWorkers(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    addedList: readonly SwarmAddedRecord[],
    options: { emit: boolean; timestamp?: string },
  ): boolean {
    const swarmInput = parseSwarmInput(pending.args);
    let anyRegistered = false;
    for (let i = 0; i < addedList.length; i += 1) {
      const added = addedList[i]!;
      const fallbackName =
        addedList.length > 1 && swarmInput?.name ? `${swarmInput.name}-${i + 1}` : swarmInput?.name;
      const swarmName = added.name ?? fallbackName;
      const sliceTask = swarmInput?.tasks?.[i];
      const prompt =
        sliceTask && swarmInput?.brief
          ? `${sliceTask}\n\n${swarmInput.brief}`
          : (sliceTask ?? swarmInput?.brief);
      const registered = this.registerDiscoveredChild(
        owner,
        pending,
        {
          childId: added.conversationId,
          role: swarmName,
          typeName: "swarm",
          prompt,
          cwd: added.workspace ?? null,
          swarmName,
          model: added.model ?? swarmInput?.model,
          swarmState: "working",
          isSwarm: true,
        },
        options,
      );
      if (registered) anyRegistered = true;
    }
    return anyRegistered;
  }

  private orderDiskMembers(members: readonly SwarmMemberDiskRecord[]): SwarmMemberDiskRecord[] {
    const workers = members.filter(
      (member) =>
        member.role !== "coordinator" && member.conversationId !== this.context.nativeSessionId,
    );
    const byName = new Map(workers.map((member) => [member.name, member]));
    const ordered: SwarmMemberDiskRecord[] = [];
    const visited = new Set<string>();
    const visit = (member: SwarmMemberDiskRecord) => {
      if (visited.has(member.name)) return;
      visited.add(member.name);
      if (member.addedBy && member.addedBy !== "coordinator") {
        const parent = byName.get(member.addedBy);
        if (parent) visit(parent);
      }
      ordered.push(member);
    };
    for (const worker of workers) visit(worker);
    return ordered;
  }

  private findDiskOwner(addedBy: string | undefined): TranscriptOwnerState {
    if (addedBy && addedBy !== "coordinator") {
      const parent = [...this.children.values()].find(
        (child) => child.swarmName === addedBy && isOpenChild(child),
      );
      if (parent) return parent;
    }
    return this.rootOwner;
  }

  private applySwarmPlanTasks(tasks: Record<string, string>, emit: boolean): void {
    this.swarmPlanTasks = tasks;
    for (const child of this.children.values()) {
      if (!child.swarmName) continue;
      const task = tasks[child.swarmName];
      if (!task || child.swarmTask === task) continue;
      child.swarmTask = task;
      if (child.prompt) continue;
      child.prompt = task;
      if (emit && isOpenChild(child)) {
        this.emitEvent({ type: "session.updated", sessionId: child.id, description: task });
      }
    }
  }

  private async settleCreatedOrOpenedDiskChild(
    child: ChildState,
    diskState: SwarmLifecycleState,
    isNewlyRegistered: boolean,
  ): Promise<void> {
    if (diskState === "working") {
      if (!isNewlyRegistered) this.startChildTurn(child);
      return;
    }
    if (diskState === "killed") {
      await this.drainChildTree(child);
      this.closeChildTree(child.id, { swarmKilled: true });
      return;
    }
    if (isNewlyRegistered) await this.drainChildTranscript(child);
    // Opening a child marks it running in the host; settle it if disk shows waiting/stopped.
    this.emitEvent({
      type: "session.turn",
      sessionId: child.id,
      turnId: `${child.id}:turn:${child.turnNumber}`,
      state: "completed",
    });
    this.publishChildMetadataIfChanged(child);
  }

  private async reconcileNewDiskMember(
    member: SwarmMemberDiskRecord,
    diskState: SwarmLifecycleState,
    options: { emit: boolean; onlyLive: boolean },
  ): Promise<boolean> {
    if (options.onlyLive && diskState === "killed") return false;
    const owner = this.findDiskOwner(member.addedBy);
    const task = this.swarmPlanTasks[member.name];
    const syntheticPending: PendingTranscriptToolCall = {
      callId: `${owner.id}:swarm:${member.name}`,
      name: "swarm",
      args: { action: "add", name: member.name },
      isInvokeSubagent: false,
      isSwarmAdd: true,
      todoItem: null,
      emittedRunning: false,
    };
    const registered = this.registerDiscoveredChild(
      owner,
      syntheticPending,
      {
        childId: member.conversationId,
        role: member.name,
        typeName: "swarm",
        prompt: task,
        cwd: member.workspace ?? null,
        swarmName: member.name,
        model: member.model,
        swarmState: diskState,
        swarmTask: task,
        isSwarm: true,
        startTurn: diskState === "working",
      },
      { emit: options.emit },
    );
    if (!registered) return false;
    const created = this.children.get(member.conversationId);
    if (created && options.emit) {
      await this.settleCreatedOrOpenedDiskChild(created, diskState, true);
    }
    return true;
  }

  private syncExistingDiskMemberMetadata(
    existing: ChildState,
    member: SwarmMemberDiskRecord,
  ): void {
    if (member.model && existing.model !== member.model) {
      // Keep a richer display name if we already have one and disk only carries the raw slug.
      const looksLikeDisplayName =
        existing.model !== undefined && existing.model.includes(" ") && !member.model.includes(" ");
      if (!looksLikeDisplayName) existing.model = member.model;
    }
    if (member.workspace && existing.cwd !== member.workspace) {
      existing.cwd = member.workspace;
    }
    const task = this.swarmPlanTasks[member.name];
    if (task) existing.swarmTask = task;
  }

  private async reconcileOpenDiskMember(
    existing: ChildState,
    diskState: SwarmLifecycleState,
  ): Promise<boolean> {
    if (diskState === "killed") {
      await this.drainChildTree(existing);
      this.closeChildTree(existing.id, { swarmKilled: true });
      return true;
    }
    if (diskState === "working") {
      existing.swarmState = "working";
      if (existing.lifecycle.phase === "idle") {
        this.startChildTurn(existing);
        return true;
      }
      this.publishChildMetadataIfChanged(existing);
      return false;
    }
    existing.swarmState = diskState;
    let progressed = false;
    if (existing.lifecycle.phase === "running") {
      await this.drainChildTranscript(existing);
      if (existing.lifecycle.phase === "running" && !hasPendingToolCalls(existing)) {
        this.finishChildTurn(
          existing,
          plannerTerminalState(existing.lifecycle.lastPlannerStatus),
          existing.lifecycle.lastError,
        );
        progressed = true;
      }
    }
    this.publishChildMetadataIfChanged(existing);
    return progressed;
  }

  private async reconcileSwarmDiskState(options: {
    emit: boolean;
    onlyLive: boolean;
  }): Promise<boolean> {
    const [membersSnap, planSnap] = await Promise.all([
      this.swarmDisk.readMembersIfChanged(),
      this.swarmDisk.readPlanIfChanged(),
    ]);
    if (planSnap) this.applySwarmPlanTasks(planSnap.tasks, options.emit);
    if (!membersSnap) return false;
    if (membersSnap.title) this.updateSwarmTitle(membersSnap.title);

    let progressed = false;
    for (const member of this.orderDiskMembers(membersSnap.members)) {
      if (this.closed) break;
      const diskState = swarmDiskMemberState(member);
      const existing = this.children.get(member.conversationId);
      if (!existing) {
        if (await this.reconcileNewDiskMember(member, diskState, options)) progressed = true;
        continue;
      }
      this.syncExistingDiskMemberMetadata(existing, member);
      if (!options.emit) continue;
      if (existing.lifecycle.phase === "hidden") {
        if (options.onlyLive && diskState === "killed") continue;
        this.openChildAncestors(existing);
        existing.swarmState = diskState;
        if (!this.openChild(existing)) continue;
        progressed = true;
        await this.settleCreatedOrOpenedDiskChild(existing, diskState, false);
        continue;
      }
      if (isOpenChild(existing) && (await this.reconcileOpenDiskMember(existing, diskState))) {
        progressed = true;
      }
    }
    return progressed;
  }

  private updateSwarmTitle(title: string): void {
    const clean = title.trim();
    if (!clean || this.swarmTitle === clean) return;
    this.swarmTitle = clean;
    for (const child of this.children.values()) {
      if (child.swarmName !== undefined && isOpenChild(child)) {
        this.publishChildMetadataIfChanged(child);
      }
    }
  }

  private computeChildSubtitle(child: ChildState): string | undefined {
    if (child.swarmName === undefined) return undefined;
    const state: SwarmLifecycleState =
      child.swarmState ?? defaultSwarmLifecycleState(child.lifecycle.phase);
    return formatSwarmSubtitle({
      state,
      model: child.model,
      swarmTitle: this.swarmTitle,
    });
  }

  private publishChildMetadataIfChanged(
    child: ChildState,
    options?: { allowClosed?: boolean },
  ): void {
    if ((this.closed && !options?.allowClosed) || !isOpenChild(child)) return;
    const subtitle = this.computeChildSubtitle(child);
    if (!subtitle || subtitle === child.lastPublishedSubtitle) return;
    child.lastPublishedSubtitle = subtitle;
    this.emitEvent(
      {
        type: "session.updated",
        sessionId: child.id,
        subtitle,
      },
      options,
    );
  }

  private registerDiscoveredChild(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    spec: {
      childId: string;
      role?: string;
      typeName?: string;
      prompt?: string;
      cwd: string | null;
      logAbsoluteUri?: string;
      swarmName?: string;
      model?: string;
      swarmState?: SwarmLifecycleState;
      swarmTask?: string;
      isSwarm: boolean;
      startTurn?: boolean;
    },
    options: { emit: boolean; timestamp?: string },
  ): boolean {
    const { childId } = spec;
    if (childId === this.context.nativeSessionId || this.children.has(childId)) return false;
    if (!canHaveSubagents(owner)) return false;
    // A session that was killed has no place in the tree for a new descendant.
    if (this.children.get(owner.id)?.lifecycle.phase === "closed") return false;

    const isRootOwner = owner.id === this.rootOwner.id;
    const matchedInvocation =
      options.emit && isRootOwner
        ? this.claimAcpInvocation(
            childId,
            { role: spec.role, typeName: spec.typeName, prompt: spec.prompt },
            spec.isSwarm,
          )
        : null;
    const child = this.createChildState({
      childId,
      owner,
      role: spec.role,
      typeName: spec.typeName,
      prompt: spec.prompt,
      cwd: spec.cwd,
      logAbsoluteUri: spec.logAbsoluteUri,
      swarmName: spec.swarmName,
      model: spec.model,
      swarmState: spec.swarmState,
      swarmTask: spec.swarmTask,
      matchedInvocation,
      toolCallId: matchedInvocation?.toolCallId ?? (isRootOwner ? null : pending.callId),
    });
    this.children.set(childId, child);
    const siblings = this.childrenByParent.get(owner.id) ?? [];
    siblings.push(child);
    this.childrenByParent.set(owner.id, siblings);

    if (!options.emit) return true;
    this.openChild(child);
    if (spec.startTurn !== false) {
      this.startChildTurn(child);
    }
    if (matchedInvocation) {
      this.emitMatchedInvocation(matchedInvocation);
      return true;
    }
    this.announceNestedChild(owner, pending, child, options.timestamp);
    return true;
  }

  private createChildState(params: {
    childId: string;
    owner: TranscriptOwnerState;
    role?: string;
    typeName?: string;
    prompt?: string;
    cwd: string | null;
    logAbsoluteUri?: string;
    swarmName?: string;
    model?: string;
    swarmState?: SwarmLifecycleState;
    swarmTask?: string;
    matchedInvocation: AcpInvokeInvocation | null;
    toolCallId: string | null;
  }): ChildState {
    const {
      childId,
      owner,
      role,
      typeName,
      prompt,
      cwd,
      logAbsoluteUri,
      swarmName,
      model,
      swarmState,
      swarmTask,
      matchedInvocation,
      toolCallId,
    } = params;
    const parentCwd =
      owner.id === this.rootOwner.id
        ? this.context.cwd
        : (this.children.get(owner.id)?.cwd ?? this.context.cwd);
    const transcriptPath = resolveChildTranscriptPath(this.appDataDir, childId, logAbsoluteUri);
    const resolvedTask = swarmTask ?? (swarmName ? this.swarmPlanTasks[swarmName] : undefined);
    return {
      id: childId,
      parentId: owner.id,
      toolCallId,
      role: role ?? matchedInvocation?.role,
      typeName: typeName ?? matchedInvocation?.typeName,
      prompt: prompt ?? matchedInvocation?.prompt ?? resolvedTask,
      swarmName,
      model: model ?? matchedInvocation?.model,
      swarmState: swarmState ?? (swarmName !== undefined ? "working" : undefined),
      swarmTask: resolvedTask,
      cwd: cwd ?? parentCwd,
      transcriptPath,
      reader: new JsonlFileReader(transcriptPath),
      pendingToolCalls: [],
      pendingToolCallHead: 0,
      fallbackStepIndex: 0,
      depth: owner.depth + 1,
      lifecycle: { phase: "hidden" },
      turnNumber: 0,
      lifecycleRevision: 0,
      emittedItemIds: new Set(),
      emittedBytes: 0,
    };
  }

  private announceNestedChild(
    owner: TranscriptOwnerState,
    pending: PendingTranscriptToolCall,
    child: ChildState,
    timestamp: string | undefined,
  ): void {
    if (owner.id === this.rootOwner.id) return;
    const parentChild = this.children.get(owner.id);
    if (!parentChild || !isOpenChild(parentChild)) return;
    this.emitChildItem(
      parentChild,
      buildToolCallItem({
        id: pending.callId,
        name: pending.name,
        status: "completed",
        detail: buildSubAgentDetail({
          role: child.role,
          typeName: child.typeName,
          prompt: child.prompt,
          childSessionId: child.id,
        }),
      }),
      timestamp,
    );
  }

  private openChildAncestors(child: ChildState): void {
    const ancestors: ChildState[] = [];
    let parentId = child.parentId;
    while (parentId !== this.rootOwner.id) {
      const parent = this.children.get(parentId);
      if (!parent) break;
      ancestors.push(parent);
      parentId = parent.parentId;
    }
    for (const ancestor of ancestors.toReversed()) {
      if (ancestor.lifecycle.phase !== "hidden" || this.closed) continue;
      if (!this.openChild(ancestor)) continue;
      // Opening a child makes the host mark it running; ancestors only restore topology, so
      // publish a terminal turn or they stay running until the session closes.
      this.emitEvent({
        type: "session.turn",
        sessionId: ancestor.id,
        turnId: `${ancestor.id}:turn:${ancestor.turnNumber}`,
        state: "completed",
      });
    }
  }

  /** Returns whether the child is now open; it stays hidden when its parent is not open. */
  private openChild(child: ChildState): boolean {
    if (child.lifecycle.phase !== "hidden" || this.closed) return false;
    // The host rejects a session opened beneath one that is not open, which fails the connection.
    if (!this.isOpenOwner(child.parentId)) return false;
    child.lifecycle = { phase: "idle" };
    const title = child.role ?? child.typeName;
    const subtitle = this.computeChildSubtitle(child);
    child.lastPublishedSubtitle = subtitle;
    this.emitEvent({
      type: "session.opened",
      sessionId: child.id,
      parentSessionId: child.parentId,
      ...(child.toolCallId ? { toolCallId: child.toolCallId } : {}),
      capabilities: canHaveSubagents(child) ? ["session.subsession"] : [],
      restoration: "parent",
      ...(title ? { title } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(child.prompt ? { description: child.prompt } : {}),
      cwd: child.cwd,
    });
    return true;
  }

  private startChildTurn(child: ChildState, wakeTimestamp: number | null = null): void {
    if (child.lifecycle.phase !== "idle" || this.closed) return;
    child.turnNumber += 1;
    child.lifecycleRevision += 1;
    child.lifecycle = {
      phase: "running",
      wakeTimestamp,
      sawPlannerResponse: false,
      lastPlannerHadToolCalls: false,
      parentReceivedMessage: false,
    };
    if (child.swarmName !== undefined) {
      child.swarmState = "working";
      this.publishChildMetadataIfChanged(child);
    }
    this.emitEvent({
      type: "session.turn",
      sessionId: child.id,
      turnId: `${child.id}:turn:${child.turnNumber}`,
      state: "started",
    });
  }

  private finishChildTurn(
    child: ChildState,
    state: "completed" | "canceled" | "failed",
    errorMessage?: string,
    options?: { allowClosed?: boolean },
  ): void {
    if (child.lifecycle.phase !== "running" || (this.closed && !options?.allowClosed)) return;
    child.lifecycle = { phase: "idle" };
    child.lifecycleRevision += 1;
    if (
      child.swarmName !== undefined &&
      child.swarmState !== "killed" &&
      child.swarmState !== "stopped"
    ) {
      child.swarmState = "waiting";
      this.publishChildMetadataIfChanged(child, options);
    }
    const turnId = `${child.id}:turn:${child.turnNumber}`;
    const event: AcpSessionObserverEvent =
      state === "failed"
        ? {
            type: "session.turn",
            sessionId: child.id,
            turnId,
            state: "failed",
            error: { message: errorMessage ?? "Subagent turn failed" },
          }
        : { type: "session.turn", sessionId: child.id, turnId, state };
    this.emitEvent(event, options);
  }

  private closeChildTree(
    childId: string,
    options?: { allowClosed?: boolean; swarmKilled?: boolean },
  ): void {
    const child = this.children.get(childId);
    if (!child || child.lifecycle.phase === "closed") return;
    this.closeChildren(childId, options);
    if (isOpenChild(child)) {
      if (child.swarmName !== undefined && options?.swarmKilled && !options.allowClosed) {
        child.swarmState = "killed";
        this.publishChildMetadataIfChanged(child, options);
      }
      if (child.lifecycle.phase === "running") {
        this.finishChildTurn(child, "canceled", undefined, options);
      }
      this.cancelPendingToolCalls(child);
      this.emitEvent({ type: "session.closed", sessionId: child.id }, options);
    }
    clearPendingToolCalls(child);
    child.lifecycle = { phase: "closed" };
  }

  private closeChildren(
    parentId: string,
    options?: { allowClosed?: boolean; swarmKilled?: boolean },
  ): void {
    for (const child of this.childrenByParent.get(parentId) ?? []) {
      this.closeChildTree(child.id, options);
    }
  }

  /** Closed children are never polled again, so their running rows need a terminal state here. */
  private cancelPendingToolCalls(child: ChildState): void {
    for (let i = child.pendingToolCallHead; i < child.pendingToolCalls.length; i += 1) {
      const pending = child.pendingToolCalls[i]!;
      if (!pending.emittedRunning) continue;
      // Teardown sets `closed` before this runs on shutdown, so use the close-safe path; it still
      // enforces the emitted-item and payload budgets.
      this.emitChildItem(
        child,
        buildToolCallItem({
          id: pending.callId,
          name: pending.name,
          status: "canceled",
          detail: mapTranscriptToolDetail(pending.name, pending.args),
        }),
        undefined,
        { allowClosed: true },
      );
    }
  }

  // --- Event emission & child history budgets ---

  private emitEvent(event: AcpSessionObserverEvent, options?: { allowClosed?: boolean }): void {
    if (this.closed && !options?.allowClosed) return;
    this.context.emit(event);
  }

  private emitParentSubagentToolCall(invocation: AcpInvokeInvocation, child: ChildState): void {
    this.emitEvent({
      type: "timeline.item",
      sessionId: this.context.sessionId,
      item: buildToolCallItem({
        id: invocation.toolCallId,
        name: invocation.rawName,
        status: invocation.status,
        detail: buildSubAgentDetail({
          role: child.role ?? invocation.role,
          typeName: child.typeName ?? invocation.typeName,
          prompt: child.prompt ?? invocation.prompt,
          childSessionId: child.id,
        }),
        error: invocation.error,
      }),
    });
  }

  private emitChildItem(
    child: ChildState,
    item: ProviderTimelineItem,
    timestamp?: string,
    options?: { allowClosed?: boolean },
  ): boolean {
    if ((this.closed && !options?.allowClosed) || !isOpenChild(child)) return false;
    // Cap what reaches the timeline, not what is read: lifecycle records past the limit still have
    // to settle turns and nested children.
    const seen = child.emittedItemIds.has(item.id);
    if (!seen && child.emittedItemIds.size >= MAX_CHILD_ITEMS) return false;
    let outgoing = item;
    let outgoingBytes = JSON.stringify(item).length;
    if (child.emittedBytes + outgoingBytes > MAX_CHILD_EMITTED_BYTES) {
      // A call already on screen still needs its terminal status when its payload is over budget.
      if (item.type !== "tool_call" || !seen || item.status === "running") return false;
      outgoing = omitToolCallPayload(item);
      outgoingBytes = JSON.stringify(outgoing).length;
    }
    child.emittedItemIds.add(item.id);
    child.emittedBytes += outgoingBytes;
    this.emitEvent(
      {
        type: "timeline.item",
        sessionId: child.id,
        item: outgoing,
        ...(timestamp ? { timestamp } : {}),
      },
      options,
    );
    return true;
  }
}

export function createAntigravitySubagentObserver(
  context: AcpSessionObserverContext,
): AcpSessionObserver | undefined {
  if (context.wrap && context.wrap.length > 0) return undefined;
  if (!context.launch) return undefined;
  if (!isSafeSessionId(context.nativeSessionId)) return undefined;
  const appDataDir = resolveAntigravityAppDataDir(context.launch);
  if (!appDataDir) return undefined;
  return new AntigravitySubagentObserver(context, appDataDir);
}
