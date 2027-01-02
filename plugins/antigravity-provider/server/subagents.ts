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
  genericToolStatus,
  isIdleFollowUpStep,
  isManagedSubagentStopped,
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
  parseSubagentNotice,
  type RawTranscriptStep,
  type RawTranscriptToolCall,
  resolveAntigravityAppDataDir,
  resolveChildTranscriptPath,
  SENDER_RE,
  stepCompletedTimestamp,
  stepCreatedTimestamp,
  stripTimestampHeaders,
  SUBAGENT_CREATED_MARKER,
  type SubagentNotice,
  trimmedString,
} from "./subagent-transcript.js";
import {
  type AntigravityInvokeSubagentInput,
  buildSubAgentDetail,
  type JsonValue,
  mapTranscriptToolDetail,
  mapUpdateStepsTodo,
  parseInvokeSubagentInput,
  parseManageSubagentsInput,
  parseSendMessageInput,
} from "./tool-calls.js";

export { resolveAntigravityAppDataDir } from "./subagent-transcript.js";

const POLL_INTERVAL_MS = 250;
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
  todoItem: Extract<ProviderTimelineItem, { type: "todo" }> | null;
  emittedRunning: boolean;
}

interface AcpInvokeInvocation {
  toolCallId: string;
  rawName: string;
  role?: string;
  typeName?: string;
  prompt?: string;
  model?: string;
  status: "running" | "completed" | "canceled" | "failed";
  error: JsonValue | null;
  matchedChildId: string | null;
  finishedAt: number | null;
}

interface TranscriptOwnerState {
  id: string;
  transcriptPath: string;
  reader: JsonlFileReader;
  pendingToolCalls: PendingTranscriptToolCall[];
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

type ChildSettlement =
  | { kind: "idle" }
  | { kind: "failed"; errorMessage: string }
  | { kind: "canceled" };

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

function invokeMatchScore(candidate: InvocationDescriptor, args: InvocationDescriptor): number {
  if (args.role && candidate.role && candidate.role !== args.role) return 0;
  if (args.typeName && candidate.typeName && candidate.typeName !== args.typeName) return 0;
  if (args.prompt && candidate.prompt) {
    if (
      args.prompt !== candidate.prompt &&
      !args.prompt.startsWith(candidate.prompt.slice(0, 64)) &&
      !candidate.prompt.startsWith(args.prompt.slice(0, 64))
    ) {
      return 0;
    }
  }
  let score = 0;
  if (args.prompt && candidate.prompt) {
    score += candidate.prompt === args.prompt ? 8 : 4;
  }
  if (args.role && candidate.role) score += 4;
  if (args.typeName && candidate.typeName) score += 2;
  return score;
}

function plannerTerminalState(lastPlannerStatus?: string): "completed" | "canceled" | "failed" {
  if (lastPlannerStatus === "CANCELED") return "canceled";
  if (lastPlannerStatus === "ERROR") return "failed";
  return "completed";
}

function isOpenChild(child: ChildState): boolean {
  return child.lifecycle.phase === "idle" || child.lifecycle.phase === "running";
}

function isTurnSettled(child: ChildState): boolean {
  return (
    child.lifecycle.phase === "running" &&
    child.lifecycle.sawPlannerResponse &&
    !child.lifecycle.lastPlannerHadToolCalls &&
    child.pendingToolCalls.length === 0
  );
}

class AntigravitySubagentObserver implements AcpSessionObserver {
  private readonly rootOwner: TranscriptOwnerState;
  private readonly children = new Map<string, ChildState>();
  private readonly childrenByParent = new Map<string, ChildState[]>();
  private readonly acpInvocations = new Map<string, AcpInvokeInvocation>();
  private readonly baseline: Promise<void> | null;
  private readonly handledTerminalCalls = new Set<string>();
  private inReplay: boolean;
  private suppressTranscriptWakes = false;
  private closed = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lane: Promise<void> = Promise.resolve();
  private pollQueued = false;
  private prefetchedLines: Map<string, string[]> | null = null;

  constructor(
    private readonly context: AcpSessionObserverContext,
    private readonly appDataDir: string,
  ) {
    this.inReplay = context.history === "replay";
    const rootTranscriptPath = defaultTranscriptPath(appDataDir, context.nativeSessionId);
    this.rootOwner = {
      id: context.sessionId,
      transcriptPath: rootTranscriptPath,
      reader: new JsonlFileReader(rootTranscriptPath),
      pendingToolCalls: [],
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
    if (this.baseline) await this.baseline;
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
    const existing = this.acpInvocations.get(toolCall.id);
    const status = toolSnapshotStatus(toolCall.status);
    const error = status === "failed" ? (toolCall.output ?? { message: "Tool failed" }) : null;
    const invocation: AcpInvokeInvocation = {
      toolCallId: toolCall.id,
      rawName,
      role: parsed?.role ?? existing?.role,
      typeName: parsed?.typeName ?? existing?.typeName,
      prompt: parsed?.prompt ?? existing?.prompt,
      model: parsed?.model ?? existing?.model,
      status,
      error,
      matchedChildId: existing?.matchedChildId ?? null,
      finishedAt: status === "running" ? null : (existing?.finishedAt ?? Date.now()),
    };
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
    if (
      invocation.matchedChildId === null &&
      invocation.status !== "failed" &&
      invocation.status !== "canceled"
    ) {
      const child = this.findUnlinkedChild(invocation);
      if (child) {
        invocation.matchedChildId = child.id;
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
        child.parentId !== this.rootOwner.id
      ) {
        continue;
      }
      const score = invokeMatchScore(invocation, {
        role: child.role,
        typeName: child.typeName,
        prompt: child.prompt,
      });
      if (score > bestScore) {
        best = child;
        bestScore = score;
      }
    }
    return best;
  }

  private claimAcpInvocation(
    childId: string,
    invokeInput: AntigravityInvokeSubagentInput | undefined,
  ): AcpInvokeInvocation | null {
    let best: AcpInvokeInvocation | null = null;
    let bestScore = 0;
    const args = {
      role: invokeInput?.role,
      typeName: invokeInput?.typeName,
      prompt: invokeInput?.prompt,
    };
    for (const candidate of this.acpInvocations.values()) {
      if (candidate.matchedChildId !== null) continue;
      if (candidate.status === "failed" || candidate.status === "canceled") continue;
      const score = invokeMatchScore(candidate, args);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    if (best) best.matchedChildId = childId;
    return best;
  }

  private emitMatchedInvocation(invocation: AcpInvokeInvocation): void {
    if (!invocation.matchedChildId) return;
    const child = this.children.get(invocation.matchedChildId);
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
        inv.matchedChildId === null &&
        (inv.finishedAt === null || now - inv.finishedAt < UNMATCHED_INVOKE_GRACE_MS),
    );
    if (hasRunningChild || hasPendingInvoke) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => {
          this.schedulePoll();
        }, POLL_INTERVAL_MS);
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
      progressed = await this.pollOwnersOnce();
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
      if (child.pendingToolCalls.length > 0) {
        // A transcript can end between a planner tool call and its GENERIC result (for example
        // an interrupted CLI run). Replay does not poll again once the child stops running, so
        // settle admitted rows before closing the turn.
        this.settlePendingToolCalls(child, { status: "canceled" });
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
    if (sender === "system") {
      // Only a system-authored notice settles a turn; message bodies can quote these phrases.
      const notice = parseSubagentNotice(extractSystemMessageBody(content));
      if (notice) {
        const noticeTimestamp = messageTimestamp(content) ?? parseIsoTimestamp(ctx.step.created_at);
        if (notice.kind === "all_stopped") {
          await this.stopChildrenFromNotice(ctx.owner.id, ctx.emit, noticeTimestamp);
        } else {
          await this.settleChildFromNotice(notice, ctx.emit, noticeTimestamp);
        }
      }
      return;
    }
    if (!sender) return;
    if (await this.handleSentChildMessage(ctx, sender, content)) return;
    this.handleParentMessage(ctx, sender, content);
  }

  private isStaleTurnNotice(child: ChildState, noticeTimestamp: number | null): boolean {
    return (
      child.lifecycle.phase === "running" &&
      noticeTimestamp !== null &&
      child.lifecycle.wakeTimestamp !== null &&
      noticeTimestamp < child.lifecycle.wakeTimestamp
    );
  }

  private applyNoticeSettlement(child: ChildState, settlement: ChildSettlement): void {
    if (this.closed || child.lifecycle.phase !== "running") return;
    if (settlement.kind === "failed") {
      this.settlePendingToolCalls(child, {
        status: "failed",
        errorMessage: settlement.errorMessage,
      });
      this.finishChildTurn(child, "failed", settlement.errorMessage);
      return;
    }
    if (settlement.kind === "canceled") {
      this.settlePendingToolCalls(child, { status: "canceled" });
      this.finishChildTurn(child, "canceled");
      return;
    }
    this.finishChildTurn(
      child,
      plannerTerminalState(child.lifecycle.lastPlannerStatus),
      child.lifecycle.lastError,
    );
  }

  private async settleChild(
    target: ChildState,
    settlement: ChildSettlement,
    noticeTimestamp: number | null,
    onBoundary?: () => Promise<void>,
  ): Promise<void> {
    if (!isOpenChild(target)) return;
    if (this.isStaleTurnNotice(target, noticeTimestamp)) {
      if (onBoundary) await onBoundary();
      return;
    }
    let ranBoundary = false;
    const runBoundaryOnce = onBoundary
      ? async (): Promise<void> => {
          if (ranBoundary) return;
          ranBoundary = true;
          await onBoundary();
        }
      : undefined;
    const crossed = await this.drainChildLines(
      target,
      noticeTimestamp,
      settlement,
      runBoundaryOnce,
    );
    if (runBoundaryOnce && !ranBoundary) {
      await runBoundaryOnce();
    }
    if (crossed || target.lifecycle.phase !== "running") return;
    if (this.isStaleTurnNotice(target, noticeTimestamp)) return;
    if (settlement.kind === "idle" && target.pendingToolCalls.length > 0) return;
    this.applyNoticeSettlement(target, settlement);
  }

  private async settleChildFromNotice(
    notice: Exclude<SubagentNotice, { kind: "all_stopped" }>,
    emit: boolean,
    noticeTimestamp: number | null,
  ): Promise<void> {
    if (!emit || !isSafeSessionId(notice.childId)) return;
    const target = this.children.get(notice.childId);
    if (!target) return;
    await this.settleChild(target, notice, noticeTimestamp);
  }

  /**
   * Cancels the running turn of every child agy stopped with its whole subtree. agy writes no idle
   * notice and no CANCELED record for these, so nothing later in a transcript settles them. The
   * children stay open: a new message revives them.
   */
  private async stopChildrenFromNotice(
    ownerId: string,
    emit: boolean,
    stopTimestamp: number | null,
  ): Promise<void> {
    if (!emit) return;
    // Snapshot children so descendants spawned after the notice boundary are not visited.
    const children = this.childrenByParent.get(ownerId);
    if (!children) return;
    for (const child of children.slice()) {
      await this.settleChild(child, { kind: "canceled" }, stopTimestamp, () =>
        this.stopChildrenFromNotice(child.id, true, stopTimestamp),
      );
    }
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
      for (const pending of owner.pendingToolCalls) {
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
    owner.pendingToolCalls.length = 0;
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

  private async processGenericStep(ctx: StepContext): Promise<void> {
    const { owner, childOwner, step, stepStatus, timestamp, emit } = ctx;
    const pending = owner.pendingToolCalls.shift();
    const rawContent = typeof step.content === "string" ? stripTimestampHeaders(step.content) : "";
    const outputText = rawContent.trim().length > 0 ? rawContent : undefined;

    const status = genericToolStatus(stepStatus);
    if (pending?.isInvokeSubagent && rawContent.includes(SUBAGENT_CREATED_MARKER)) {
      const created = parseCreatedSubagent(rawContent);
      if (created) {
        if (
          !this.handleDiscoveredChild(owner, pending, created, {
            emit,
            timestamp,
            createdTimestamp: stepCreatedTimestamp(step.content, step.created_at),
          }) &&
          childOwner &&
          emit
        ) {
          this.emitChildItem(
            childOwner,
            buildToolCallItem({
              id: pending.callId,
              name: pending.name,
              status: "completed",
              detail: {
                type: "plain_text",
                label: pending.name,
                text: `Subagent ${created.conversationId} was not expanded`,
              },
            }),
            timestamp,
          );
        }
        return;
      }
    }
    if (pending?.name === "manage_subagents" && status === "completed") {
      const listTimestamp = stepCompletedTimestamp(step.content, step.created_at);
      await this.applyManageSubagentsResult(owner, pending.args, rawContent, emit, listTimestamp);
    }
    this.scheduleTranscriptSendWake(childOwner, emit, pending, status);
    if (childOwner && emit && pending) {
      this.emitGenericToolResult(childOwner, pending, ctx, outputText);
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
        if (isManagedSubagentStopped(entry.state)) {
          await this.settleChildFromNotice(
            { kind: "idle", childId: entry.conversationId },
            true,
            listTimestamp,
          );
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
    await this.drainChildLines(child, null, null);
  }

  private async drainChildLines(
    child: ChildState,
    noticeTimestamp: number | null,
    settlement: ChildSettlement | null,
    onBoundary?: () => Promise<void>,
  ): Promise<boolean> {
    if (!isOpenChild(child) || this.closed) return false;
    let crossed = false;
    let lines = await this.readOwnerLines(child);
    while (lines.length > 0 && !this.closed && isOpenChild(child)) {
      for (const line of lines) {
        if (this.closed || !isOpenChild(child)) break;
        const step = parseRawStep(line);
        if (!step) continue;
        if (isIdleFollowUpStep(step, noticeTimestamp, crossed)) {
          // The notice describes the turn before this later follow-up, so settle that turn first
          // and let the follow-up start its own turn instead of settling with the notice.
          if (onBoundary) await onBoundary();
          if (settlement) this.applyNoticeSettlement(child, settlement);
          crossed = true;
          if (this.closed || !isOpenChild(child)) break;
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
    options: { emit: boolean; timestamp?: string; createdTimestamp: number | null },
  ): boolean {
    const childId = created.conversationId;
    if (childId === this.context.nativeSessionId || this.children.has(childId)) return false;
    if (!canHaveSubagents(owner)) return false;
    // A session that was killed has no place in the tree for a new descendant.
    const ownerChild = this.children.get(owner.id);
    if (ownerChild?.lifecycle.phase === "closed") return false;

    const invokeInput = parseInvokeSubagentInput(pending.args);
    const isRootOwner = owner.id === this.rootOwner.id;
    const matchedInvocation =
      options.emit && isRootOwner ? this.claimAcpInvocation(childId, invokeInput) : null;
    const child = this.createChildState({
      childId,
      owner,
      created,
      invokeInput,
      matchedInvocation,
      toolCallId: matchedInvocation?.toolCallId ?? (isRootOwner ? null : pending.callId),
    });
    this.children.set(childId, child);
    const siblings = this.childrenByParent.get(owner.id) ?? [];
    siblings.push(child);
    this.childrenByParent.set(owner.id, siblings);

    if (!options.emit) return true;
    const ownerWake =
      !isRootOwner && ownerChild?.lifecycle.phase === "running"
        ? ownerChild.lifecycle.wakeTimestamp
        : null;
    const initialWakeTimestamp =
      options.createdTimestamp !== null && ownerWake !== null
        ? Math.max(options.createdTimestamp, ownerWake)
        : (options.createdTimestamp ?? ownerWake);
    this.openChild(child);
    this.startChildTurn(child, initialWakeTimestamp);
    if (matchedInvocation) {
      this.emitParentSubagentToolCall(matchedInvocation, child);
      return true;
    }
    this.announceNestedChild(owner, pending, child, options.timestamp);
    return true;
  }

  private createChildState(params: {
    childId: string;
    owner: TranscriptOwnerState;
    created: CreatedSubagentRecord;
    invokeInput: AntigravityInvokeSubagentInput | undefined;
    matchedInvocation: AcpInvokeInvocation | null;
    toolCallId: string | null;
  }): ChildState {
    const { childId, owner, created, invokeInput, matchedInvocation, toolCallId } = params;
    const parentCwd =
      owner.id === this.rootOwner.id
        ? this.context.cwd
        : (this.children.get(owner.id)?.cwd ?? this.context.cwd);
    const transcriptPath = resolveChildTranscriptPath(
      this.appDataDir,
      childId,
      created.logAbsoluteUri,
    );
    return {
      id: childId,
      parentId: owner.id,
      toolCallId,
      role: invokeInput?.role ?? matchedInvocation?.role,
      typeName: invokeInput?.typeName ?? matchedInvocation?.typeName,
      prompt: invokeInput?.prompt ?? matchedInvocation?.prompt,
      cwd: fileUriToLocalPath(created.workspaceUris?.[0]) ?? parentCwd,
      transcriptPath,
      reader: new JsonlFileReader(transcriptPath),
      pendingToolCalls: [],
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
    this.emitEvent({
      type: "session.opened",
      sessionId: child.id,
      parentSessionId: child.parentId,
      ...(child.toolCallId ? { toolCallId: child.toolCallId } : {}),
      capabilities: canHaveSubagents(child) ? ["session.subsession"] : [],
      restoration: "parent",
      ...(title ? { title } : {}),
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

  private closeChildTree(childId: string, options?: { allowClosed?: boolean }): void {
    const child = this.children.get(childId);
    if (!child || child.lifecycle.phase === "closed") return;
    this.closeChildren(childId, options);
    if (isOpenChild(child)) {
      if (child.lifecycle.phase === "running") {
        this.finishChildTurn(child, "canceled", undefined, options);
      }
      this.settlePendingToolCalls(child, { status: "canceled" });
      this.emitEvent({ type: "session.closed", sessionId: child.id }, options);
    } else {
      child.pendingToolCalls.length = 0;
    }
    child.lifecycle = { phase: "closed" };
  }

  private closeChildren(parentId: string, options?: { allowClosed?: boolean }): void {
    for (const child of this.childrenByParent.get(parentId) ?? []) {
      this.closeChildTree(child.id, options);
    }
  }

  /** Settles and consumes running tool call rows when a child stops before its GENERIC results arrive. */
  private settlePendingToolCalls(
    child: ChildState,
    outcome: { status: "canceled" } | { status: "failed"; errorMessage: string },
  ): void {
    for (const pending of child.pendingToolCalls.splice(0)) {
      if (!pending.emittedRunning) continue;
      // Teardown sets `closed` before this runs on shutdown, so use the close-safe path; it still
      // enforces the emitted-item and payload budgets.
      this.emitChildItem(
        child,
        buildToolCallItem({
          id: pending.callId,
          name: pending.name,
          status: outcome.status,
          detail: mapTranscriptToolDetail(pending.name, pending.args),
          ...(outcome.status === "failed" ? { error: { message: outcome.errorMessage } } : {}),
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
