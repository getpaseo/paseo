import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager } from "../agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { ensureAgentLoaded } from "../agent-loading.js";
import { AgentTurnBusyError, startAgentRun } from "../agent-prompt.js";
import { buildProviderRegistry } from "../provider-registry.js";
import {
  createStoredAgentTimeline,
  TimelineRewindSegmentBoundaryError,
} from "../timeline/index.js";
import { openTestTimelineDatabase, readAllTimelineRows } from "../timeline/testing.js";
import type {
  AgentClient,
  AgentPermissionResponse,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentProvider,
  AgentRunOptions,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  ConversationRewindResult,
} from "../agent-sdk-types.js";
import { renderProviderPromptText } from "./index.js";

const BASE_CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: true,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: true,
  supportsRewindBoth: false,
} as const;

class FakeSession implements AgentSession {
  readonly id: string;
  readonly provider: AgentProvider;
  readonly capabilities = BASE_CAPABILITIES;
  readonly receivedPrompts: Array<{ prompt: AgentPromptInput; options?: AgentRunOptions }> = [];
  readonly fileRewindCalls: string[] = [];
  readonly permissionResponses: Array<{ requestId: string; response: AgentPermissionResponse }> =
    [];
  interruptCalls = 0;
  closed = false;
  private listeners = new Set<(event: AgentStreamEvent) => void>();
  private persistence: AgentPersistenceHandle | null;
  private turnCount = 0;
  private readonly onStartTurn?: (
    session: FakeSession,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ) => Promise<void> | void;
  private readonly onClose?: () => Promise<void> | void;
  private readonly holdsTurns: () => boolean;
  private heldTurnId: string | null = null;
  private readonly persistAfterFirstTurn: boolean;
  private readonly echoBeforeStartResolves: boolean;

  constructor(params: {
    id: string;
    provider: AgentProvider;
    initialPersistence: AgentPersistenceHandle | null;
    persistAfterFirstTurn?: boolean;
    echoBeforeStartResolves?: boolean;
    onStartTurn?: (
      session: FakeSession,
      prompt: AgentPromptInput,
      options?: AgentRunOptions,
    ) => Promise<void> | void;
    onClose?: () => Promise<void> | void;
    /** A turn started while this is true runs until it is interrupted. */
    holdsTurns?: () => boolean;
  }) {
    this.id = params.id;
    this.provider = params.provider;
    this.persistence = params.initialPersistence;
    this.persistAfterFirstTurn = params.persistAfterFirstTurn ?? false;
    this.echoBeforeStartResolves = params.echoBeforeStartResolves ?? false;
    this.onStartTurn = params.onStartTurn;
    this.onClose = params.onClose;
    this.holdsTurns = params.holdsTurns ?? (() => false);
  }

  emit(event: AgentStreamEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  subscribe(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    this.receivedPrompts.push({ prompt, options });
    if (this.onStartTurn) {
      await this.onStartTurn(this, prompt, options);
    }
    this.turnCount += 1;
    const turnId = `${this.provider}-turn-${this.turnCount}`;
    const providerMessageId = `${this.provider}-msg-${this.turnCount}`;
    if (this.persistAfterFirstTurn && !this.persistence) {
      this.persistence = { provider: this.provider, sessionId: `${this.provider}-late-${this.id}` };
    }
    const rendered = renderProviderPromptText(prompt);
    const emitTurn = () => {
      if (options?.clientMessageId) {
        this.emit({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "user_message",
            text: rendered,
            messageId: providerMessageId,
            clientMessageId: options.clientMessageId,
          },
        });
      }
      if (this.holdsTurns()) {
        this.heldTurnId = turnId;
        return;
      }
      this.emit({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: {
          type: "assistant_message",
          text: `${this.provider} reply ${this.turnCount}`,
        },
      });
      this.emit({
        type: "turn_completed",
        provider: this.provider,
        turnId,
      });
    };

    if (this.echoBeforeStartResolves) {
      emitTurn();
    } else {
      queueMicrotask(emitTurn);
    }
    return { turnId };
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    await this.startTurn(prompt, options);
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  async *stream(): AsyncGenerator<AgentStreamEvent> {}
  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async revertConversation(): Promise<ConversationRewindResult> {
    return { kind: "after", retainedMessageId: null };
  }

  async revertFiles(input: { messageId: string }): Promise<void> {
    this.fileRewindCalls.push(input.messageId);
  }

  async interrupt(): Promise<void> {
    this.interruptCalls += 1;
    const turnId = this.heldTurnId;
    if (!turnId) return;
    this.heldTurnId = null;
    this.emit({ type: "turn_canceled", provider: this.provider, turnId, reason: "interrupted" });
  }
  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    this.permissionResponses.push({ requestId, response });
    this.emit({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: response,
    });
  }
  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return null;
  }
  async setMode() {}
  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.persistence?.sessionId ?? null,
      model: `${this.provider}-model`,
    };
  }
  describePersistence(): AgentPersistenceHandle | null {
    return this.persistence;
  }
  async close(): Promise<void> {
    if (this.onClose) {
      await this.onClose();
    }
    this.closed = true;
  }
}

class FakeClient implements AgentClient {
  readonly capabilities = BASE_CAPABILITIES;
  readonly createdSessions: FakeSession[] = [];
  resumeCalls = 0;
  available = true;
  failNextCreate: Error | null = null;
  initialPersistenceNull = false;
  persistAfterFirstTurn = false;
  echoBeforeStartResolves = false;
  holdTurns = false;
  readonly archivedHandles: AgentPersistenceHandle[] = [];
  readonly unarchivedHandles: AgentPersistenceHandle[] = [];
  failUnarchiveSessionIds = new Set<string>();
  onStartTurn?: (
    session: FakeSession,
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ) => Promise<void> | void;
  onClose?: () => Promise<void> | void;

  constructor(readonly provider: AgentProvider) {}

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async createSession(_config: AgentSessionConfig): Promise<AgentSession> {
    if (this.failNextCreate) {
      const error = this.failNextCreate;
      this.failNextCreate = null;
      throw error;
    }
    const id = `${this.provider}-sess-${this.createdSessions.length + 1}`;
    const session = new FakeSession({
      id,
      provider: this.provider,
      initialPersistence: this.initialPersistenceNull
        ? null
        : { provider: this.provider, sessionId: id },
      persistAfterFirstTurn: this.persistAfterFirstTurn,
      echoBeforeStartResolves: this.echoBeforeStartResolves,
      onStartTurn: (activeSession, prompt, options) =>
        this.onStartTurn?.(activeSession, prompt, options),
      onClose: () => this.onClose?.(),
      holdsTurns: () => this.holdTurns,
    });
    this.createdSessions.push(session);
    return session;
  }

  async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    this.archivedHandles.push(handle);
  }

  async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    if (this.failUnarchiveSessionIds.has(handle.sessionId)) {
      throw new Error(`native session ${handle.sessionId} is gone`);
    }
    this.unarchivedHandles.push(handle);
  }

  async resumeSession(handle: AgentPersistenceHandle): Promise<AgentSession> {
    this.resumeCalls += 1;
    const session = new FakeSession({
      id: handle.sessionId,
      provider: this.provider,
      initialPersistence: handle,
      onStartTurn: this.onStartTurn,
    });
    this.createdSessions.push(session);
    return session;
  }
}

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), "paseo-switch-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-cwd-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const logger = createTestLogger();
  const db = openTestTimelineDatabase();
  const timeline = createStoredAgentTimeline(db);
  const storage = new AgentStorage(dir, logger);
  const claude = new FakeClient("claude");
  const codex = new FakeClient("codex");
  const pi = new FakeClient("pi");
  const definitions = buildProviderRegistry(logger);
  /** Every lifecycle hook that ran, in order. */
  const hooks: string[] = [];
  /** A manager over the same saved chats, as after a daemon restart. */
  const openManager = () =>
    new AgentManager({
      logger,
      registry: storage,
      timeline,
      clients: { claude, codex, pi },
      providerDefinitions: {
        claude: definitions.claude,
        codex: definitions.codex,
        pi: definitions.pi,
      },
      pluginLifecycle: {
        wait: async () => {},
        emit: (name) => void hooks.push(name),
        before: async (name, request) => {
          hooks.push(name);
          return request;
        },
      },
    });
  const manager = openManager();
  onTestFinished(async () => {
    await manager.flush().catch(() => undefined);
    await timeline.close().catch(() => undefined);
  });
  return { cwd, logger, timeline, storage, claude, codex, pi, manager, openManager, hooks };
}

async function runAndWaitIdle(
  manager: AgentManager,
  agentId: string,
  prompt: AgentPromptInput,
  clientMessageId: string,
): Promise<void> {
  const logger = createTestLogger();
  const idle = new Promise<void>((resolve) => {
    const unsub = manager.subscribe(
      (event) => {
        if (event.type === "agent_state" && event.agent.lifecycle === "idle") {
          unsub();
          resolve();
        }
      },
      { agentId, replayState: false },
    );
  });
  const dispatch = await startAgentRun(manager, agentId, prompt, logger, {
    runOptions: { clientMessageId },
  });
  if (dispatch.disposition === "turn_started") {
    await dispatch.started;
  }
  await idle;
  await manager.flush();
}

/** Start a turn the provider keeps running until something interrupts it. */
async function startHeldTurn(
  manager: AgentManager,
  client: FakeClient,
  agentId: string,
): Promise<FakeSession> {
  client.holdTurns = true;
  const dispatch = await startAgentRun(manager, agentId, "Long turn", createTestLogger(), {
    runOptions: { clientMessageId: "msg-held" },
  });
  if (dispatch.disposition === "turn_started") await dispatch.started;
  return client.createdSessions.at(-1)!;
}

function deliveredPrompts(client: FakeClient): string[] {
  return client.createdSessions.flatMap((session) =>
    session.receivedPrompts.map(({ prompt }) => renderProviderPromptText(prompt)),
  );
}

describe("AgentManager provider switching", () => {
  it("switches a live agent to a provider with null initial persistence, preserves history, keeps <chat-history-summary> out of item.text, and tracks previousSessions", async () => {
    const { cwd, manager, storage, timeline, claude, codex } = createHarness();
    // Simulate Codex/Claude returning persistence: null until turn 1 runs
    codex.initialPersistenceNull = true;
    codex.persistAfterFirstTurn = true;

    const agentId = randomUUID();
    const created = await manager.createAgent(
      { provider: "claude", cwd, title: "Auth refactor" },
      agentId,
      { workspaceId: "ws-1", labels: { team: "core" }, metadata: { ticket: "P-1" } },
    );
    await runAndWaitIdle(manager, created.id, "Analyze auth.ts", "msg-c1");

    const switched = await manager.switchAgentProvider(created.id, {
      toProvider: "codex",
      model: "gpt-5.4",
    });

    expect(switched.id).toBe(agentId);
    expect(switched.provider).toBe("codex");
    expect(switched.workspaceId).toBe("ws-1");
    expect(switched.labels).toEqual({ team: "core" });
    expect(switched.metadata).toEqual({ ticket: "P-1" });
    expect(claude.createdSessions[0]!.closed).toBe(true);

    // Marker persisted with toSessionId: null (since codex had null persistence before turn 1)
    const rowsBeforeTurn1 = await readAllTimelineRows(timeline, { agentId });
    const marker = rowsBeforeTurn1.find((r) => r.item.type === "provider_switch");
    expect(marker?.item).toMatchObject({
      type: "provider_switch",
      fromProvider: "claude",
      toProvider: "codex",
      fromSessionId: "claude-sess-1",
      toSessionId: null,
    });

    await runAndWaitIdle(manager, agentId, "Now rewrite it cleanly", "msg-sw1");

    // Codex received the handoff attachment + user prompt
    const codexPrompt1 = codex.createdSessions[0]!.receivedPrompts[0]!.prompt;
    expect(renderProviderPromptText(codexPrompt1)).toContain("<chat-history-summary>");
    expect(renderProviderPromptText(codexPrompt1)).toContain("Analyze auth.ts");

    // Stored timeline rows: earlier rows keep provider "claude", switch prompt keeps clean item.text!
    const allRows = await readAllTimelineRows(timeline, { agentId });
    const claudePrompt = allRows.find(
      (r) => r.item.type === "user_message" && r.item.messageId === "msg-c1",
    );
    const codexPrompt = allRows.find(
      (r) => r.item.type === "user_message" && r.item.messageId === "msg-sw1",
    );
    expect(claudePrompt?.provider).toBe("claude");
    expect(codexPrompt?.provider).toBe("codex");
    expect(codexPrompt?.item).toMatchObject({
      type: "user_message",
      text: "Now rewrite it cleanly",
    });
    expect(codexPrompt?.item.type === "user_message" ? codexPrompt.item.text : "").not.toContain(
      "<chat-history-summary>",
    );
    expect(codexPrompt?.providerPromptText).toContain("<chat-history-summary>");

    // previousSessions tracks Claude's handle: resume lookup ignores it, import lookup finds it
    const stored = await storage.get(agentId);
    expect(stored?.provider).toBe("codex");
    expect(stored?.previousSessions).toEqual([
      expect.objectContaining({ provider: "claude", sessionId: "claude-sess-1" }),
    ]);
    const foundForResume = await storage.listByProviderSession("claude", "claude-sess-1");
    expect(foundForResume).toEqual([]);
    const foundForImport = await storage.listByProviderSession("claude", "claude-sess-1", {
      includePreviousSessions: true,
    });
    expect(foundForImport.map((r) => r.id)).toEqual([agentId]);
  });

  it("archives and restores every native session the chat used, not only the current one", async () => {
    const { cwd, manager, claude, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "First", "msg-1");
    await manager.switchAgentProvider(created.id, {
      toProvider: "codex",
    });
    await runAndWaitIdle(manager, created.id, "Second", "msg-2");
    await manager.switchAgentProvider(created.id, {
      toProvider: "claude",
    });
    await runAndWaitIdle(manager, created.id, "Third", "msg-3");

    await manager.archiveAgent(created.id);

    expect(claude.archivedHandles.map((handle) => handle.sessionId).sort()).toEqual([
      "claude-sess-1",
      "claude-sess-2",
    ]);
    expect(codex.archivedHandles.map((handle) => handle.sessionId)).toEqual(["codex-sess-1"]);

    await manager.unarchiveSnapshot(created.id);

    expect(claude.unarchivedHandles.map((handle) => handle.sessionId).sort()).toEqual([
      "claude-sess-1",
      "claude-sess-2",
    ]);
    expect(codex.unarchivedHandles.map((handle) => handle.sessionId)).toEqual(["codex-sess-1"]);
  });

  it("restores the chat when a previous native session can no longer be restored", async () => {
    const { cwd, manager, storage, claude, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "First", "msg-1");
    await manager.switchAgentProvider(created.id, {
      toProvider: "codex",
    });
    await runAndWaitIdle(manager, created.id, "Second", "msg-2");
    await manager.archiveAgent(created.id);
    expect((await storage.get(created.id))?.archivedAt).toEqual(expect.any(String));
    claude.failUnarchiveSessionIds.add("claude-sess-1");

    await manager.unarchiveSnapshot(created.id);

    expect(codex.unarchivedHandles.map((handle) => handle.sessionId)).toEqual(["codex-sess-1"]);
    expect(await storage.get(created.id)).toMatchObject({ archivedAt: null });
  });

  it("keeps the original session live and leaves no switch marker when target creation fails", async () => {
    const { cwd, manager, timeline, claude, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "Hello", "msg-1");

    codex.failNextCreate = new Error("codex CLI failed to start");
    await expect(
      manager.switchAgentProvider(created.id, {
        toProvider: "codex",
      }),
    ).rejects.toThrow("codex CLI failed to start");

    // Claude session is still live and usable, and no marker or open switch intent exists
    expect(manager.getAgent(created.id)?.provider).toBe("claude");
    expect(claude.createdSessions[0]!.closed).toBe(false);
    expect((await timeline.describe({ agentId: created.id }))?.providerSwitch).toBeNull();
    expect((await timeline.describe({ agentId: created.id }))?.activeSegmentStartSeq).toBe(0);

    await runAndWaitIdle(manager, created.id, "Still on Claude", "msg-3");
    expect(claude.createdSessions[0]!.receivedPrompts).toHaveLength(2);
  });

  it("switches a chat with tool preapprovals to a provider that has none of its own, and keeps them", async () => {
    const { cwd, manager, pi } = createHarness();
    const mcpServers = { hub: { type: "http" as const, url: "https://hub.test/mcp" } };
    const toolPolicy = { preapproved: [{ kind: "mcp" as const, server: "hub", tool: "reply" }] };
    const created = await manager.createAgent(
      { provider: "claude", cwd, mcpServers, toolPolicy },
      randomUUID(),
      {},
    );
    await runAndWaitIdle(manager, created.id, "On Claude", "msg-1");

    const switched = await manager.switchAgentProvider(created.id, {
      toProvider: "pi",
    });

    expect(switched.provider).toBe("pi");
    expect(pi.createdSessions).toHaveLength(1);
    expect(manager.getAgent(created.id)?.config.toolPolicy).toEqual(toolPolicy);
  });

  it("switches a closed agent directly from SQLite history without booting the old provider", async () => {
    const { cwd, manager, claude, codex } = createHarness();
    const created = await manager.createAgent(
      { provider: "claude", cwd, providerOptions: { fast_mode: true } },
      randomUUID(),
      {},
    );
    await runAndWaitIdle(manager, created.id, "Stored turn", "msg-1");
    await manager.closeAgent(created.id);
    expect(manager.getAgent(created.id)).toBeNull();

    const switched = await manager.switchAgentProvider(created.id, {
      toProvider: "codex",
      providerOptions: { plan_mode: false },
    });

    expect(switched.provider).toBe("codex");
    expect(manager.getAgent(created.id)?.config.providerOptions).toEqual({ plan_mode: false });
    expect(claude.resumeCalls).toBe(0);
    expect(codex.createdSessions).toHaveLength(1);
    await runAndWaitIdle(manager, created.id, "Continue on Codex", "msg-2");
    const delivered = codex.createdSessions[0]!.receivedPrompts[0]!.prompt;
    expect(renderProviderPromptText(delivered)).toContain("Stored turn");
  });

  it("heals crash recovery for marker_committed with null targetPersistence through ensureAgentLoaded and re-injects context on turn 1", async () => {
    const { cwd, manager, storage, timeline, logger, codex } = createHarness();
    codex.initialPersistenceNull = true;

    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "Before crash", "msg-1");
    await manager.closeAgent(created.id);

    // Simulate a crash right after commitProviderSwitch (marker_committed) before StoredAgentRecord updated!
    const intent = await timeline.beginProviderSwitch(
      { agentId: created.id },
      {
        messageId: "msg-crash-sw",
        fromProvider: "claude",
        fromPersistence: { provider: "claude", sessionId: "claude-sess-1" },
        fromModel: "claude-model",
        toProvider: "codex",
        toConfig: { model: "gpt-5.4", modeId: "auto" },
        targetPersistence: null,
        context: { includedItems: 2, truncated: false, charCount: 80, budgetChars: 100_000 },
      },
    );
    await timeline.commitProviderSwitch({ agentId: created.id }, intent.id, {
      markerEntry: {
        provider: "codex",
        item: {
          type: "provider_switch",
          fromProvider: "claude",
          toProvider: "codex",
          fromModel: "claude-model",
          toModel: "gpt-5.4",
          fromSessionId: "claude-sess-1",
          toSessionId: null,
          context: { includedItems: 2, truncated: false, charCount: 80, budgetChars: 100_000 },
        },
      },
      targetPersistence: null,
    });

    // StoredAgentRecord on disk is still stale (points to claude with claude persistence & runtimeInfo)
    const staleRecord = await storage.get(created.id);
    expect(staleRecord?.provider).toBe("claude");

    // ensureAgentLoaded reconciles the committed switch and opens Codex cleanly via createAgentFromRecord
    const loaded = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(loaded.provider).toBe("codex");
    expect((await timeline.describe({ agentId: created.id }))?.providerSwitch).toBeNull();

    const repairedRecord = await storage.get(created.id);
    expect(repairedRecord?.provider).toBe("codex");
    expect(repairedRecord?.previousSessions).toEqual([
      expect.objectContaining({ provider: "claude", sessionId: "claude-sess-1" }),
    ]);

    // First prompt sent after crash recovery automatically receives fresh pre-switch context!
    await runAndWaitIdle(manager, created.id, "First prompt after recovery", "msg-after-crash");
    const delivered = renderProviderPromptText(
      codex.createdSessions[0]!.receivedPrompts[0]!.prompt,
    );
    expect(delivered).toContain("<chat-history-summary>");
    expect(delivered).toContain("Before crash");
    expect(delivered).toContain("First prompt after recovery");

    // Second prompt in the same segment does NOT double-inject context
    await runAndWaitIdle(manager, created.id, "Second prompt", "msg-after-crash-2");
    const delivered2 = renderProviderPromptText(
      codex.createdSessions[0]!.receivedPrompts[1]!.prompt,
    );
    expect(delivered2).not.toContain("<chat-history-summary>");
  });

  it("re-injects fresh pre-switch context after rewinding turn 1 and after a rejected turn 1, and prevents <chat-history-summary> leak on early echo race", async () => {
    const { cwd, manager, timeline, codex } = createHarness();
    // Simulate early echo race (provider echoes user_message before startTurn resolves!)
    codex.echoBeforeStartResolves = true;

    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "Claude context turn", "msg-c1");

    let failFirstCodexTurn = true;
    codex.onStartTurn = () => {
      if (failFirstCodexTurn) {
        failFirstCodexTurn = false;
        throw new Error("Transient Codex start error");
      }
    };

    await manager.switchAgentProvider(created.id, {
      toProvider: "codex",
    });

    // Turn 1 rejects before Codex accepts -> rejected user_message recorded
    const logger = createTestLogger();
    await expect(
      (async () => {
        const dispatch = await startAgentRun(manager, created.id, "Attempt 1", logger, {
          runOptions: { clientMessageId: "msg-sw1" },
        });
        if (dispatch.disposition === "turn_started") await dispatch.started;
      })(),
    ).rejects.toThrow("Transient Codex start error");
    await manager.flush();

    // Retry with a fresh messageId (no attachment passed by caller) -> auto-reinjects fresh context!
    await runAndWaitIdle(manager, created.id, "Attempt 2 succeeds", "msg-sw2");
    const retryDelivered = renderProviderPromptText(
      codex.createdSessions[0]!.receivedPrompts[1]!.prompt,
    );
    expect(retryDelivered).toContain("<chat-history-summary>");
    expect(retryDelivered).toContain("Claude context turn");

    // Early echo race MUST NOT leak <chat-history-summary> into item.text!
    const rowsAfterRetry = await readAllTimelineRows(timeline, { agentId: created.id });
    const retryRow = rowsAfterRetry.find(
      (r) => r.item.type === "user_message" && r.item.messageId === "msg-sw2",
    );
    expect(retryRow?.item).toMatchObject({ type: "user_message", text: "Attempt 2 succeeds" });
    expect(retryRow?.item.type === "user_message" ? retryRow.item.text : "").not.toContain(
      "<chat-history-summary>",
    );
    expect(retryRow?.providerPromptText).toContain("<chat-history-summary>");

    // Now rewind Attempt 2 (first accepted post-switch turn) -> pre-switch history & marker stay!
    await manager.rewind(created.id, "msg-sw2", "conversation");
    const rowsAfterRewind = await readAllTimelineRows(timeline, { agentId: created.id });
    expect(rowsAfterRewind.some((r) => r.item.type === "provider_switch")).toBe(true);
    expect(
      rowsAfterRewind.some((r) => r.item.type === "user_message" && r.item.messageId === "msg-c1"),
    ).toBe(true);

    // Sending a fresh prompt after rewinding turn 1 re-injects bounded pre-switch context!
    await runAndWaitIdle(manager, created.id, "After rewind prompt", "msg-sw3");
    const afterRewindDelivered = renderProviderPromptText(
      codex.createdSessions[0]!.receivedPrompts[2]!.prompt,
    );
    expect(afterRewindDelivered).toContain("<chat-history-summary>");
    expect(afterRewindDelivered).toContain("Claude context turn");
    expect(afterRewindDelivered).toContain("After rewind prompt");
  });

  it("keeps waitForAgentEvent following the same chat across provider-switch session replacement while blocking overlapping turns", async () => {
    const { cwd, manager, claude } = createHarness();

    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "Before switch", "msg-before");

    let notifySourceClosing!: () => void;
    const sourceClosing = new Promise<void>((resolve) => {
      notifySourceClosing = resolve;
    });
    let releaseSourceClose!: () => void;
    const sourceCloseGate = new Promise<void>((resolve) => {
      releaseSourceClose = resolve;
    });
    claude.onClose = async () => {
      notifySourceClosing();
      await sourceCloseGate;
    };

    const switchPromise = manager.switchAgentProvider(created.id, { toProvider: "codex" });

    // Wait until the switch holds its reservation and is closing the source session.
    await sourceClosing;

    // Overlap protection remains enforced while the switch reservation is held.
    expect(manager.hasInFlightRun(created.id)).toBe(true);
    expect(() => manager.streamAgent(created.id, "Overlapping prompt")).toThrow(
      /already has an active run/,
    );
    await expect(manager.cancelAgentRun(created.id)).resolves.toEqual({ status: "refused" });

    // Start waitForAgentEvent right before prepareAgentForClosure deletes the source session.
    let waitSettled = false;
    const waitResultPromise = manager.waitForAgentEvent(created.id).then((res) => {
      waitSettled = true;
      return res;
    });

    // Aborting another waiter during the switch reservation still rejects promptly.
    const abortController = new AbortController();
    const abortedWait = manager.waitForAgentEvent(created.id, { signal: abortController.signal });
    abortController.abort();
    await expect(abortedWait).rejects.toThrow(/aborted/i);

    // The waiter must not throw "Agent not found" or resolve while the session is replaced.
    expect(waitSettled).toBe(false);
    releaseSourceClose();
    expect((await switchPromise).provider).toBe("codex");
    expect((await waitResultPromise).status).toBe("idle");
    expect(manager.hasInFlightRun(created.id)).toBe(false);
  });

  it("refuses files-only rewind across a provider switch before cancelling a running turn", async () => {
    const { cwd, manager, codex } = createHarness();
    const logger = createTestLogger();

    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "Before switch", "msg-c1");

    await manager.switchAgentProvider(created.id, {
      toProvider: "codex",
    });
    await runAndWaitIdle(manager, created.id, "First Codex turn", "msg-sw1");

    let notifyRunning!: () => void;
    const runningReady = new Promise<void>((resolve) => {
      notifyRunning = resolve;
    });
    let releaseRunning!: () => void;
    const runningGate = new Promise<void>((resolve) => {
      releaseRunning = resolve;
    });
    codex.onStartTurn = async () => {
      notifyRunning();
      await runningGate;
    };

    const dispatch = await startAgentRun(manager, created.id, "In-flight Codex turn", logger, {
      idleOnly: true,
      runOptions: { clientMessageId: "msg-sw2" },
    });
    expect(dispatch.disposition).toBe("turn_started");
    await runningReady;

    const codexSession = codex.createdSessions[0]!;
    await expect(manager.rewind(created.id, "msg-c1", "files")).rejects.toBeInstanceOf(
      TimelineRewindSegmentBoundaryError,
    );
    await expect(manager.rewind(created.id, "claude-msg-1", "files")).rejects.toBeInstanceOf(
      TimelineRewindSegmentBoundaryError,
    );
    expect(codexSession.fileRewindCalls).toEqual([]);
    expect(codexSession.interruptCalls).toBe(0);

    releaseRunning();
    if (dispatch.disposition === "turn_started") {
      await dispatch.started;
    }
    const done = await manager.waitForAgentEvent(created.id);
    expect(done.status).toBe("idle");
  });

  it.each([80, 81])(
    "reports omissions only for eligible history with %i messages",
    async (count) => {
      const { cwd, manager, timeline, codex } = createHarness();
      const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
      await timeline.append({ agentId: created.id }, [
        { item: { type: "notification", level: "info", message: "notice" } },
        ...Array.from({ length: count }, (_, i) => ({
          item: { type: "user_message" as const, text: "message " + i, messageId: String(i) },
        })),
      ]);
      await manager.switchAgentProvider(created.id, { toProvider: "codex" });
      await runAndWaitIdle(manager, created.id, "Continue", "next");
      expect(deliveredPrompts(codex)[0]!.includes("[Earlier chat history omitted]")).toBe(
        count > 80,
      );
    },
  );

  it("delivers the newest 80 pre-switch messages in order", async () => {
    const { cwd, manager, timeline, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    const scope = { agentId: created.id };
    const expectedEntries = Array.from(
      { length: 80 },
      (_, index) => `[User] pre-switch-${index + 21}`,
    );

    const extractPreSwitchEntries = (text: string): string[] =>
      text.split("\n").filter((line) => line.startsWith("[User] pre-switch-"));

    // Build a single long turn (>80 rows) before switching so wholeTurns would pull extra rows.
    const preSwitchEntries = Array.from({ length: 100 }, (_, index) => ({
      provider: "claude" as const,
      turnId: "single-long-turn",
      item: {
        type: "user_message" as const,
        text: `pre-switch-${index + 1}`,
        messageId: `pre-msg-${index + 1}`,
      },
    }));
    await timeline.append(scope, preSwitchEntries);

    await manager.switchAgentProvider(created.id, { toProvider: "codex" });
    await runAndWaitIdle(manager, created.id, "Prompt without handoff attachment", "msg-sw3");
    const delivered = renderProviderPromptText(
      codex.createdSessions[0]!.receivedPrompts[0]!.prompt,
    );
    expect(extractPreSwitchEntries(delivered)).toEqual(expectedEntries);
  });

  it("brings a chat that switched without a prompt back as it was, after eviction and a restart", async () => {
    const { cwd, logger, manager, openManager, hooks, storage, timeline, codex } = createHarness();
    codex.initialPersistenceNull = true;
    const created = await manager.createAgent(
      { provider: "claude", cwd, title: "Auth refactor" },
      randomUUID(),
      { metadata: { ticket: "P-1" }, labels: { team: "core" } },
    );
    const scope = { agentId: created.id };
    await runAndWaitIdle(manager, created.id, "Analyze auth.ts", "msg-1");
    await manager.switchAgentProvider(created.id, { toProvider: "codex" });
    await manager.closeAgent(created.id);
    await manager.flush();
    const stored = await storage.get(created.id);
    const rows = await readAllTimelineRows(timeline, scope);
    expect(stored).toMatchObject({ provider: "codex", persistence: null, title: "Auth refactor" });
    expect(stored?.lastUserMessageAt).toEqual(expect.any(String));
    hooks.length = 0;

    for (const reopened of [manager, openManager()]) {
      const loaded = await ensureAgentLoaded(created.id, {
        agentManager: reopened,
        agentStorage: storage,
        logger,
      });
      expect(loaded.provider).toBe("codex");
      await reopened.closeAgent(created.id);
      await reopened.flush();
      expect(await storage.get(created.id)).toMatchObject({
        createdAt: stored?.createdAt,
        updatedAt: stored?.updatedAt,
        lastUserMessageAt: stored?.lastUserMessageAt,
        title: "Auth refactor",
        labels: { team: "core" },
        metadata: { ticket: "P-1" },
        previousSessions: stored?.previousSessions,
      });
      expect(await readAllTimelineRows(timeline, scope)).toEqual(rows);
    }
    expect(hooks.filter((name) => name.startsWith("agent.create."))).toEqual([]);

    // The switch is still waiting for its first prompt, which carries the history.
    await ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger });
    await runAndWaitIdle(manager, created.id, "Carry on", "msg-2");
    expect(deliveredPrompts(codex)).toEqual([expect.stringContaining("Analyze auth.ts")]);
  });

  it("refuses to switch during a turn by default and leaves the turn running", async () => {
    const { cwd, manager, claude, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    const session = await startHeldTurn(manager, claude, created.id);

    await expect(
      manager.switchAgentProvider(created.id, { toProvider: "codex" }),
    ).rejects.toBeInstanceOf(AgentTurnBusyError);

    expect(session.interruptCalls).toBe(0);
    expect(manager.hasInFlightRun(created.id)).toBe(true);
    expect(codex.createdSessions).toEqual([]);
    await manager.cancelAgentRun(created.id);
  });

  it("cuts a running turn only once the target is known to be available", async () => {
    const { cwd, manager, claude, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    const session = await startHeldTurn(manager, claude, created.id);

    codex.available = false;
    await expect(
      manager.switchAgentProvider(created.id, { toProvider: "codex", interruptRunning: true }),
    ).rejects.toThrow(/not available/i);
    expect(session.interruptCalls).toBe(0);
    expect(manager.hasInFlightRun(created.id)).toBe(true);
    expect(manager.getAgent(created.id)?.provider).toBe("claude");

    codex.available = true;
    const switched = await manager.switchAgentProvider(created.id, {
      toProvider: "codex",
      interruptRunning: true,
    });
    expect(session.interruptCalls).toBe(1);
    expect(switched).toMatchObject({ provider: "codex", lifecycle: "idle" });
    await runAndWaitIdle(manager, created.id, "Carry on", "msg-2");
    expect(deliveredPrompts(codex)).toEqual([expect.stringContaining("Long turn")]);
  });

  it("refuses to switch while a permission waits for an answer, unless told to deny it", async () => {
    const { cwd, manager, claude } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    const session = await startHeldTurn(manager, claude, created.id);
    const asked = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribe(
        (event) => {
          if (event.type !== "agent_state" || event.agent.pendingPermissions.size === 0) return;
          unsubscribe();
          resolve();
        },
        { agentId: created.id, replayState: false },
      );
    });
    session.emit({
      type: "permission_requested",
      provider: "claude",
      request: { id: "permission-1", provider: "claude", name: "Bash", kind: "tool" },
    });
    await asked;

    await expect(
      manager.switchAgentProvider(created.id, { toProvider: "codex" }),
    ).rejects.toBeInstanceOf(AgentTurnBusyError);
    await expect(
      manager.switchAgentProvider(created.id, { toProvider: "codex", interruptRunning: true }),
    ).rejects.toThrow(/permission/i);
    expect(session.interruptCalls).toBe(0);
    expect([...manager.getAgent(created.id)!.pendingPermissions.keys()]).toEqual(["permission-1"]);

    const resolved: string[] = [];
    const unsubscribeResolved = manager.subscribe(
      (event) => {
        if (event.type === "agent_stream" && event.event.type === "permission_resolved") {
          resolved.push(event.event.requestId);
        }
      },
      { agentId: created.id, replayState: false },
    );
    try {
      const switched = await manager.switchAgentProvider(created.id, {
        toProvider: "codex",
        interruptRunning: true,
        clearPendingPermissions: true,
      });
      expect(switched.provider).toBe("codex");
      expect(switched.pendingPermissions.size).toBe(0);
      expect(resolved).toEqual(["permission-1"]);
    } finally {
      unsubscribeResolved();
    }
  });

  it("keeps an untagged pending permission live and answerable if target creation fails during switch", async () => {
    const { cwd, manager, claude, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    const session = await startHeldTurn(manager, claude, created.id);
    const asked = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribe(
        (event) => {
          if (event.type !== "agent_state" || event.agent.pendingPermissions.size === 0) return;
          unsubscribe();
          resolve();
        },
        { agentId: created.id, replayState: false },
      );
    });
    session.emit({
      type: "permission_requested",
      provider: "claude",
      request: { id: "child-perm", provider: "claude", name: "Bash", kind: "tool" },
    });
    await asked;

    const resolved: string[] = [];
    const unsubscribeResolved = manager.subscribe(
      (event) => {
        if (event.type === "agent_stream" && event.event.type === "permission_resolved") {
          resolved.push(event.event.requestId);
        }
      },
      { agentId: created.id, replayState: false },
    );

    codex.failNextCreate = new Error("target create failed");
    try {
      await expect(
        manager.switchAgentProvider(created.id, {
          toProvider: "codex",
          interruptRunning: true,
          clearPendingPermissions: true,
        }),
      ).rejects.toThrow("target create failed");
      expect(resolved).toEqual([]);
      expect(manager.getAgent(created.id)?.provider).toBe("claude");
      expect(manager.getPendingPermissions(created.id).map((request) => request.id)).toEqual([
        "child-perm",
      ]);
      await manager.respondToPermission(created.id, "child-perm", { behavior: "allow" });
      expect(session.permissionResponses).toEqual([
        { requestId: "child-perm", response: { behavior: "allow" } },
      ]);
      expect(manager.getPendingPermissions(created.id)).toEqual([]);
    } finally {
      unsubscribeResolved();
    }
  });

  it("refuses to commit a switch when a new permission arrives during target creation", async () => {
    const { cwd, manager, claude, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    const session = await startHeldTurn(manager, claude, created.id);
    const lateAsked = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribe(
        (event) => {
          if (event.type !== "agent_state" || event.agent.pendingPermissions.size === 0) return;
          unsubscribe();
          resolve();
        },
        { agentId: created.id, replayState: false },
      );
    });
    const createTarget = codex.createSession.bind(codex);
    codex.createSession = async (config) => {
      session.emit({
        type: "permission_requested",
        provider: "claude",
        request: { id: "late-perm", provider: "claude", name: "Bash", kind: "tool" },
      });
      await lateAsked;
      return await createTarget(config);
    };
    try {
      await expect(
        manager.switchAgentProvider(created.id, {
          toProvider: "codex",
          interruptRunning: true,
          clearPendingPermissions: true,
        }),
      ).rejects.toThrow(/permission/i);
      expect(manager.getAgent(created.id)?.provider).toBe("claude");
      expect(manager.getPendingPermissions(created.id).map((request) => request.id)).toEqual([
        "late-perm",
      ]);
    } finally {
      codex.createSession = createTarget;
    }
  });

  it.each([
    { path: ["codex", "pi"], last: "pi" },
    { path: ["codex", "claude"], last: "claude" },
  ] as const)(
    "carries the chat through consecutive switches to $path and hands it over once",
    async ({ path, last }) => {
      const harness = createHarness();
      const { cwd, manager, storage } = harness;
      const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
      await runAndWaitIdle(manager, created.id, "Analyze auth.ts", "msg-1");
      const before = deliveredPrompts(harness[last]).length;

      for (const toProvider of path) {
        await manager.switchAgentProvider(created.id, { toProvider });
      }
      await runAndWaitIdle(manager, created.id, "First on the target", "msg-2");
      await runAndWaitIdle(manager, created.id, "Second on the target", "msg-3");

      const [first, second] = deliveredPrompts(harness[last]).slice(before);
      expect(first).toContain("<chat-history-summary>");
      expect(first).toContain("Analyze auth.ts");
      expect(first).toContain("First on the target");
      expect(second).toBe("Second on the target");
      expect(harness.codex.createdSessions[0]!.receivedPrompts).toEqual([]);
      expect((await storage.get(created.id))?.previousSessions).toContainEqual(
        expect.objectContaining({ provider: "claude", sessionId: "claude-sess-1" }),
      );

      // No rewind reaches across either switch, and the target's own first prompt rewinds.
      for (const mode of ["conversation", "files"] as const) {
        await expect(manager.rewind(created.id, "msg-1", mode)).rejects.toBeInstanceOf(
          TimelineRewindSegmentBoundaryError,
        );
      }
      await manager.rewind(created.id, "msg-2", "conversation");
      await runAndWaitIdle(manager, created.id, "After the rewind", "msg-4");
      expect(deliveredPrompts(harness[last]).at(-1)).toContain("Analyze auth.ts");
    },
  );

  it("switches a chat with no messages and sends its first prompt as written", async () => {
    const { cwd, manager, codex, pi } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});

    await manager.switchAgentProvider(created.id, { toProvider: "codex" });
    await manager.switchAgentProvider(created.id, { toProvider: "pi" });
    await runAndWaitIdle(manager, created.id, "Hello", "msg-1");

    expect(deliveredPrompts(codex)).toEqual([]);
    expect(deliveredPrompts(pi)).toEqual(["Hello"]);
  });

  it("switching providers preserves the preserved last-activity time", async () => {
    const { cwd, manager, storage, claude, codex } = createHarness();
    void codex;
    const agentId = randomUUID();
    const created = await manager.createAgent({ provider: "claude", cwd }, agentId, {
      workspaceId: "ws-1",
    });
    await runAndWaitIdle(manager, created.id, "Old turn", "msg-old-1");
    await manager.closeAgent(created.id);
    const lastActive = "2026-01-02T03:04:05.000Z";
    const stored = await storage.get(agentId);
    if (!stored) throw new Error("expected a stored agent");
    await storage.upsert({
      ...stored,
      updatedAt: lastActive,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });
    await manager.clearAgentAttention(agentId);
    await storage.flush();
    await ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger: createTestLogger(),
    });
    expect(manager.getAgent(agentId)?.lastActivityAt).toBe(lastActive);

    const switched = await manager.switchAgentProvider(agentId, {
      toProvider: "codex",
      prompt: "Continue on Codex",
      messageId: "msg-sw-last1",
    });
    expect(switched.lastActivityAt).toBe(lastActive);
    expect(manager.getAgent(agentId)?.lastActivityAt).toBe(lastActive);
    await manager.flush();
    await storage.flush();
    expect((await storage.get(agentId))?.lastActivityAt).toBe(lastActive);

    await manager.closeAgent(agentId);
    const switchedBack = await manager.switchAgentProvider(agentId, {
      toProvider: "claude",
      prompt: "Continue on Claude",
      messageId: "msg-sw-last2",
    });
    expect(switchedBack.lastActivityAt).toBe(lastActive);
    expect(manager.getAgent(agentId)?.lastActivityAt).toBe(lastActive);
    void claude;
  });

  it("preserves prior messages when more than HANDOFF_TAIL_LIMIT non-handoff rows follow them", async () => {
    const { cwd, manager, timeline, codex } = createHarness();
    const created = await manager.createAgent({ provider: "claude", cwd }, randomUUID(), {});
    await runAndWaitIdle(manager, created.id, "Keep this original requirement", "msg-1");

    // Append >80 non-handoff rows (reasoning, plugin cards, notifications) after the exchange.
    const noiseEntries = Array.from({ length: 85 }, (_, index) =>
      index % 2 === 0
        ? { item: { type: "reasoning" as const, text: `Thinking step ${index}` } }
        : {
            item: {
              type: "notification" as const,
              level: "info" as const,
              message: `Info notice ${index}`,
            },
          },
    );
    await timeline.append({ agentId: created.id }, noiseEntries);

    await manager.switchAgentProvider(created.id, { toProvider: "codex" });
    await runAndWaitIdle(manager, created.id, "Continue on codex", "msg-2");

    const delivered = deliveredPrompts(codex);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("<chat-history-summary>");
    expect(delivered[0]).toContain("Keep this original requirement");
    expect(delivered[0]).not.toContain("[Earlier chat history omitted]");

    const allRows = await readAllTimelineRows(timeline, { agentId: created.id });
    const switchRow = allRows.find((entry) => entry.item.type === "provider_switch");
    expect(switchRow?.item).toMatchObject({
      type: "provider_switch",
      context: {
        includedItems: 2,
        truncated: false,
      },
    });
  });
});
