import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import pino from "pino";

import type {
  AgentPersistenceHandle,
  AgentPermissionResponse,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../../../agent-sdk-types.js";
import type { PaseoToolCatalog } from "../../../tools/types.js";
import {
  OmpAgentClient,
  OmpAgentSession,
  type OmpNoTurnScheduler,
  type OmpProviderIdleScheduler,
} from "../agent.js";
import type { OmpUsagePollScheduler } from "../usage-poller.js";
import type {
  OmpAgentMessage,
  OmpRpcSlashCommand,
  OmpRuntimeEvent,
  OmpSessionStats,
} from "../rpc-types.js";
import { FakeOmp, type FakeOmpBackgroundJob } from "./fake-omp.js";

const CWD = "/tmp/paseo-omp-agent-test";

interface OmpHistoryMessage {
  id: string;
  text: string;
}

interface OmpResumeHistory {
  user: OmpHistoryMessage;
  assistant: OmpHistoryMessage;
}

async function writeOmpHistory(history: OmpResumeHistory): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "paseo-omp-resume-"));
  const sessionFile = join(directory, "session.jsonl");
  const entries = [
    { type: "session", id: "session-root", parentId: null },
    {
      type: "message",
      id: history.user.id,
      parentId: "session-root",
      message: { role: "user", content: history.user.text },
    },
    {
      type: "message",
      id: history.assistant.id,
      parentId: history.user.id,
      message: {
        role: "assistant",
        content: [{ type: "text", text: history.assistant.text }],
        responseId: history.assistant.id,
      },
    },
  ];
  await writeFile(sessionFile, entries.map((entry) => JSON.stringify(entry)).join("\n"), "utf8");
  return sessionFile;
}

export class OmpHarness {
  private readonly omp = new FakeOmp();
  private readonly client: OmpAgentClient;
  private readonly events: AgentStreamEvent[] = [];
  private session: OmpAgentSession | null = null;

  constructor(
    options: {
      providerIdleScheduler?: OmpProviderIdleScheduler;
      noTurnScheduler?: OmpNoTurnScheduler;
      usagePollScheduler?: OmpUsagePollScheduler;
      providerIdleDeadlineMs?: number;
      runtimeEnv?: Record<string, string>;
    } = {},
  ) {
    this.client = new OmpAgentClient({
      logger: pino({ level: "silent" }),
      runtimeSettings: { env: options.runtimeEnv },
      runtime: this.omp,
      providerIdleScheduler: options.providerIdleScheduler,
      noTurnScheduler: options.noTurnScheduler,
      usagePollScheduler: options.usagePollScheduler,
      providerIdleDeadlineMs: options.providerIdleDeadlineMs,
    });
  }

  queueCommands(commands: OmpRpcSlashCommand[]): void {
    this.omp.queueCommands(commands);
  }

  failEventSubscription(error: Error): void {
    this.omp.failNextSubagentSubscription("events", error);
  }

  failEventFilter(error: Error): void {
    this.omp.queueSessionSetup((session) => {
      session.eventFilterError = error;
    });
  }

  eventFilterRequests() {
    return this.omp.latestSession().eventFilterRequests;
  }

  waitForEventFilters(count: number): Promise<void> {
    return this.omp.latestSession().waitForEventFilters(count);
  }

  async start(
    config: Partial<AgentSessionConfig> = {},
    paseoTools?: PaseoToolCatalog,
    env?: Record<string, string>,
  ): Promise<void> {
    const session = await this.client.createSession(
      { provider: "omp", cwd: CWD, ...config },
      paseoTools || env ? { paseoTools, env } : undefined,
    );
    if (!(session instanceof OmpAgentSession)) {
      throw new Error("OMP client returned a non-OMP session");
    }
    this.session = session;
    this.session.subscribe((event) => this.events.push(event));
  }

  async resume(
    history: OmpResumeHistory,
    overrides: Partial<AgentSessionConfig> = {},
  ): Promise<void> {
    const sessionFile = await writeOmpHistory(history);
    const handle: AgentPersistenceHandle = {
      provider: "omp",
      sessionId: "omp-session-1",
      nativeHandle: sessionFile,
      metadata: { cwd: CWD },
    };
    const session = await this.client.resumeSession(handle, overrides);
    if (!(session instanceof OmpAgentSession)) {
      throw new Error("OMP client returned a non-OMP session");
    }
    this.session = session;
    this.session.subscribe((event) => this.events.push(event));
  }

  launchConfiguration(): {
    cwd: string;
    protocolMode?: string;
    modeId?: string;
    session?: string;
    argv: string[];
  } {
    const launch = this.omp.recordedLaunches[0];
    if (!launch) throw new Error("OMP harness has not launched");
    return {
      cwd: launch.cwd,
      protocolMode: launch.protocolMode,
      modeId: launch.modeId,
      ...(launch.session ? { session: launch.session } : {}),
      argv: launch.argv,
    };
  }

  registeredHostTools() {
    return this.omp.latestSession().hostToolSetRequests;
  }

  capabilities() {
    return this.client.capabilities;
  }

  persistence() {
    return this.requireSession().describePersistence();
  }

  async replayHistory(handle: AgentPersistenceHandle): Promise<AgentStreamEvent[]> {
    const session = await this.client.resumeSession(handle, undefined, undefined, {
      purpose: "history",
    });
    const events: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) events.push(event);
    await session.close();
    return events;
  }

  async compact(statsAfter: OmpSessionStats, error?: Error): Promise<AgentStreamEvent[]> {
    const handler = this.requireSession().tryHandleOutOfBand("/compact");
    if (!handler) throw new Error("OMP session did not handle /compact out-of-band");
    const runtime = this.omp.latestSession();
    const sessionEventCount = this.events.length;
    const emitted: AgentStreamEvent[] = [];
    runtime.stats = statsAfter;
    runtime.compactError = error ?? null;
    await handler.run({ emit: (event) => emitted.push(event) });
    return [...emitted, ...this.events.slice(sessionEventCount)];
  }

  async runPrompt(
    input: string,
    output: string,
    providerStatesAfterEnd: Array<{ isStreaming: boolean; isCompacting: boolean }> = [],
  ): Promise<unknown> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const run = session.run(input);
    await promptStarted;
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.streamAssistantText(output);
    runtime.queueStateReports(
      providerStatesAfterEnd.map((state) => ({ ...runtime.state, ...state })),
    );
    runtime.finishTurn();
    return await run;
  }

  async runPromptWithCustomMessage(
    input: string,
    customMessage: Extract<OmpAgentMessage, { role: "custom" }>,
    output: string,
  ): Promise<unknown> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const run = session.run(input);
    await promptStarted;
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.emit({ type: "message_end", message: customMessage });
    runtime.streamAssistantText(output);
    runtime.finishTurn();
    return await run;
  }

  async startPromptWithEmptyAgentEnd(
    input: string,
    output: string,
  ): Promise<{ completion: Promise<unknown> }> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const completion = session.run(input);
    await promptStarted;
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.streamAssistantText(output);
    runtime.finishTurnWithEmptyAgentEnd();
    return { completion };
  }

  async runPromptAfterExtensionNotice(
    input: string,
    output: string,
    display?: boolean,
  ): Promise<unknown> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const run = session.run(input);
    await promptStarted;
    const runtime = this.omp.latestSession();
    const message = {
      role: "custom" as const,
      content: "extension inventory changed",
      ...(display === undefined ? {} : { display }),
    };
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.emit({ type: "message_end", message });
    runtime.finishTurn(message);
    runtime.beginTurn();
    runtime.streamAssistantText(output);
    runtime.finishTurn();
    return await run;
  }

  async startPromptUntilProviderIdle(
    input: string,
    output: string,
    providerState: { isStreaming: boolean; isCompacting: boolean },
  ): Promise<{ completion: Promise<unknown> }> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const run = session.run(input);
    await promptStarted;
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.streamAssistantText(output);
    runtime.state = { ...runtime.state, ...providerState };
    runtime.finishTurn();
    return { completion: run };
  }

  async startPromptWithNonTerminalEnd(
    input: string,
    output: string,
  ): Promise<{ completion: Promise<unknown> }> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const completion = session.run(input);
    await promptStarted;
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.streamAssistantText(output);
    runtime.state = { ...runtime.state, isStreaming: true, isCompacting: false };
    runtime.finishTurn(undefined, { isTerminal: false });
    return { completion };
  }

  async startAcceptedPrompt(input: string): Promise<{ outcome: Promise<string> }> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const outcome = session.run(input).then(
      () => "resolved",
      (error: unknown) => String(error),
    );
    await promptStarted;
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    return { outcome };
  }

  startUnansweredPrompt(input: string): Promise<unknown> {
    return this.requireSession().run(input);
  }

  async startPromptWithoutFinalResponse(input: string): Promise<{ completion: Promise<unknown> }> {
    const session = this.requireSession();
    const promptStarted = this.omp.latestSession().nextPrompt();
    const completion = session.run(input);
    await promptStarted;
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.emit({ type: "agent_end", messages: [] });
    return { completion };
  }

  waitForProviderStateChecks(count: number): Promise<void> {
    return this.omp.latestSession().waitForStateRequests(count);
  }

  reportProviderState(state: { isStreaming: boolean; isCompacting: boolean }): void {
    const runtime = this.omp.latestSession();
    runtime.state = { ...runtime.state, ...state };
  }

  failProviderStateChecks(error: Error | null): void {
    this.omp.latestSession().getStateError = error;
  }

  async runPromptAfterFalseLocalOnlyHint(input: string, output: string): Promise<unknown> {
    const session = this.requireSession();
    const runtime = this.omp.latestSession();
    runtime.promptAck = { agentInvoked: false };
    const promptStarted = runtime.nextPrompt();
    const run = session.run(input);
    await promptStarted;
    runtime.acceptPrompt(input, "user-1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    runtime.beginTurn();
    runtime.streamAssistantText(output);
    runtime.finishTurn();
    return await run;
  }

  async runPromptWithoutTurnOnNextRuntime(input: string, requestId: string): Promise<unknown> {
    const session = this.requireSession();
    this.omp.queueSessionSetup((runtime) => {
      runtime.promptAck = { requestId, agentInvoked: false };
    });
    return await session.run(input);
  }

  async runPromptWithoutTurn(input: string): Promise<unknown> {
    const session = this.requireSession();
    this.omp.latestSession().promptAck = { agentInvoked: false };
    return await session.run(input);
  }

  async startPromptWithFalseLocalOnlyResult(
    input: string,
  ): Promise<{ completed: () => boolean; completion: Promise<unknown> }> {
    const session = this.requireSession();
    const runtime = this.omp.latestSession();
    runtime.promptAck = { requestId: "prompt-local-only" };
    const promptStarted = runtime.nextPrompt();
    const completion = session.run(input);
    let isCompleted = false;
    void completion.then(
      () => {
        isCompleted = true;
        return undefined;
      },
      () => {
        isCompleted = true;
        return undefined;
      },
    );
    await promptStarted;
    await waitForImmediate();
    runtime.emit({
      type: "prompt_result",
      id: "prompt-local-only",
      agentInvoked: false,
    });
    return { completed: () => isCompleted, completion };
  }

  async runPromptRejectedBeforeAgentRuns(
    input: string,
    error: string,
    order: "result after ack" | "result before ack",
  ): Promise<unknown> {
    const session = this.requireSession();
    const runtime = this.omp.latestSession();
    runtime.promptAck = { requestId: "prompt-rejected" };
    const rejection = {
      type: "prompt_result",
      id: "prompt-rejected",
      agentInvoked: false,
      status: "error",
      sessionSettled: true,
      error: { message: error, retryable: false },
    } as const;
    const promptStarted = runtime.nextPrompt();
    const run = session.run(input);
    if (order === "result before ack") runtime.emit(rejection);
    await promptStarted;
    await waitForImmediate();
    if (order === "result after ack") runtime.emit(rejection);
    return await run;
  }

  async runPromptAfterCorrelatedTrueResult(
    input: string,
    output: string,
  ): Promise<{ completedBeforeTurn: boolean; result: unknown }> {
    const session = this.requireSession();
    const runtime = this.omp.latestSession();
    runtime.promptAck = { requestId: "prompt-invoked", agentInvoked: false };
    const promptStarted = runtime.nextPrompt();
    const run = session.run(input);
    let completed = false;
    void run.then(
      () => {
        completed = true;
        return undefined;
      },
      () => {
        completed = true;
        return undefined;
      },
    );
    await promptStarted;
    runtime.emit({
      type: "prompt_result",
      id: "prompt-invoked",
      agentInvoked: true,
    });
    await waitForImmediate();
    await waitForImmediate();
    const completedBeforeTurn = completed;
    runtime.acceptPrompt(input, "user-1");
    runtime.beginTurn();
    runtime.streamAssistantText(output);
    runtime.finishTurn();
    return { completedBeforeTurn, result: await run };
  }

  async runPromptAfterDelayedFalseLocalOnlyResult(
    input: string,
    output: string,
  ): Promise<{ completedBeforeTurn: boolean; result: unknown }> {
    const session = this.requireSession();
    const runtime = this.omp.latestSession();
    runtime.promptAck = { requestId: "prompt-1" };
    const promptStarted = runtime.nextPrompt();
    const run = session.run(input);
    let completed = false;
    void run.then(
      () => {
        completed = true;
        return undefined;
      },
      () => {
        completed = true;
        return undefined;
      },
    );
    await promptStarted;
    await waitForImmediate();
    runtime.emit({
      type: "prompt_result",
      id: "prompt-1",
      agentInvoked: false,
    });
    await waitForImmediate();
    const completedBeforeTurn = completed;
    runtime.acceptPrompt(input, "user-1");
    runtime.beginTurn();
    runtime.streamAssistantText(output);
    runtime.finishTurn();
    return { completedBeforeTurn, result: await run };
  }

  async runAutonomousTurn(output: string): Promise<void> {
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.streamAssistantText(output);
    runtime.finishTurn();
    await waitForImmediate();
  }

  timeline(): AgentTimelineItem[] {
    return this.events.flatMap((event) => (event.type === "timeline" ? [event.item] : []));
  }

  eventTypes(): AgentStreamEvent["type"][] {
    return this.events.map((event) => event.type);
  }

  turnStartIds(): Array<string | undefined> {
    return this.events.flatMap((event) => (event.type === "turn_started" ? [event.turnId] : []));
  }

  acceptFastOnNextRuntime(): void {
    this.omp.queueSessionSetup((runtime) => {
      runtime.fastModeResult = { enabled: true, active: true };
    });
  }

  optionsChanges(): Record<string, unknown>[] {
    return this.events.flatMap((event) => (event.type === "options_changed" ? [event.patch] : []));
  }

  async history(): Promise<AgentTimelineItem[]> {
    const items: AgentTimelineItem[] = [];
    for await (const event of this.requireSession().streamHistory()) {
      if (event.type === "timeline") items.push(event.item);
    }
    return items;
  }

  completedTurnCount(): number {
    return this.events.filter((event) => event.type === "turn_completed").length;
  }

  usageUpdates() {
    return this.events.flatMap((event) => (event.type === "usage_updated" ? [event.usage] : []));
  }

  requestToolApproval(input: {
    id: string;
    tool: "bash" | "edit" | "write";
    detail: string;
  }): void {
    this.omp.latestSession().requestToolApproval(input);
  }

  emit(event: OmpRuntimeEvent): void {
    this.omp.latestSession().emit(event);
  }

  pendingPermissions() {
    return this.requireSession().getPendingPermissions();
  }

  async respondToPermission(id: string, response: AgentPermissionResponse): Promise<void> {
    await this.requireSession().respondToPermission(id, response);
  }

  extensionUiResponses() {
    return this.omp.latestSession().extensionUiResponses;
  }

  async availableModes() {
    return await this.requireSession().getAvailableModes();
  }

  async commands() {
    return await this.requireSession().listCommands();
  }

  async setMode(modeId: string) {
    return await this.requireSession().setMode(modeId);
  }

  currentMode() {
    return this.requireSession().getCurrentMode();
  }

  runtimeLaunches() {
    return this.omp.recordedLaunches;
  }

  runtimeSessions() {
    return this.omp.allSessions();
  }

  // Starts a turn whose model loop stops while these jobs run, so the turn waits on them.
  async startTurnWaitingOnJobs(input: string, jobs: FakeOmpBackgroundJob[]): Promise<void> {
    await this.requireStartTurn(input);
    const runtime = this.omp.latestSession();
    runtime.beginTurn();
    runtime.acceptPrompt(input, "user-1");
    runtime.streamAssistantText("Started the background job.");
    runtime.pauseForBackgroundJobs(jobs);
    await waitForImmediate();
  }

  publishBackgroundJobs(jobs: FakeOmpBackgroundJob[]): void {
    this.omp.latestSession().publishBackgroundJobs(jobs);
  }

  stopBackgroundWork(id: string): Promise<void> {
    return this.requireSession().stopBackgroundWork(id);
  }

  backgroundWorkUpdates() {
    return this.events.flatMap((event) => (event.type === "background_work" ? [event.items] : []));
  }

  processExit(error: string): void {
    this.omp.latestSession().emit({ type: "process_exit", error });
  }

  failNextStart(error: Error): void {
    this.omp.failNextStart(error);
  }

  turnFailures(): string[] {
    return this.events.flatMap((event) => (event.type === "turn_failed" ? [event.error] : []));
  }

  threadStartedSessionIds(): string[] {
    return this.events.flatMap((event) =>
      event.type === "thread_started" ? [event.sessionId] : [],
    );
  }

  async rewind(messageId: string, restoredPrompt: string): Promise<void> {
    this.omp.latestSession().branchResponse = { text: restoredPrompt };
    await this.requireSession().revertConversation({ messageId });
  }

  branchRequests(): string[] {
    return this.omp.latestSession().branchRequests;
  }

  async interruptActiveTurn(message: string): Promise<void> {
    await this.requireSession().startTurn(message);
    await this.requireSession().interrupt();
  }

  async requireStartTurn(message: string): Promise<void> {
    const promptStarted = this.omp.latestSession().nextPrompt();
    await this.requireSession().startTurn(message);
    await promptStarted;
  }

  async startTurn(message: string): Promise<void> {
    await this.requireSession().startTurn(message);
    await waitForImmediate();
  }

  startTurnDetached(message: string) {
    return this.requireSession().startTurn(message);
  }

  async interrupt(): Promise<void> {
    await this.requireSession().interrupt();
  }

  wasAborted(): boolean {
    return this.omp.latestSession().abortRequested;
  }

  runtime() {
    return this.omp.latestSession();
  }

  runningToolCallIds(): string[] {
    const statusByCall = new Map<string, string>();
    for (const item of this.timeline()) {
      if (item.type === "tool_call") {
        statusByCall.set(item.callId, item.status);
      }
    }
    return [...statusByCall.entries()]
      .filter(([, status]) => status === "running")
      .map(([callId]) => callId);
  }

  // `status` is optional on the upsert event — an upsert may report only model or usage. OMP
  // always sets one, so this stays a plain string for assertions.
  subagentUpserts(): Array<{ id: string; status: string | undefined }> {
    return this.events.flatMap((event) =>
      event.type === "provider_subagent" && event.event.type === "upsert"
        ? [{ id: event.event.id, status: event.event.status }]
        : [],
    );
  }

  canceledTurnCount(): number {
    return this.events.filter((event) => event.type === "turn_canceled").length;
  }

  usageSession() {
    return this.requireSession().usageSession();
  }

  async close(): Promise<void> {
    await this.requireSession().close();
    await waitForImmediate();
  }

  isClosed(): boolean {
    return this.omp.latestSession().closed;
  }

  async waitForSubscriptionFallback(): Promise<string[]> {
    const runtime = this.omp.latestSession();
    await runtime.waitForSubagentSubscriptions(2);
    return runtime.subagentSubscriptionRequests;
  }

  private requireSession(): OmpAgentSession {
    if (!this.session) throw new Error("OMP harness has not started");
    return this.session;
  }
}
