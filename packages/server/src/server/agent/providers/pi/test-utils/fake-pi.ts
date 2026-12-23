import { existsSync, readFileSync } from "node:fs";

import type {
  PiRuntime,
  PiRuntimeLaunch,
  PiRuntimeSession,
  PiStartSessionInput,
} from "../runtime.js";
import type {
  PiAgentMessage,
  PiModel,
  PiPromptAck,
  PiRpcSlashCommand,
  PiRuntimeEvent,
  PiSessionState,
  PiSessionStats,
} from "../rpc-types.js";
import { buildPiLaunch } from "../runtime.js";

type FakePiSubagentSubscriptionLevel = "off" | "progress" | "events";
type FakePiSubagentStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface FakePiSubagentSnapshot {
  id: string;
  index: number;
  agent: string;
  description?: string;
  status: FakePiSubagentStatus;
  task?: string;
  assignment?: string;
  sessionFile?: string;
  parentToolCallId?: string;
  lastUpdate?: number;
}

export interface FakePiSubagentMessagesSelector {
  subagentId?: string;
  sessionFile?: string;
  fromByte?: number;
}

export interface FakePiSubagentMessagesResult {
  sessionFile: string;
  fromByte: number;
  nextByte: number;
  reset: boolean;
  messages: PiAgentMessage[];
}

interface FakePiUserEntry {
  id: string;
  parentId: string | null;
  text: string;
}

interface HeldPrompt {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

export class FakePi implements PiRuntime {
  readonly recordedLaunches: PiRuntimeLaunch[] = [];
  private readonly sessions: FakePiSession[] = [];
  private readonly command: [string, ...string[]];
  private readonly queuedCommands: PiRpcSlashCommand[][] = [];
  private readonly queuedSessionSetups: Array<(session: FakePiSession) => void> = [];
  private sessionSetup: ((session: FakePiSession, input: PiStartSessionInput) => void) | null =
    null;
  private readonly removedModels = new Set<string>();

  constructor(command: [string, ...string[]] = ["pi"]) {
    this.command = command;
  }

  async startSession(input: PiStartSessionInput): Promise<FakePiSession> {
    const launch = buildPiLaunch({
      command: this.command,
      session: input,
    });
    this.recordedLaunches.push(launch);
    if (launch.model && this.removedModels.has(launch.model)) {
      throw new Error(`Model "${launch.model}" not found`);
    }
    const session = new FakePiSession(launch, this.removedModels);
    session.commands = this.queuedCommands.shift() ?? [];
    this.queuedSessionSetups.shift()?.(session);
    this.sessionSetup?.(session, input);
    const missingSessionCwd = launch.noSession ? null : readMissingSessionCwd(launch.session);
    if (missingSessionCwd !== null) {
      session.getStateError = new Error(
        `Pi RPC process exited with code 1 and signal null\nStored session working directory does not exist: ${missingSessionCwd}\nSession file: ${launch.session}\nCurrent working directory: ${launch.cwd}`,
      );
    }
    this.sessions.push(session);
    return session;
  }

  queueCommands(commands: PiRpcSlashCommand[]): void {
    this.queuedCommands.push(commands);
  }

  queueSessionSetup(setup: (session: FakePiSession) => void): void {
    this.queuedSessionSetups.push(setup);
  }

  setSessionSetup(setup: (session: FakePiSession, input: PiStartSessionInput) => void): void {
    this.sessionSetup = setup;
  }

  // Pi refuses to launch with, or switch to, a model it no longer knows.
  removeModel(modelId: string): void {
    this.removedModels.add(modelId);
  }

  latestSession(): FakePiSession {
    const session = this.sessions.at(-1);
    if (!session) {
      throw new Error("FakePi has no sessions");
    }
    return session;
  }
}

function readMissingSessionCwd(sessionFile: string | undefined): string | null {
  if (!sessionFile || !existsSync(sessionFile)) {
    return null;
  }
  const [headerLine = ""] = readFileSync(sessionFile, "utf8").split("\n", 1);
  let header: unknown;
  try {
    header = JSON.parse(headerLine);
  } catch {
    return null;
  }
  if (typeof header !== "object" || header === null || !("cwd" in header)) {
    return null;
  }
  const { type, cwd } = header as { type?: unknown; cwd?: unknown };
  if (type !== "session" || typeof cwd !== "string" || !cwd || existsSync(cwd)) {
    return null;
  }
  return cwd;
}

export class FakePiSession implements PiRuntimeSession {
  readonly environment: Record<string, string>;
  readonly prompts: Array<{ message: string; imageCount: number }> = [];
  readonly steerCalls: Array<{ message: string; imageCount: number }> = [];
  steerError: Error | null = null;
  readonly controlRequests: string[] = [];
  clearQueueError: Error | null = null;
  clearQueueCompletion: Promise<void> | null = null;
  readonly compactRequests: Array<{ customInstructions?: string }> = [];
  readonly setAutoCompactionRequests: boolean[] = [];
  readonly subagentSubscriptionRequests: FakePiSubagentSubscriptionLevel[] = [];
  readonly subagentMessageRequests: FakePiSubagentMessagesSelector[] = [];
  readonly setModelRequests: Array<{ provider: string; modelId: string }> = [];
  readonly setThinkingLevelRequests: string[] = [];
  readonly treeNavigationRequests: string[] = [];
  readonly handoffRequests: Array<{ customInstructions?: string }> = [];
  readonly sessionNameRequests: string[] = [];
  readonly rawFrames: Array<object & { type: string }> = [];
  // Every user entry in the session file, including rewound and compacted ones.
  treeUserEntries: FakePiUserEntry[] = [];
  // Native user entries paired with the complete active-branch history.
  historyUserEntries: FakePiUserEntry[] = [];
  abortRequested = false;
  closeCalls = 0;
  closeOutcome: "unfinished" | "completed" | "stopped" = "unfinished";
  readonly canceledExtensionUiRequests: string[] = [];
  readonly extensionUiResponses: Array<{
    id: string;
    response: { value?: string; confirmed?: boolean; cancelled?: boolean };
  }> = [];
  setModelResult: PiModel | null = null;
  models: PiModel[] = [];
  messages: PiAgentMessage[] = [];
  getHistoryError: Error | null = null;
  stats: PiSessionStats = {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
  commands: PiRpcSlashCommand[] = [];
  subagents: FakePiSubagentSnapshot[] = [];
  subagentSubscriptionError: Error | null = null;
  setSessionNameError: Error | null = null;
  compactError: Error | null = null;
  compactCompletion: Promise<void> | null = null;
  emitCompactEnd = true;
  getStateError: Error | null = null;
  getSessionStatsError: Error | null = null;
  promptAck: PiPromptAck = {};
  branchResponse: { text?: string; cancelled?: boolean } = { text: "" };
  readonly branchRequests: string[] = [];
  state: PiSessionState;

  private readonly subscribers = new Set<(event: PiRuntimeEvent) => void>();
  private readonly subagentMessageResults = new Map<string, FakePiSubagentMessagesResult[]>();
  private nextHeldPrompt: HeldPrompt | null = null;
  private activeHeldPrompt: HeldPrompt | null = null;

  constructor(
    launch: PiRuntimeLaunch,
    private readonly removedModels: ReadonlySet<string> = new Set(),
  ) {
    this.environment = launch.env ?? {};
    this.state = {
      model: null,
      thinkingLevel: "medium",
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: true,
      sessionFile: launch.session ?? "/tmp/pi-session",
      sessionId: "pi-session-1",
      messageCount: 0,
      pendingMessageCount: 0,
    };
  }

  onEvent(callback: (event: PiRuntimeEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async prompt(
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<PiPromptAck> {
    this.prompts.push({ message, imageCount: images?.length ?? 0 });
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
    this.handleTreeNavigationCommand(message);
    this.handleEntryCaptureCommand(message);
    return this.promptAck;
  }

  holdNextPrompt(): void {
    if (this.nextHeldPrompt || this.activeHeldPrompt) {
      throw new Error("FakePi already has a held prompt");
    }
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    this.nextHeldPrompt = { promise, resolve, reject };
  }

  /** Pi answers a prompt only after extension preflight; this ends that wait. */
  async answerHeldPrompt(): Promise<void> {
    const heldPrompt = this.activeHeldPrompt ?? this.nextHeldPrompt;
    if (!heldPrompt) {
      throw new Error("FakePi has no held prompt");
    }
    heldPrompt.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async failHeldPrompt(error: Error): Promise<void> {
    const heldPrompt = this.activeHeldPrompt ?? this.nextHeldPrompt;
    if (!heldPrompt) {
      throw new Error("FakePi has no held prompt");
    }
    heldPrompt.reject(error);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async steer(
    message: string,
    images?: Array<{ type: "image"; data: string; mimeType: string }>,
  ): Promise<void> {
    this.steerCalls.push({ message, imageCount: images?.length ?? 0 });
    if (this.steerError) {
      throw this.steerError;
    }
  }

  async clearQueue(): Promise<void> {
    this.controlRequests.push("clear_queue");
    await this.clearQueueCompletion;
    if (this.clearQueueError) {
      throw this.clearQueueError;
    }
  }

  async compact(customInstructions?: string): Promise<void> {
    this.compactRequests.push(customInstructions === undefined ? {} : { customInstructions });
    this.emit({ type: "compaction_start", reason: "manual" });
    await this.compactCompletion;
    if (this.emitCompactEnd) {
      this.emit({ type: "compaction_end", reason: "manual" });
    }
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
    this.controlRequests.push("abort");
    this.abortRequested = true;
  }

  async getState(): Promise<PiSessionState> {
    if (this.getStateError) {
      throw this.getStateError;
    }
    return this.state;
  }

  async getHistory() {
    if (this.getHistoryError) throw this.getHistoryError;
    return { messages: this.messages, userEntries: this.historyUserEntries };
  }

  async getAvailableModels(_timeoutMs?: number | null): Promise<PiModel[]> {
    return this.models;
  }

  async setModel(provider: string, modelId: string): Promise<PiModel> {
    this.setModelRequests.push({ provider, modelId });
    if (this.removedModels.has(`${provider}/${modelId}`)) {
      throw new Error(`Model not found: ${provider}/${modelId}`);
    }
    if (!this.setModelResult) {
      throw new Error("FakePi setModel requires setModelResult to be scripted");
    }
    this.state = { ...this.state, model: this.setModelResult };
    return this.setModelResult;
  }

  async setThinkingLevel(level: string): Promise<void> {
    this.setThinkingLevelRequests.push(level);
  }

  async getSessionStats(): Promise<PiSessionStats> {
    if (this.getSessionStatsError) {
      throw this.getSessionStatsError;
    }
    return this.stats;
  }

  async setSubagentSubscription(level: FakePiSubagentSubscriptionLevel): Promise<void> {
    this.subagentSubscriptionRequests.push(level);
    if (this.subagentSubscriptionError) {
      throw this.subagentSubscriptionError;
    }
  }

  async getSubagents(): Promise<FakePiSubagentSnapshot[]> {
    return this.subagents;
  }

  async getSubagentMessages(
    selector: FakePiSubagentMessagesSelector,
  ): Promise<FakePiSubagentMessagesResult> {
    this.subagentMessageRequests.push(selector);
    const key = selector.sessionFile ?? selector.subagentId;
    if (!key) {
      throw new Error("FakePi getSubagentMessages requires a selector");
    }
    const results = this.subagentMessageResults.get(key);
    const result = results?.shift();
    if (!result) {
      throw new Error(`FakePi has no subagent messages queued for ${key}`);
    }
    return result;
  }

  queueSubagentMessages(result: FakePiSubagentMessagesResult): void {
    const results = this.subagentMessageResults.get(result.sessionFile) ?? [];
    results.push(result);
    this.subagentMessageResults.set(result.sessionFile, results);
  }

  async getCommands(): Promise<PiRpcSlashCommand[]> {
    return this.commands;
  }

  sendRawFrame(frame: object & { type: string }): void {
    this.rawFrames.push(frame);
  }

  async request(command: { type: string; [key: string]: unknown }): Promise<unknown> {
    switch (command.type) {
      case "set_fast_mode": {
        if (typeof command.enabled !== "boolean") throw new Error("Expected a boolean fast mode");
        this.state = { ...this.state, fastMode: command.enabled };
        this.emit({ type: "fast_mode_changed", enabled: command.enabled });
        return {};
      }
      case "set_subagent_subscription":
        await this.setSubagentSubscription(command.level as FakePiSubagentSubscriptionLevel);
        return {};
      case "get_subagents":
        return { subagents: await this.getSubagents() };
      case "get_subagent_messages":
        return await this.getSubagentMessages({
          ...(typeof command.subagentId === "string" ? { subagentId: command.subagentId } : {}),
          ...(typeof command.sessionFile === "string" ? { sessionFile: command.sessionFile } : {}),
          ...(typeof command.fromByte === "number" ? { fromByte: command.fromByte } : {}),
        });
      case "branch": {
        const entryId = typeof command.entryId === "string" ? command.entryId : "";
        this.branchRequests.push(entryId);
        return this.branchResponse;
      }
      case "handoff":
        this.handoffRequests.push(
          typeof command.customInstructions === "string"
            ? { customInstructions: command.customInstructions }
            : {},
        );
        return {};
      case "set_session_name":
        this.sessionNameRequests.push(typeof command.name === "string" ? command.name : "");
        if (this.setSessionNameError) {
          throw this.setSessionNameError;
        }
        return {};
      default:
        throw new Error(`FakePi request does not implement ${command.type}`);
    }
  }

  respondToExtensionUiRequest(
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): void {
    this.extensionUiResponses.push({ id, response });
  }

  cancelExtensionUiRequest(id: string): void {
    this.canceledExtensionUiRequests.push(id);
    this.respondToExtensionUiRequest(id, { cancelled: true });
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    if (this.closeOutcome === "completed") this.finishTurn();
    if (this.activeHeldPrompt) {
      await this.failHeldPrompt(new Error("Pi RPC session is closed"));
    }
    this.emit({
      type: "process_exit",
      error: "Pi RPC process exited with code 0 and signal null",
      stopTimedOut: this.closeOutcome === "stopped",
    });
  }

  emit(event: PiRuntimeEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  finishAgentRun({ message, willRetry }: { message: PiAgentMessage; willRetry: boolean }): void {
    this.messages = [...this.messages, message];
    this.emit({
      type: "agent_end",
      messages: this.messages,
      willRetry,
    });
  }

  settleTurn(): void {
    this.emit({ type: "agent_settled" });
  }

  finishTurn(message: PiAgentMessage = { role: "assistant", content: [] }): void {
    this.finishAgentRun({ message, willRetry: false });
    this.settleTurn();
  }

  finishLegacyTurn(message: PiAgentMessage = { role: "assistant", content: [] }): void {
    this.messages = [...this.messages, message];
    this.emit({ type: "agent_end", messages: this.messages });
  }

  finishSubmittedUserMessage(entry: FakePiUserEntry): void {
    this.emit({
      type: "message_end",
      message: { role: "user", content: entry.text },
    });
    this.emit({
      type: "extension_ui_request",
      id: `submitted-user-${entry.id}`,
      method: "notify",
      message: `PASEO_SUBMITTED_USER_ENTRY ${JSON.stringify({ entry })}`,
    });
  }

  private handleTreeNavigationCommand(message: string): void {
    const prefix = "/paseo_tree ";
    if (!message.startsWith(prefix)) {
      return;
    }
    const payload = JSON.parse(
      Buffer.from(message.slice(prefix.length), "base64url").toString("utf8"),
    ) as { targetId?: unknown; requestId?: unknown };
    if (typeof payload.targetId !== "string" || typeof payload.requestId !== "string") {
      return;
    }
    this.treeNavigationRequests.push(payload.targetId);
    this.emitEntryCapture(undefined, "tree_navigation");
    this.emitExtensionCommandResult(payload.requestId, { ok: true, result: {} });
  }

  private handleEntryCaptureCommand(message: string): void {
    const prefix = "/paseo_capture_entries ";
    if (!message.startsWith(prefix)) {
      return;
    }
    const payload = JSON.parse(
      Buffer.from(message.slice(prefix.length), "base64url").toString("utf8"),
    ) as { requestId?: unknown; reason?: unknown };
    if (typeof payload.requestId !== "string") {
      return;
    }
    this.emitEntryCapture(
      payload.requestId,
      typeof payload.reason === "string" ? payload.reason : "command",
    );
  }

  emitEntryCapture(requestId?: string, reason = "test"): void {
    this.emit({
      type: "extension_ui_request",
      id: `capture-${requestId ?? reason}`,
      method: "notify",
      message: `PASEO_ENTRY_CAPTURE ${JSON.stringify({
        reason,
        requestId,
        treeEntries: this.treeUserEntries,
      })}`,
    });
  }

  private emitExtensionCommandResult(
    requestId: string,
    result: { ok: true; result: unknown } | { ok: false; error: string },
  ): void {
    this.emit({
      type: "extension_ui_request",
      id: `command-${requestId}`,
      method: "notify",
      message: `PASEO_COMMAND_RESULT ${JSON.stringify({ requestId, ...result })}`,
    });
  }
}
