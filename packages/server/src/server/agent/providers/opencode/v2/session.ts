import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { AgentProcessHost } from "../../../agent-process/agent-process-host.js";
import { InterruptedOutputGate } from "../../../agent-process/interrupted-output-gate.js";
import { applyProviderOptionsPatch } from "../../../option-controls.js";
import { assertChangesAreLive, validateProviderOptions } from "../../../provider-options.js";
import { isOpenCodeLocationNotFound } from "../http-error.js";
import { OpenCodeProviderOptionsSchema } from "../options.js";
import { OpenCodeBackgroundInventory } from "./background-inventory.js";
import { SessionChildren } from "./children.js";
import { SessionTurns } from "./turns.js";
import { V2Timeline } from "./timeline.js";
import { waitForLocationReady, awaitPaseoPlugin } from "./readiness.js";

import type { SessionInfo, SessionMessageInfo, TokenUsageInfo } from "@opencode/client";

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type {
  AgentMode,
  AgentPermissionResponse,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentUsageSession,
  ConversationRewindCut,
  SteerActiveTurnOptions,
  SteerResult,
} from "../../../agent-sdk-types.js";
import { RewindNotAppliedError } from "../../../agent-sdk-types.js";
import { createProviderEnv } from "../../../provider-launch-config.js";

import { toDiagnosticErrorMessage } from "../../diagnostic-utils.js";

import { runProviderTurn } from "../../provider-runner.js";

import { composeAgentSystemPrompt } from "../../../system-prompt.js";
import { raceProviderRefreshAbort } from "../../../provider-refresh-deadline.js";

import { type V2Connection } from "./runtime.js";
import { modelRef, modesFromV2 } from "./mapping.js";

import { V2_CAPABILITIES } from "./capabilities.js";
import { controls } from "./configuration.js";
import { commands } from "./commands.js";
import { createLinkedAbort } from "./abort-scope.js";
import { messages, retainParentHistory, syncTailMessages } from "./history.js";
import { SessionPermissions } from "./permissions.js";
import { SessionUsage } from "./usage.js";
import { createSessionMetricsReporter } from "../../metrics.js";
import { findLastReplyTokens, replayedTurnMetrics, sessionMetrics } from "./metrics.js";
import type { SessionMcp } from "./session-mcp.js";
import type { OpenCodeTakeover, TurnRecord } from "./takeover.js";

/** Exceeds 3x OpenCode's 15s SSE keepalive heartbeat so half-open sockets reconnect without thrashing idle streams. */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000;
const MAX_TURN_ID_CACHE_ENTRIES = 1_000;

function rememberBounded(map: Map<string, string>, key: string, value: string): void {
  map.set(key, value);
  if (map.size > MAX_TURN_ID_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export interface OpenCodeV2SessionOptions {
  connection: V2Connection;
  info: SessionInfo;
  config: AgentSessionConfig;
  logger: Logger;
  persist: boolean;
  requiresPaseoPlugin: boolean;
  /** The complete shell environment for this session and its descendants. */
  environment?: Record<string, string>;
  /** Effective provider environment for usage discovery. */
  harnessEnvironment?: Record<string, string>;
  /** MCP servers Paseo hosts for this session; the session closes them. */
  mcp?: SessionMcp;
  unbind?: () => void;
  bindChild?: (id: string) => void;
  acquire?: () => Promise<V2Connection>;
  moved?: (connection: V2Connection) => void;
  historyOnly?: boolean;
  streamIdleTimeoutMs?: number;
  /** Keeps what a later daemon needs to continue with this session. */
  processHost?: AgentProcessHost;
  /** Continue where an earlier daemon was when it ended. */
  takeover?: OpenCodeTakeover | null;
}

export class OpenCodeV2Session implements AgentSession {
  readonly provider = "opencode";
  readonly capabilities = V2_CAPABILITIES;
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly timeline: V2Timeline;
  private readonly abort = new AbortController();
  private readonly permissions: SessionPermissions;
  private readonly turns: SessionTurns;
  private readonly children: SessionChildren;
  private readonly usage: SessionUsage;
  private stream: Promise<void> | null = null;
  private streamAbort = new AbortController();
  private exited = false;
  private reconnecting: Promise<void> | null = null;
  private connectionSync: Promise<void> | null = null;
  private connectionDirty = false;
  private sync: Promise<void> = Promise.resolve();
  private dirty = false;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private history: SessionMessageInfo[] = [];
  private lastReplyTokens: TokenUsageInfo | undefined;
  private initialBackgroundSeed: SessionMessageInfo[] | null = null;
  private readonly background: OpenCodeBackgroundInventory;
  private modes: AgentMode[] = [];
  // Reconciliation runs after nearly every event; report only what changed.
  private readonly reportSessionMetrics = createSessionMetricsReporter((metrics) =>
    this.emit({ type: "session_metrics_updated", provider: "opencode", metrics }),
  );
  private connection: V2Connection;
  private info: SessionInfo;
  private readonly config: AgentSessionConfig;
  private readonly logger: Logger;
  private readonly persist: boolean;
  private readonly requiresPaseoPlugin: boolean;
  // OpenCode replaces the whole local shell environment, rather than overlaying it.
  private readonly environment: Record<string, string> | undefined;
  private readonly harnessEnvironment: Record<string, string>;
  private readonly usageSessionKey = randomUUID();
  private readonly mcp: SessionMcp | undefined;
  private readonly unbind: (() => void) | undefined;
  private readonly acquire: (() => Promise<V2Connection>) | undefined;
  private readonly moved: ((connection: V2Connection) => void) | undefined;
  private readonly historyOnly: boolean;
  private readonly streamIdleTimeoutMs: number;
  private readonly processHost: AgentProcessHost | undefined;
  private readonly takeover: OpenCodeTakeover | null;
  private readonly gate = new InterruptedOutputGate();
  private progressQueued = false;
  constructor(options: OpenCodeV2SessionOptions) {
    const { info, config, bindChild } = options;
    this.connection = options.connection;
    this.info = info;
    this.config = config;
    this.logger = options.logger;
    this.persist = options.persist;
    this.requiresPaseoPlugin = options.requiresPaseoPlugin;
    this.environment = options.environment;
    this.harnessEnvironment =
      options.harnessEnvironment ?? options.environment ?? createProviderEnv();
    this.mcp = options.mcp;
    this.timeline = new V2Timeline(true, this.mcp);
    this.unbind = options.unbind;
    this.acquire = options.acquire;
    this.moved = options.moved;
    this.historyOnly = options.historyOnly ?? false;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
    this.processHost = options.processHost;
    this.takeover = options.takeover ?? null;
    this.background = new OpenCodeBackgroundInventory({
      id: info.id,
      cwd: config.cwd,
      emit: (event) => this.emit(event),
      report: (error) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode background inventory failed",
        ),
    });
    this.permissions = new SessionPermissions(
      () => this.client,
      info.id,
      config,
      (event) => this.emit(event),
      this.mcp,
    );
    this.children = new SessionChildren({
      client: () => this.client,
      id: info.id,
      emit: (event) => this.emit(event),
      reconcilePermissions: (id) => this.permissions.reconcile(id),
      hasPendingPermissions: (id) => this.permissions.hasPendingForSession(id),
      adoptChild: async (id) => {
        bindChild?.(id);
        await this.adoptDescendant(id);
      },
      reportError: (error) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode child reconciliation failed",
        ),
    });
    this.turns = new SessionTurns({
      client: () => this.client,
      id: info.id,
      cwd: config.cwd,
      signal: this.abort.signal,
      logger: this.logger,
      sessionIdleTime: () => this.info.time.idle,
      refreshInfo: (isCurrent) => this.refreshInfo(isCurrent),
      emit: (event) => this.emit(event),
      reconcile: async () => {
        await this.reconcile();
        return { info: this.info, history: this.history };
      },
      scheduleReconcile: () => this.scheduleReconcile(),
      recordTurn: this.processHost && ((turn) => this.recordTurn(turn)),
      reportReconciliationError: (error) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode turn reconciliation failed; retrying",
        ),
      clearPermissions: async () => {
        for (const request of this.permissions.list()) {
          if (this.permissions.isQuestionOwnedBy(request.id, info.id)) continue;
          await this.permissions.respondToPermission(request.id, {
            behavior: "deny",
            message:
              "The user answered with a message instead of approving. Their message follows.",
          });
        }
      },
      hasPendingQuestion: () => this.permissions.hasPendingQuestionForSession(info.id),
    });
    this.usage = new SessionUsage({
      client: () => this.client,
      cwd: config.cwd,
      info: () => this.info,
      emit: (event) => this.emit(event),
      reportError: (error) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode context usage update failed",
        ),
    });
  }
  get id() {
    return this.info.id;
  }
  get controls() {
    return controls;
  }
  usageSession(): AgentUsageSession | null {
    if (this.closed) return null;
    const model = this.info.model
      ? `${this.info.model.providerID}/${this.info.model.id}`
      : this.config.model;
    return {
      provider: "opencode",
      model,
      env: this.harnessEnvironment,
      sessionKey: this.usageSessionKey,
    };
  }
  private get client() {
    return this.connection.client;
  }
  async initialize() {
    this.watchExit(this.connection);
    await this.configureConnection();
    const location = { directory: this.config.cwd };
    this.modes = modesFromV2((await this.client.agent.list({ location })).data);
    const initialHistory = await messages(this.client, this.id, { signal: this.abort.signal });
    if (this.takeover) await this.restore(this.takeover, initialHistory);
    else await this.timeline.messages(initialHistory, () => {});
    this.lastReplyTokens = findLastReplyTokens(initialHistory);
    this.history = retainParentHistory(initialHistory);
    this.initialBackgroundSeed = initialHistory;
    try {
      await this.startStream();
    } finally {
      this.initialBackgroundSeed = null;
    }
    await this.joinServer();
  }
  /** What OpenCode did without a daemon waits for the first subscriber. */
  private async restore({ turn, published }: OpenCodeTakeover, history: SessionMessageInfo[]) {
    if (turn) await this.turns.restore(turn);
    this.gate.endReplay(turn && { type: "turn_started", provider: "opencode", turnId: turn.id });
    await this.timeline.restore(history, published, (event) => this.emitTimeline(event));
  }
  private async joinServer() {
    if (!this.processHost || this.historyOnly) return;
    const server = this.connection.server ?? null;
    await this.processHost.join(server, { server, published: this.timeline.published() });
    this.reportProgress();
  }
  private async recordTurn(turn: TurnRecord) {
    this.processHost?.beginTurn(turn.id);
    this.processHost?.note({ turn });
    await this.processHost?.saved();
  }
  /** Follows the events it covers, so it is saved only once the daemon recorded them. */
  private reportProgress() {
    if (!this.processHost || this.progressQueued) return;
    this.progressQueued = true;
    setImmediate(() => {
      this.progressQueued = false;
      if (!this.processHost || this.closed) return;
      const turnId = this.turns.id ?? null;
      if (turnId === null) this.timeline.completeThrough(this.history);
      const isWorking =
        this.children.isWorking() || Boolean(this.background.snapshot()?.items?.length);
      this.deliver(
        this.processHost.reached(
          { published: this.timeline.published() },
          { turnId, settled: turnId === null && !isWorking },
        ),
      );
    });
  }
  private watchExit(connection: V2Connection) {
    void connection.exited.then((error) => {
      if (this.closed || this.connection !== connection) return undefined;
      this.exited = true;
      this.background.disconnect(true);
      this.streamAbort.abort(error);
      this.turns.fail(error);
      return undefined;
    });
  }
  private async configureConnection() {
    const location = { directory: this.config.cwd };
    await this.connection.bindSession(this.id, this.config.cwd);
    await waitForLocationReady({ client: this.client, location, signal: this.abort.signal });
    if (this.requiresPaseoPlugin)
      await awaitPaseoPlugin({ client: this.client, location, signal: this.abort.signal });
    if (this.historyOnly) return;
    const system = composeAgentSystemPrompt(this.config);
    if (system) {
      await this.client.session.instructions.entry.put({
        sessionID: this.id,
        key: "paseo",
        value: system,
      });
    } else {
      const entries = await this.client.session.instructions.entry.list({ sessionID: this.id });
      if (entries.some((entry) => entry.key === "paseo")) {
        await this.client.session.instructions.entry.remove({ sessionID: this.id, key: "paseo" });
      }
    }
  }
  /** Gives a descendant session the shell environment, which OpenCode does not inherit. */
  async adoptDescendant(sessionID: string) {
    if (this.closed || this.historyOnly || !this.environment) return;
    await this.client.session.environment({ sessionID, variables: this.environment });
  }
  private async startStream() {
    let ready!: () => void;
    let fail!: (error: unknown) => void;
    const first = new Promise<void>((resolve, reject) => {
      ready = resolve;
      fail = reject;
    });
    this.stream = this.consume(ready, fail);
    const startAbort = createLinkedAbort([this.abort.signal], 30_000);
    try {
      await raceProviderRefreshAbort(startAbort.signal, first);
    } finally {
      startAbort.dispose();
    }
  }
  private async reconnectIfExited() {
    if (this.closed) throw new Error("OpenCode session is closed");
    if (!this.exited) return;
    this.reconnecting ??= this.reconnect().finally(() => {
      this.reconnecting = null;
    });
    await this.reconnecting;
  }
  private async reconnect() {
    if (!this.acquire) throw new Error("OpenCode helper server exited");
    await this.stream;
    await this.connectionSync?.catch(() => undefined);
    await this.sync.catch(() => undefined);
    await this.connection
      .unbindSession(this.id, this.config.cwd)
      .catch((error: unknown) =>
        this.logger.warn({ error }, "Could not unbind the OpenCode Paseo bridge"),
      );
    const next = await this.acquire();
    if (this.closed) {
      await next.release();
      throw new Error("OpenCode session is closed");
    }
    const old = this.connection;
    this.connection = next;
    this.streamAbort = new AbortController();
    this.exited = false;
    this.watchExit(next);
    try {
      await this.configureConnection();
      await this.startStream();
    } catch (error) {
      this.connection = old;
      this.exited = true;
      this.streamAbort.abort();
      await next.release();
      throw error;
    }
    this.moved?.(next);
    await this.processHost?.leave();
    await this.joinServer();
    await old.release();
  }
  subscribe(callback: (event: AgentStreamEvent) => void) {
    this.listeners.add(callback);
    const background = this.background.snapshot();
    if (background) callback(background);
    const held = this.gate.release();
    // Reopening can adopt an execution during initialization, before its caller
    // can subscribe. Deliver that live turn so it remains visible and interruptible.
    if (this.turns.id && !held.some((event) => event.type === "turn_started"))
      callback({ type: "turn_started", provider: "opencode", turnId: this.turns.id });
    for (const event of held) callback(event);
    return () => {
      this.listeners.delete(callback);
    };
  }
  private readonly toolCallTurnIds = new Map<string, string>();
  private readonly messageTurnIds = new Map<string, string>();
  private emit(event: AgentStreamEvent) {
    this.deliver(event);
    this.reportProgress();
  }
  private deliver(event: AgentStreamEvent) {
    if (!this.gate.admit(event)) return;
    for (const listener of this.listeners) listener(event);
  }
  private resolveTimelineTurnId(event: AgentStreamEvent): string | undefined {
    if (event.type === "timeline") {
      if (event.item.type === "tool_call") {
        const existing = this.toolCallTurnIds.get(event.item.callId);
        if (existing) return existing;
        if (this.turns.id) {
          rememberBounded(this.toolCallTurnIds, event.item.callId, this.turns.id);
          return this.turns.id;
        }
        return undefined;
      }
      if (event.item.type === "assistant_message" && event.item.messageId) {
        const existing = this.messageTurnIds.get(event.item.messageId);
        if (existing) return existing;
        if (this.turns.id) {
          rememberBounded(this.messageTurnIds, event.item.messageId, this.turns.id);
          return this.turns.id;
        }
        return undefined;
      }
    }
    return this.turns.id;
  }
  private emitTimeline(event: AgentStreamEvent) {
    const turnId = this.resolveTimelineTurnId(event);
    this.emit({ ...event, ...(turnId ? { turnId } : {}) });
  }
  async *streamHistory() {
    await this.reconnectIfExited();
    const history = new V2Timeline(false, this.mcp);
    const events: AgentStreamEvent[] = [];
    const [info, list] = await Promise.all([
      // Session totals are extra; history replays without them.
      this.client.session.get({ sessionID: this.id }).catch((error: unknown) => {
        this.logger.debug({ err: error }, "OpenCode session info unavailable for history");
        return null;
      }),
      messages(this.client, this.id),
    ]);
    const turnMetrics = replayedTurnMetrics(list);
    await history.messages(
      list,
      (event) => {
        events.push(event);
      },
      (message) => {
        const metrics = turnMetrics.get(message.id);
        if (metrics) events.push({ type: "turn_completed", provider: "opencode", metrics });
      },
    );
    const metrics = info ? sessionMetrics(info, list) : [];
    if (metrics.length > 0) {
      events.push({ type: "session_metrics_updated", provider: "opencode", metrics });
    }
    yield* events;
  }
  async getRuntimeInfo() {
    await this.reconnectIfExited();
    await this.refreshInfo();
    return {
      provider: "opencode",
      sessionId: this.id,
      model: this.info.model ? `${this.info.model.providerID}/${this.info.model.id}` : null,
      modeId: this.info.agent ?? null,
      thinkingOptionId: this.info.model?.variant ?? null,
    };
  }
  private modeRevision = 0;

  // A read started before a mode switch can finish after it, especially while paging history.
  private async refreshInfo(isCurrent?: () => boolean) {
    const revision = this.modeRevision;
    const info = await this.client.session.get(
      { sessionID: this.id },
      { signal: this.abort.signal },
    );
    if (revision !== this.modeRevision || (isCurrent && !isCurrent())) return info;
    const previous = this.info.agent;
    this.info = info;
    if (info.agent && info.agent !== previous) this.publishMode(info.agent);
    return info;
  }

  async getAvailableModes() {
    return this.modes;
  }
  async getCurrentMode() {
    return this.info.agent ?? null;
  }
  async setMode(modeId: string) {
    await this.reconnectIfExited();
    await this.client.session.switchAgent({ sessionID: this.id, agent: modeId });
    this.info.agent = modeId;
    this.publishMode(modeId);
  }
  private publishMode(modeId: string) {
    this.modeRevision++;
    this.config.modeId = modeId;
    this.emit({
      type: "mode_changed",
      provider: "opencode",
      currentModeId: modeId,
      availableModes: this.modes,
    });
  }
  async setModel(model: string | null) {
    await this.reconnectIfExited();
    const location = { directory: this.config.cwd };
    const selected = model ? modelRef(model) : (await this.client.model.default({ location })).data;
    if (!selected) throw new Error("OpenCode has no default model");
    const catalog = await this.client.model.list({ location });
    const target = catalog.data.find(
      (entry) =>
        entry.enabled && entry.providerID === selected.providerID && entry.id === selected.id,
    );
    if (!target)
      throw new Error(`OpenCode model unavailable: ${selected.providerID}/${selected.id}`);
    const retainedVariant = this.config.thinkingOptionId;
    const variant =
      retainedVariant !== "default" && target.variants.some((entry) => entry.id === retainedVariant)
        ? retainedVariant
        : undefined;
    const nextModel = {
      id: selected.id,
      providerID: selected.providerID,
      ...(variant ? { variant } : {}),
    };
    await this.client.session.switchModel({ sessionID: this.id, model: nextModel });
    this.info.model = nextModel;
    this.config.model = model ?? undefined;
    this.config.thinkingOptionId = variant;
    this.emit({
      type: "thinking_option_changed",
      provider: "opencode",
      thinkingOptionId: variant ?? null,
    });
    this.emit({
      type: "model_changed",
      provider: "opencode",
      runtimeInfo: {
        provider: "opencode",
        sessionId: this.id,
        model: `${selected.providerID}/${selected.id}`,
        modeId: this.info.agent ?? null,
        thinkingOptionId: variant ?? null,
      },
    });
    return { model: `${selected.providerID}/${selected.id}` };
  }

  async setThinkingOption(variant: string | null) {
    await this.reconnectIfExited();
    const model = this.info.model;
    if (!model) throw new Error("Select an OpenCode model before changing its variant");
    const nextModel = modelRef(`${model.providerID}/${model.id}`, variant);
    await this.client.session.switchModel({ sessionID: this.id, model: nextModel });
    this.config.thinkingOptionId = nextModel.variant;
    await this.refreshInfo();
    this.emit({
      type: "thinking_option_changed",
      provider: "opencode",
      thinkingOptionId: nextModel.variant ?? null,
    });
  }
  /** The agent manager sends one apply at a time, so a failed one restores exactly what it changed. */
  async applyOptions(options: ProviderOptions): Promise<void> {
    assertChangesAreLive({
      provider: "opencode",
      patch: options,
      current: this.config.providerOptions,
      live: ["auto_accept"],
    });
    const next = validateProviderOptions(
      "opencode",
      OpenCodeProviderOptionsSchema,
      applyProviderOptionsPatch({ options: this.config.providerOptions, patch: options }),
    );
    if (!("auto_accept" in options)) return;
    const value = next?.auto_accept === true;
    const previous = this.config.providerOptions;
    this.config.providerOptions = { ...previous, auto_accept: value };
    try {
      if (value)
        for (const request of this.permissions.list())
          if (request.kind !== "question")
            await this.respondToPermission(request.id, { behavior: "allow" });
    } catch (error) {
      // A rejected apply stores nothing, so the running session keeps asking as it did.
      this.config.providerOptions = previous;
      throw error;
    }
  }
  async listCommands() {
    await this.reconnectIfExited();
    return commands(this.client, this.config.cwd);
  }
  describePersistence(): AgentPersistenceHandle {
    return {
      provider: "opencode",
      sessionId: this.id,
      nativeHandle: this.id,
      metadata: { ...this.config },
    };
  }
  run(prompt: AgentPromptInput, options?: AgentRunOptions) {
    return runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: this.startTurn.bind(this),
      subscribe: this.subscribe.bind(this),
      getSessionId: () => this.id,
      reduceFinalText: ({ current, item }) =>
        item.type === "assistant_message" ? current + item.text : current,
    });
  }
  async startTurn(prompt: AgentPromptInput, options?: AgentRunOptions) {
    await this.reconnectIfExited();
    await this.connection.bindSession(this.id, this.config.cwd);
    return this.turns.startTurn(prompt, options);
  }
  steerActiveTurn(prompt: AgentPromptInput, options: SteerActiveTurnOptions): Promise<SteerResult> {
    return this.turns.steerActiveTurn(prompt, options);
  }
  stopBackgroundWork(id: string) {
    return this.background.stopItem(id);
  }
  interrupt() {
    return this.turns.interrupt();
  }
  revertBoth(input: { messageId: string }): Promise<ConversationRewindCut> {
    return this.revert({ messageId: input.messageId, files: true });
  }
  revertConversation(input: { messageId: string }): Promise<ConversationRewindCut> {
    return this.revert({ messageId: input.messageId, files: false });
  }
  private async revert(input: {
    messageId: string;
    files: boolean;
  }): Promise<ConversationRewindCut> {
    try {
      await this.interrupt();
      await this.reconnectIfExited();
    } catch (error) {
      throw RewindNotAppliedError.from(error);
    }
    // A rejected stage or commit may still have changed the session, so its error is left unknown.
    await this.client.session.revert.stage({
      sessionID: this.id,
      messageID: input.messageId,
      files: input.files,
    });
    await this.client.session.revert.commit({ sessionID: this.id });
    return { kind: "at_target" };
  }
  getPendingPermissions() {
    return [...this.permissions.list()];
  }
  async respondToPermission(requestId: string, response: AgentPermissionResponse) {
    await this.reconnectIfExited();
    const deniesOwnRequest =
      response.behavior === "deny" && this.permissions.isOwnedBy(requestId, this.id);
    await this.permissions.respondToPermission(requestId, response);
    if (deniesOwnRequest) this.turns.requestDenied();
  }
  private async reconcileSnapshot() {
    const [, synced] = await Promise.all([
      this.refreshInfo(),
      syncTailMessages(this.client, this.id, this.history, { signal: this.abort.signal }),
    ]);
    if (this.initialBackgroundSeed && synced.startIndex < synced.history.length) {
      this.initialBackgroundSeed = [
        ...this.initialBackgroundSeed,
        ...synced.history.slice(synced.startIndex),
      ];
    }
    await this.timeline.messages(synced.history, (event) => this.emitTimeline(event), undefined, {
      startIndex: synced.startIndex,
    });
    const latestTokens = findLastReplyTokens(synced.history);
    if (latestTokens) this.lastReplyTokens = latestTokens;
    this.history = retainParentHistory(synced.history);
    this.reportSessionMetrics(sessionMetrics(this.info, this.history, this.lastReplyTokens));
    await this.permissions.reconcile(this.id);
  }
  private async reconcile() {
    this.dirty = true;
    this.sync = this.sync.catch(() => undefined).then(() => this.drainReconciliation());
    return this.sync;
  }
  private async drainReconciliation() {
    while (this.dirty && !this.closed) {
      this.dirty = false;
      await this.reconcileSnapshot();
    }
  }
  private async reconcileConnection(signal: AbortSignal) {
    await this.connection.bindSession(this.id, this.config.cwd);
    if (this.closed || signal.aborted) return;
    // Session environments are process-local. Reapply this agent's snapshot before
    // reconciling a new connection, including event-stream reconnections.
    if (this.environment)
      await this.client.session.environment({ sessionID: this.id, variables: this.environment });
    if (this.closed || signal.aborted) return;
    await this.children.restoreAdoptions();
    if (this.closed || signal.aborted) return;
    await this.reconcile();
    if (this.closed || signal.aborted) return;
    await this.children.reconcile(this.id);
    if (this.closed || signal.aborted) return;
    await this.turns.reconcile();
  }
  private scheduleConnectionReconcile(signal: AbortSignal) {
    this.connectionDirty = true;
    if (this.connectionSync) return;
    this.connectionSync = this.drainConnectionReconcile(signal).finally(() => {
      this.connectionSync = null;
    });
  }
  private async drainConnectionReconcile(signal: AbortSignal) {
    while (this.connectionDirty && !this.closed && !signal.aborted) {
      this.connectionDirty = false;
      try {
        await this.reconcileConnection(signal);
        if (this.closed || signal.aborted) return;
        this.background.start(this.client);
      } catch (error) {
        if (this.closed || signal.aborted) return;
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode reconnect reconciliation failed",
        );
      }
    }
  }
  private scheduleReconcile() {
    if (this.refreshTimer || this.closed) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.reconcile().catch((error: unknown) =>
        this.logger.warn(
          { error: toDiagnosticErrorMessage(error) },
          "OpenCode reconciliation failed",
        ),
      );
    }, 25);
  }
  private observeOwnEvent(event: import("@opencode/client").OpenCodeEvent) {
    if (event.type === "form.created" && event.data.form.sessionID === this.id) {
      this.scheduleReconcile();
      return;
    }
    if (!("sessionID" in event.data) || event.data.sessionID !== this.id) return;
    if (event.type === "session.text.started" || event.type === "session.reasoning.started") {
      if (event.type === "session.text.started" && this.turns.hasStructuredOutput) return;
      this.timeline.startPart({
        ...event.data,
        type: event.type === "session.text.started" ? "text" : "reasoning",
      });
      return;
    }
    if (event.type === "session.text.delta" || event.type === "session.reasoning.delta") {
      const isText = event.type === "session.text.delta";
      // A structured-output turn supplies its answer through a tool, so streamed
      // prose is not part of the result and must not reach the timeline.
      if (isText && this.turns.hasStructuredOutput) return;
      const streamed = this.timeline.delta({
        assistantMessageID: event.data.assistantMessageID,
        ordinal: event.data.ordinal,
        delta: event.data.delta,
        type: isText ? "text" : "reasoning",
      });
      if (streamed) this.emitTimeline(streamed);
      return;
    }
    this.permissions.observe(event);
    this.usage.observe(event);
    this.turns.observe(event);
    this.scheduleReconcile();
  }
  private async consumeAttempt(
    signal: AbortSignal,
    state: { connected: boolean },
    ready: () => void,
  ) {
    const attempt = createLinkedAbort([signal]);
    let watchdog: ReturnType<typeof setTimeout> | null = null;
    let stalled = false;
    let attemptConnected = state.connected;
    const resetWatchdog = () => {
      if (watchdog) clearTimeout(watchdog);
      if (!attemptConnected || this.closed || attempt.signal.aborted) return;
      watchdog = setTimeout(() => {
        stalled = true;
        attempt.abort(new Error("OpenCode event stream stalled"));
      }, this.streamIdleTimeoutMs);
      watchdog.unref();
    };
    if (attemptConnected) resetWatchdog();
    try {
      // Do not use session.wait (long turns hit Node's headers timeout). The live event feed has
      // no replay, so reconnect reconciles state from history.
      for await (const event of this.client.event.subscribe({
        signal: attempt.signal,
        onActivity: resetWatchdog,
      })) {
        if (this.closed || signal.aborted) return;
        if (event.type === "server.connected") {
          attemptConnected = true;
          resetWatchdog();
          await this.handleServerConnected(signal, state, ready);
        } else {
          resetWatchdog();
        }
        this.background.observe(event);
        this.children.enqueue(event);
        this.observeOwnEvent(event);
      }
      if (this.closed || signal.aborted) return;
      if (stalled) throw new Error("OpenCode event stream stalled");
      if (!state.connected) throw new Error("OpenCode event stream ended before connecting");
    } finally {
      if (watchdog) clearTimeout(watchdog);
      attempt.abort();
      attempt.dispose();
    }
  }
  private async handleServerConnected(
    signal: AbortSignal,
    state: { connected: boolean },
    ready: () => void,
  ) {
    this.timeline.resetStreams();
    this.children.resetStreams();
    if (!state.connected) {
      await this.reconcileConnection(signal);
      signal.throwIfAborted();
      const seed = this.initialBackgroundSeed ?? undefined;
      this.initialBackgroundSeed = null;
      this.background.start(this.client, seed);
      state.connected = true;
      ready();
      return;
    }
    // Run reconnect reconciliation off the SSE reader loop so bursts of events
    // never back up into @opencode/client's 4,096-event subscriber buffer.
    this.scheduleConnectionReconcile(signal);
  }
  private async consume(ready: () => void, fail: (error: unknown) => void) {
    const consumeAbort = createLinkedAbort([this.abort.signal, this.streamAbort.signal]);
    const signal = consumeAbort.signal;
    const state = { connected: false };
    try {
      while (!this.closed && !signal.aborted) {
        try {
          await this.consumeAttempt(signal, state, ready);
        } catch (error) {
          if (this.closed || signal.aborted) return;
          if (!state.connected) {
            fail(error);
            return;
          }
          this.logger.warn(
            { error: toDiagnosticErrorMessage(error) },
            "OpenCode event stream interrupted; reconciling on reconnect",
          );
        }
        if (this.closed || signal.aborted) return;
        this.background.disconnect();
        await delay(100, undefined, { signal }).catch(() => undefined);
      }
    } finally {
      consumeAbort.dispose();
    }
  }
  async canStopRuntime(): Promise<boolean> {
    if (this.closed || this.exited || this.reconnecting || this.turns.id || this.dirty)
      return false;
    const request = { signal: AbortSignal.timeout(10_000) };
    const active = await this.client.session.active(request);
    // Releasing the last lease of a server stops it, so it must not stop an autonomous
    // execution merely because it belongs to another session or location.
    if (this.connection.releaseStopsServer() && Object.keys(active).length > 0) return false;
    const family = new Map([[this.info.id, this.info]]);
    const directories = new Set<string>();
    for (const info of family.values()) {
      if (active[info.id]) return false;
      if ((await this.client.session.inbox.list({ sessionID: info.id }, request)).length)
        return false;
      directories.add(info.location.directory);
      let cursor: string | undefined;
      do {
        const page = await this.client.session.list(
          { ...(cursor ? { cursor } : { parentID: info.id }), limit: 100 },
          request,
        );
        for (const child of page.data) family.set(child.id, child);
        cursor = page.cursor.next ?? undefined;
      } while (cursor);
    }
    for (const directory of directories) {
      try {
        const shells = await this.client.shell.list({ location: { directory } }, request);
        if (shells.data.some((shell) => shell.status === "running")) return false;
      } catch (error) {
        if (!isOpenCodeLocationNotFound(error)) throw error;
      }
    }
    return !this.turns.id && !this.dirty;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
    this.turns.close();
    this.children.close();
    this.streamAbort.abort();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.background.disconnect();
    await this.stream;
    await this.connectionSync?.catch(() => undefined);
    await this.reconnecting?.catch(() => undefined);
    await this.sync.catch(() => undefined);
    await this.connection
      .unbindSession(this.id, this.config.cwd)
      .catch((error: unknown) =>
        this.logger.warn({ error }, "Could not unbind the OpenCode Paseo bridge"),
      );
    this.unbind?.();
    try {
      if (!this.persist) await this.client.session.remove({ sessionID: this.id });
    } finally {
      await this.mcp?.close();
      await this.processHost?.leave();
      await this.connection.release();
    }
    this.toolCallTurnIds.clear();
    this.messageTurnIds.clear();
    this.listeners.clear();
  }
}
