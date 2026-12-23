import type {
  OmpRuntime,
  OmpRuntimeLaunch,
  OmpRuntimeSession,
  OmpPromptInput,
  OmpStartSessionInput,
} from "../runtime.js";
import type {
  OmpExtensionUiResponse,
  OmpRpcHostToolDefinition,
  OmpRpcHostToolResult,
  OmpRpcHostToolUpdate,
  OmpAgentMessage,
  OmpEventFilter,
  OmpEventFilterResult,
  OmpModel,
  OmpPromptAck,
  OmpRpcSlashCommand,
  OmpRuntimeEvent,
  OmpSessionState,
  OmpSessionStats,
  OmpThinkingLevel,
} from "../rpc-types.js";
import { buildOmpLaunch } from "../runtime.js";
import { OMP_BACKGROUND_WORK_STATUS_KEY } from "../integration-extension.js";

type FakeOmpSubagentSubscriptionLevel = "off" | "progress" | "events";
type FakeOmpSubagentStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface FakeOmpSubagentSnapshot {
  id: string;
  index: number;
  agent: string;
  description?: string;
  status: FakeOmpSubagentStatus;
  task?: string;
  assignment?: string;
  sessionFile?: string;
  parentToolCallId?: string;
  lastUpdate?: number;
}

export interface FakeOmpBackgroundJob {
  id: string;
  type: string;
  label: string;
  intent?: string;
  command?: string;
}

export interface FakeOmpSubagentMessagesSelector {
  subagentId?: string;
  sessionFile?: string;
  fromByte?: number;
}

export interface FakeOmpSubagentMessagesResult {
  sessionFile: string;
  fromByte: number;
  nextByte: number;
  reset: boolean;
  messages: OmpAgentMessage[];
}

export class FakeOmp implements OmpRuntime {
  readonly recordedLaunches: OmpRuntimeLaunch[] = [];
  private readonly sessions: FakeOmpSession[] = [];
  private readonly command: [string, ...string[]];
  private readonly queuedCommands: OmpRpcSlashCommand[][] = [];
  private readonly queuedSessionSetups: Array<(session: FakeOmpSession) => void> = [];
  private sessionSetup: ((session: FakeOmpSession, input: OmpStartSessionInput) => void) | null =
    null;
  private readonly removedModels = new Set<string>();
  private readonly sessionFileModels = new Map<string, string>();
  private nextStartError: Error | null = null;
  private nextSessionId = 0;
  private readonly sessionIdsByFile = new Map<string, string>();
  private readonly queuedSubagentSubscriptionErrors = new Map<
    FakeOmpSubagentSubscriptionLevel,
    Error
  >();

  constructor(command: [string, ...string[]] = ["omp"]) {
    this.command = command;
  }

  async startSession(input: OmpStartSessionInput): Promise<FakeOmpSession> {
    const startError = this.nextStartError;
    this.nextStartError = null;
    if (startError) throw startError;
    const launch = buildOmpLaunch({
      command: this.command,
      session: input,
    });
    this.recordedLaunches.push(launch);
    if (launch.model && this.removedModels.has(launch.model)) {
      throw new Error(`Model "${launch.model}" not found`);
    }
    // A headless OMP restores the model recorded in the session file and exits when it is gone.
    const recordedModel = launch.session ? this.sessionFileModels.get(launch.session) : undefined;
    if (!launch.model && recordedModel && this.removedModels.has(recordedModel)) {
      throw new Error(
        `OMP RPC process exited with code 1: Could not restore model ${recordedModel}`,
      );
    }
    const sessionId =
      (launch.session ? this.sessionIdsByFile.get(launch.session) : undefined) ??
      `omp-session-${++this.nextSessionId}`;
    const session = new FakeOmpSession(launch, sessionId, this.removedModels);
    if (!launch.noSession) this.sessionIdsByFile.set(session.state.sessionFile, sessionId);
    const queuedCommands = this.queuedCommands.shift();
    if (queuedCommands) session.commands = queuedCommands;
    for (const [level, error] of this.queuedSubagentSubscriptionErrors) {
      session.subagentSubscriptionErrors.set(level, error);
    }
    this.queuedSubagentSubscriptionErrors.clear();
    this.queuedSessionSetups.shift()?.(session);
    this.sessionSetup?.(session, input);
    this.sessions.push(session);
    return session;
  }

  queueCommands(commands: OmpRpcSlashCommand[]): void {
    this.queuedCommands.push(commands);
  }

  queueSessionSetup(setup: (session: FakeOmpSession) => void): void {
    this.queuedSessionSetups.push(setup);
  }

  setSessionSetup(setup: (session: FakeOmpSession, input: OmpStartSessionInput) => void): void {
    this.sessionSetup = setup;
  }

  // OMP refuses to launch with, or switch to, a model it no longer knows.
  removeModel(modelId: string): void {
    this.removedModels.add(modelId);
  }

  // The model OMP recorded in a session file, which a resume restores unless `--model` is given.
  recordSessionModel(sessionFile: string, modelId: string): void {
    this.sessionFileModels.set(sessionFile, modelId);
  }

  failNextStart(error: Error): void {
    this.nextStartError = error;
  }

  failNextSubagentSubscription(level: FakeOmpSubagentSubscriptionLevel, error: Error): void {
    this.queuedSubagentSubscriptionErrors.set(level, error);
  }

  latestSession(): FakeOmpSession {
    const session = this.sessions.at(-1);
    if (!session) {
      throw new Error("FakeOmp has no sessions");
    }
    return session;
  }

  allSessions(): FakeOmpSession[] {
    return [...this.sessions];
  }
}

function asyncWorkState(runningJobs: number) {
  return { hasPendingAsyncWork: runningJobs > 0, isSettled: runningJobs === 0 };
}

export class FakeOmpSession implements OmpRuntimeSession {
  readonly environment: Record<string, string>;
  fastModeResult = { enabled: false, active: false };
  readonly setFastModeRequests: boolean[] = [];
  readonly prompts: Array<{
    message: string;
    imageCount: number;
    streamingBehavior?: "steer" | "followUp";
  }> = [];
  readonly compactRequests: Array<{ customInstructions?: string }> = [];
  readonly setAutoCompactionRequests: boolean[] = [];
  readonly subagentSubscriptionRequests: FakeOmpSubagentSubscriptionLevel[] = [];
  readonly eventFilterRequests: OmpEventFilter[] = [];
  eventFilterResult: OmpEventFilterResult = { events: null, messageUpdates: "delta" };
  eventFilterError: Error | null = null;
  readonly subagentMessageRequests: FakeOmpSubagentMessagesSelector[] = [];
  readonly setModelRequests: Array<{ provider: string; modelId: string }> = [];
  readonly setThinkingLevelRequests: OmpThinkingLevel[] = [];
  readonly handoffRequests: Array<{ customInstructions?: string }> = [];
  readonly steerRequests: Array<{ message: string; imageCount: number }> = [];
  steerError: Error | null = null;
  readonly hostToolSetRequests: OmpRpcHostToolDefinition[][] = [];
  readonly hostToolResults: OmpRpcHostToolResult[] = [];
  readonly hostToolUpdates: OmpRpcHostToolUpdate[] = [];
  getStateRequestCount = 0;
  abortRequested = false;
  abortError: Error | null = null;
  onAbort: (() => void) | null = null;
  private heldStateRequests: Array<() => void> | null = null;
  readonly canceledExtensionUiRequests: string[] = [];
  readonly extensionUiResponses: Array<{
    id: string;
    response: OmpExtensionUiResponse;
  }> = [];
  setModelResult: OmpModel | null = null;
  models: OmpModel[] = [];
  messages: OmpAgentMessage[] = [];
  stats: OmpSessionStats = {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
  commands: OmpRpcSlashCommand[] = [
    { name: "jobs", subcommands: [{ name: "full" }, { name: "kill" }] },
  ];
  backgroundJobs: FakeOmpBackgroundJob[] = [];
  // OMP's background-work extension drops a killed job from its next status frame; set false to hold it.
  dropKilledJobFromStatus = true;
  // OMP 18.21.0 ends a waiting run itself once its last job is killed; older releases send nothing.
  endsRunAfterLastKill = false;
  private pausedForJobs = false;
  private nextStatusRequestId = 0;
  private nextKillRequestId = 0;
  subagents: FakeOmpSubagentSnapshot[] = [];
  readonly subagentSubscriptionErrors = new Map<FakeOmpSubagentSubscriptionLevel, Error>();
  compactError: Error | null = null;
  getStateError: Error | null = null;
  promptAck: OmpPromptAck = {};
  branchResponse: { text?: string; cancelled?: boolean } = { text: "" };
  branchMessages: Array<{ entryId: string; text: string }> = [];
  readonly branchRequests: string[] = [];
  activeBranchEntryId?: string;
  closed = false;
  state: OmpSessionState;

  private readonly subscribers = new Set<(event: OmpRuntimeEvent) => void>();
  private readonly stateReports: OmpSessionState[] = [];
  private readonly stateRequestWaiters: Array<{ count: number; resolve: () => void }> = [];
  private readonly hostToolResultWaiters: Array<(result: OmpRpcHostToolResult) => void> = [];
  private readonly promptWaiters: Array<() => void> = [];
  private readonly subscriptionWaiters: Array<{ count: number; resolve: () => void }> = [];
  private readonly eventFilterWaiters: Array<{ count: number; resolve: () => void }> = [];
  private readonly subagentMessageResults = new Map<string, FakeOmpSubagentMessagesResult[]>();
  private nextHeldPrompt: { promise: Promise<void>; reject: (error: Error) => void } | null = null;
  private activeHeldPrompt: { promise: Promise<void>; reject: (error: Error) => void } | null =
    null;

  constructor(
    launch: OmpRuntimeLaunch,
    sessionId = "omp-session-1",
    private readonly removedModels: ReadonlySet<string> = new Set(),
  ) {
    this.environment = launch.env ?? {};
    this.state = {
      model: null,
      thinkingLevel: "medium",
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: true,
      fastModeEnabled: false,
      fastModeActive: false,
      sessionFile: launch.session ?? "/tmp/omp-session",
      sessionId,
      messageCount: 0,
      queuedMessageCount: 0,
    };
  }

  onEvent(callback: (event: OmpRuntimeEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async prompt({ message, images, streamingBehavior }: OmpPromptInput): Promise<OmpPromptAck> {
    const killedJobId = /^\/jobs kill (\S+)$/.exec(message)?.[1];
    if (killedJobId !== undefined) {
      this.prompts.push({ message, imageCount: 0 });
      return this.killBackgroundJob(killedJobId);
    }
    const busy = this.state.isStreaming || this.state.isCompacting;
    if (busy && !streamingBehavior) {
      throw new Error("Agent is already processing");
    }
    this.prompts.push({
      message,
      imageCount: images?.length ?? 0,
      ...(streamingBehavior ? { streamingBehavior: streamingBehavior } : {}),
    });
    if (busy) {
      return {};
    }
    this.promptWaiters.shift()?.();
    const heldPrompt = this.nextHeldPrompt;
    if (heldPrompt) {
      this.nextHeldPrompt = null;
      this.activeHeldPrompt = heldPrompt;
      try {
        await heldPrompt.promise;
      } finally {
        if (this.activeHeldPrompt === heldPrompt) {
          this.activeHeldPrompt = null;
        }
      }
    }
    return this.promptAck;
  }

  nextPrompt(): Promise<void> {
    return new Promise((resolve) => this.promptWaiters.push(resolve));
  }

  holdNextPrompt(): void {
    if (this.nextHeldPrompt || this.activeHeldPrompt) {
      throw new Error("FakeOmp already has a held prompt");
    }
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((_resolve, rejectPromise) => {
      reject = rejectPromise;
    });
    this.nextHeldPrompt = { promise, reject };
  }

  async failHeldPrompt(error: Error): Promise<void> {
    const heldPrompt = this.activeHeldPrompt ?? this.nextHeldPrompt;
    if (!heldPrompt) {
      throw new Error("FakeOmp has no held prompt");
    }
    heldPrompt.reject(error);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async compact(customInstructions?: string): Promise<void> {
    // Like OMP, answer a manual compact with the response alone, no compaction events.
    this.compactRequests.push(customInstructions === undefined ? {} : { customInstructions });
    if (this.compactError) {
      throw this.compactError;
    }
  }

  async setAutoCompaction(enabled: boolean): Promise<void> {
    this.setAutoCompactionRequests.push(enabled);
    this.state = {
      ...this.state,
      autoCompactionEnabled: enabled,
    };
  }

  async abort(): Promise<void> {
    if (this.abortError) {
      throw this.abortError;
    }
    this.abortRequested = true;
    // OMP can stream a turn's teardown before it answers the abort request.
    this.onAbort?.();
  }

  async getState(): Promise<OmpSessionState> {
    this.getStateRequestCount += 1;
    for (const waiter of this.stateRequestWaiters.splice(0)) {
      if (this.getStateRequestCount >= waiter.count) waiter.resolve();
      else this.stateRequestWaiters.push(waiter);
    }
    if (this.heldStateRequests) {
      const held = this.heldStateRequests;
      await new Promise<void>((resolve) => held.push(resolve));
    }
    if (this.getStateError) {
      throw this.getStateError;
    }
    const report = this.stateReports.shift();
    if (report) {
      this.state = report;
    }
    return this.state;
  }

  async setFastMode(enabled: boolean): Promise<{ enabled: boolean; active: boolean }> {
    this.setFastModeRequests.push(enabled);
    this.state = {
      ...this.state,
      fastModeEnabled: this.fastModeResult.enabled,
      fastModeActive: this.fastModeResult.active,
    };
    return this.fastModeResult;
  }

  /** Holds every state request until the returned function releases them. */
  holdStateRequests(): () => void {
    const held: Array<() => void> = [];
    this.heldStateRequests = held;
    return () => {
      this.heldStateRequests = null;
      for (const resolve of held.splice(0)) resolve();
    };
  }

  queueStateReports(states: OmpSessionState[]): void {
    this.stateReports.push(...states);
  }

  waitForStateRequests(count: number): Promise<void> {
    if (this.getStateRequestCount >= count) return Promise.resolve();
    return new Promise((resolve) => this.stateRequestWaiters.push({ count, resolve }));
  }

  async getMessages(): Promise<OmpAgentMessage[]> {
    return this.messages;
  }

  async getAvailableModels(_timeoutMs?: number | null): Promise<OmpModel[]> {
    return this.models;
  }

  async setModel(provider: string, modelId: string): Promise<OmpModel> {
    this.setModelRequests.push({ provider, modelId });
    if (this.removedModels.has(`${provider}/${modelId}`)) {
      throw new Error(`Model not found: ${provider}/${modelId}`);
    }
    if (!this.setModelResult) {
      throw new Error("FakeOmp setModel requires setModelResult to be scripted");
    }
    this.state = { ...this.state, model: this.setModelResult };
    return this.setModelResult;
  }

  async setThinkingLevel(level: OmpThinkingLevel): Promise<void> {
    this.setThinkingLevelRequests.push(level);
  }

  async getSessionStats(): Promise<OmpSessionStats> {
    return this.stats;
  }

  async setSubagentSubscription(level: FakeOmpSubagentSubscriptionLevel): Promise<void> {
    this.subagentSubscriptionRequests.push(level);
    for (const waiter of this.subscriptionWaiters.splice(0)) {
      if (this.subagentSubscriptionRequests.length >= waiter.count) waiter.resolve();
      else this.subscriptionWaiters.push(waiter);
    }
    const error = this.subagentSubscriptionErrors.get(level);
    if (error) {
      throw error;
    }
  }

  waitForSubagentSubscriptions(count: number): Promise<void> {
    if (this.subagentSubscriptionRequests.length >= count) return Promise.resolve();
    return new Promise((resolve) => this.subscriptionWaiters.push({ count, resolve }));
  }

  async setEventFilter(filter: OmpEventFilter): Promise<OmpEventFilterResult> {
    this.eventFilterRequests.push(filter);
    for (const waiter of this.eventFilterWaiters.splice(0)) {
      if (this.eventFilterRequests.length >= waiter.count) waiter.resolve();
      else this.eventFilterWaiters.push(waiter);
    }
    if (this.eventFilterError) {
      throw this.eventFilterError;
    }
    return this.eventFilterResult;
  }

  waitForEventFilters(count: number): Promise<void> {
    if (this.eventFilterRequests.length >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.eventFilterWaiters.push({ count, resolve });
    return promise;
  }

  async setHostTools(tools: OmpRpcHostToolDefinition[]): Promise<string[]> {
    this.hostToolSetRequests.push(tools);
    return tools.map((tool) => tool.name);
  }

  async branch(entryId: string): Promise<{ text: string }> {
    this.branchRequests.push(entryId);
    if (this.branchResponse.cancelled === true) {
      throw new Error("OMP branch was cancelled");
    }
    if (typeof this.branchResponse.text !== "string") {
      throw new Error("FakeOmp branch response requires text");
    }
    this.activeBranchEntryId = entryId;
    return { text: this.branchResponse.text };
  }

  async getBranchMessages(): Promise<Array<{ entryId: string; text: string }>> {
    return this.branchMessages;
  }

  async steer(
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<void> {
    this.steerRequests.push({ message, imageCount: images?.length ?? 0 });
    if (this.steerError) throw this.steerError;
  }

  sendHostToolResult(result: OmpRpcHostToolResult): void {
    this.hostToolResults.push(result);
    this.hostToolResultWaiters.shift()?.(result);
  }

  sendHostToolUpdate(update: OmpRpcHostToolUpdate): void {
    this.hostToolUpdates.push(update);
  }

  nextHostToolResult(): Promise<OmpRpcHostToolResult> {
    return new Promise((resolve) => this.hostToolResultWaiters.push(resolve));
  }

  async getSubagents(): Promise<FakeOmpSubagentSnapshot[]> {
    return this.subagents;
  }

  async getSubagentMessages(
    selector: FakeOmpSubagentMessagesSelector,
  ): Promise<FakeOmpSubagentMessagesResult> {
    this.subagentMessageRequests.push(selector);
    const key = selector.sessionFile ?? selector.subagentId;
    if (!key) {
      throw new Error("FakeOmp getSubagentMessages requires a selector");
    }
    const results = this.subagentMessageResults.get(key);
    const result = results?.shift();
    if (!result) {
      throw new Error(`FakeOmp has no subagent messages queued for ${key}`);
    }
    return result;
  }

  queueSubagentMessages(result: FakeOmpSubagentMessagesResult): void {
    const results = this.subagentMessageResults.get(result.sessionFile) ?? [];
    results.push(result);
    this.subagentMessageResults.set(result.sessionFile, results);
  }

  publishBackgroundJobs(jobs: FakeOmpBackgroundJob[]): void {
    this.backgroundJobs = jobs;
    this.emit({
      type: "extension_ui_request",
      id: `status-${++this.nextStatusRequestId}`,
      method: "setStatus",
      statusKey: OMP_BACKGROUND_WORK_STATUS_KEY,
      statusText: JSON.stringify({ v: 1, jobs }),
    });
  }

  // A model loop that stops while jobs run: the end is non-terminal and only the jobs can resume it.
  pauseForBackgroundJobs(jobs: FakeOmpBackgroundJob[]): void {
    this.publishBackgroundJobs(jobs);
    this.pausedForJobs = true;
    this.state = { ...this.state, isStreaming: false, ...asyncWorkState(jobs.length) };
    this.finishTurn(undefined, { isTerminal: false, awaitingAsyncWork: true });
  }

  // Like OMP: the command's output arrives before the ack, the prompt_result after it.
  private killBackgroundJob(id: string): OmpPromptAck {
    const known = this.backgroundJobs.some((job) => job.id === id);
    this.emit({
      type: "command_output",
      text: known
        ? `Cancelled background job ${id}.`
        : `No running background job with id "${id}".`,
    });
    if (known && this.pausedForJobs) {
      const remaining = this.backgroundJobs.filter((job) => job.id !== id).length;
      this.state = { ...this.state, ...asyncWorkState(remaining) };
      if (remaining === 0 && this.endsRunAfterLastKill) {
        this.pausedForJobs = false;
        this.finishTurn(undefined, { isTerminal: true });
      }
    }
    const requestId = `prompt-kill-${++this.nextKillRequestId}`;
    setImmediate(() => {
      this.emit({ type: "prompt_result", id: requestId, agentInvoked: false });
      if (known && this.dropKilledJobFromStatus) {
        this.publishBackgroundJobs(this.backgroundJobs.filter((job) => job.id !== id));
      }
    });
    return { requestId };
  }

  async getCommands(): Promise<OmpRpcSlashCommand[]> {
    return this.commands;
  }

  async handoff(customInstructions?: string): Promise<void> {
    this.handoffRequests.push(customInstructions ? { customInstructions } : {});
  }

  respondToExtensionUiRequest(id: string, response: OmpExtensionUiResponse): void {
    this.extensionUiResponses.push({ id, response });
  }

  cancelExtensionUiRequest(id: string): void {
    this.canceledExtensionUiRequests.push(id);
    this.respondToExtensionUiRequest(id, { cancelled: true });
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  emit(event: OmpRuntimeEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  finishTurn(
    message: OmpAgentMessage = { role: "assistant", content: [] },
    flags: { isTerminal?: boolean; awaitingAsyncWork?: boolean } = {},
  ): void {
    this.messages = [...this.messages, message];
    this.emit({ type: "agent_end", messages: this.messages, ...flags });
  }

  finishTurnWithEmptyAgentEnd(message: OmpAgentMessage = { role: "assistant", content: [] }): void {
    this.messages = [...this.messages, message];
    this.emit({ type: "message_end", message });
    this.emit({ type: "agent_end", messages: [] });
  }

  beginTurn(): void {
    this.emit({ type: "turn_start" });
  }

  acceptPrompt(text: string, entryId = "omp-user-1"): void {
    this.emit({
      type: "message_end",
      message: { role: "user", content: text, entryId } as OmpAgentMessage,
    });
  }

  acceptCustomMessage(content: string): void {
    this.emit({
      type: "message_end",
      message: { role: "custom", content },
    });
  }

  streamAssistantText(text: string, responseId = "omp-assistant-1"): void {
    const message: OmpAgentMessage = {
      role: "assistant",
      content: [],
      responseId,
    };
    this.emit({ type: "message_start", message });
    this.emit({
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_delta", delta: text },
    });
  }

  requestToolApproval(input: {
    id: string;
    tool: "bash" | "edit" | "write";
    detail: string;
  }): void {
    let detailLabel = "Path";
    if (input.tool === "bash") {
      detailLabel = "Command";
    } else if (input.tool === "edit") {
      detailLabel = "File";
    }
    this.emit({
      type: "extension_ui_request",
      id: input.id,
      method: "select",
      title: `Allow tool: ${input.tool}\n${detailLabel}: ${input.detail}`,
      options: ["Approve", "Deny"],
    });
  }
}
