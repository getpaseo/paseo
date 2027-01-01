import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { createTestPaseoDaemon, DaemonClient } from "../test-utils/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createMessageCollector } from "../test-utils/message-collector.js";
import { PiRpcAgentClient } from "./providers/pi/agent.js";
import { FakePi } from "./providers/pi/test-utils/fake-pi.js";
import type { AgentSession, AgentSessionConfig, AgentStreamEvent } from "./agent-sdk-types.js";

interface CapturedLogEntry {
  level: number;
  msg?: string;
  agentId?: string;
  provider?: string;
  itemType?: string;
  noticeLevel?: string;
  message?: string;
}

class NoticeBurstSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly id = "notice-burst-session";
  readonly capabilities = {
    supportsStreaming: true,
    supportsSessionPersistence: false,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: false,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  };
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();

  constructor(private readonly config: AgentSessionConfig) {}

  emit(event: AgentStreamEvent): void {
    for (const subscriber of this.subscribers) subscriber(event);
  }

  async run(): Promise<{ sessionId: string; finalText: string; items: [] }> {
    return { sessionId: this.id, finalText: "", items: [] };
  }

  async *stream(): AsyncGenerator<AgentStreamEvent> {}
  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}
  async startTurn(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async respondToPermission(): Promise<void> {}
  async setMode(): Promise<void> {}
  async listSlashCommands() {
    return [];
  }
  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: this.config.model ?? null };
  }
  getPersistenceHandle() {
    return null;
  }
  describePersistence() {
    return null;
  }
  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }
  async close(): Promise<void> {
    this.subscribers.clear();
  }
}

describe("live daemon notice deduplication and retry status updates", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
  });

  test("connected client sees one updating retry row across recovery and cancellation", async () => {
    const fakePi = new FakePi();
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        ...createTestAgentClients(),
        pi: new PiRpcAgentClient({ logger: pino({ level: "silent" }), runtime: fakePi }),
      },
    });
    cleanups.push(() => daemon.close());

    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.23.3",
    });
    await client.connect();
    cleanups.push(() => client.close());
    await client.fetchAgents({ subscribe: {} });

    const collector = createMessageCollector(client);
    cleanups.push(async () => collector.unsubscribe());

    const agent = await client.createAgent({
      provider: "pi",
      cwd: daemon.workDir,
      title: "Pi retry live check",
    });
    const timelineSub = client.subscribeAgentTimeline(agent.id, () => undefined);
    cleanups.push(async () => timelineSub());
    await timelineSub.ready;

    // 1) Retry burst that recovers into assistant output.
    const piSession = fakePi.latestSession();
    await client.sendMessage(agent.id, "Run check");

    piSession.emit({ type: "agent_start" });
    piSession.emit({ type: "turn_start" });
    piSession.emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 5,
      delayMs: 1000,
      errorMessage: "MCP gateway timeout",
    });
    piSession.emit({
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 2000,
      errorMessage: "MCP gateway timeout",
    });
    piSession.emit({
      type: "auto_retry_start",
      attempt: 3,
      maxAttempts: 5,
      delayMs: 4000,
      errorMessage: "MCP gateway timeout",
    });
    piSession.emit({ type: "auto_retry_end", success: true, attempt: 3 });
    piSession.finishAgentRun({
      message: {
        role: "assistant",
        provider: "test-provider",
        model: "test-model",
        stopReason: "stop",
        content: [{ type: "text", text: "Recovered." }],
      },
      willRetry: false,
    });
    piSession.settleTurn();

    await client.waitForFinish(agent.id, 10_000);

    const liveItemsAfterRecovery = collector.messages.flatMap((message) =>
      message.type === "agent_stream" &&
      message.payload.agentId === agent.id &&
      message.payload.event.type === "timeline"
        ? [message.payload.event.item]
        : [],
    );
    const liveRetries = liveItemsAfterRecovery.filter(
      (item) => item.type === "tool_call" && item.name === "pi_retry",
    );
    expect(liveRetries.length).toBeGreaterThanOrEqual(2);
    const callIds = new Set(
      liveRetries.map((item) => (item.type === "tool_call" ? item.callId : "")),
    );
    expect(callIds.size).toBe(1);
    expect(liveRetries.at(-1)).toMatchObject({
      type: "tool_call",
      name: "pi_retry",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label: "Reconnected", icon: "sparkles" },
    });
    expect(liveItemsAfterRecovery.filter((item) => item.type === "error")).toEqual([]);

    const timelineAfterRecovery = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      projection: "canonical",
    });
    const storedRetriesAfterRecovery = timelineAfterRecovery.entries
      .map((entry) => entry.item)
      .filter((item) => item.type === "tool_call" && item.name === "pi_retry");
    expect(storedRetriesAfterRecovery).toHaveLength(1);
    expect(storedRetriesAfterRecovery[0]).toMatchObject({
      status: "completed",
      detail: { type: "plain_text", label: "Reconnected" },
    });
    expect(
      timelineAfterRecovery.entries.filter((entry) => entry.item.type === "error"),
    ).toHaveLength(0);

    // 2) Retry burst interrupted by cancellation settles the row as canceled.
    await client.sendMessage(agent.id, "Second check");

    piSession.emit({ type: "agent_start" });
    piSession.emit({ type: "turn_start" });
    piSession.emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 5,
      delayMs: 1000,
      errorMessage: "Temporary 503",
    });
    piSession.emit({
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 2000,
      errorMessage: "Temporary 503",
    });

    await client.cancelAgent(agent.id);
    await client.waitForFinish(agent.id, 10_000);

    const timelineAfterCancel = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      projection: "canonical",
    });
    const storedRetriesAfterCancel = timelineAfterCancel.entries
      .map((entry) => entry.item)
      .filter((item) => item.type === "tool_call" && item.name === "pi_retry");
    expect(storedRetriesAfterCancel).toHaveLength(2);
    expect(storedRetriesAfterCancel[1]).toMatchObject({
      type: "tool_call",
      name: "pi_retry",
      status: "canceled",
      error: null,
      detail: { type: "plain_text", label: "Provider retry (attempt 2): Temporary 503" },
    });
  });

  test("deduplicates idle notice bursts for connected clients while logging every raw occurrence at info level", async () => {
    const logs: CapturedLogEntry[] = [];
    const logger = pino(
      { level: "info" },
      {
        write: (line: string) => {
          try {
            logs.push(JSON.parse(line) as CapturedLogEntry);
          } catch {
            /* ignore non-JSON output */
          }
        },
      },
    );

    let session!: NoticeBurstSession;
    const baseClients = createTestAgentClients();
    const codexClient = baseClients.codex!;
    codexClient.createSession = async (config) => {
      session = new NoticeBurstSession(config);
      return session;
    };

    const daemon = await createTestPaseoDaemon({
      logger,
      agentClients: baseClients,
    });
    cleanups.push(() => daemon.close());

    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.23.3",
    });
    await client.connect();
    cleanups.push(() => client.close());
    await client.fetchAgents({ subscribe: {} });

    const collector = createMessageCollector(client);
    cleanups.push(async () => collector.unsubscribe());

    const agent = await client.createAgent({
      provider: "codex",
      cwd: daemon.workDir,
      title: "Idle notice dedup live check",
    });
    const timelineSub = client.subscribeAgentTimeline(agent.id, () => undefined);
    cleanups.push(async () => timelineSub());
    await timelineSub.ready;

    for (let i = 0; i < 20; i += 1) {
      session.emit({
        type: "timeline",
        provider: "codex",
        item: {
          type: "notification",
          level: "warning",
          message: 'MCP server "github" disconnected',
        },
      });
    }
    for (let i = 0; i < 5; i += 1) {
      session.emit({
        type: "timeline",
        provider: "codex",
        item: {
          type: "error",
          message: "MCP transport unreachable",
        },
      });
    }

    await daemon.daemon.agentManager.flush();

    const timeline = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      projection: "canonical",
    });
    const storedNotifications = timeline.entries.filter(
      (entry) => entry.item.type === "notification",
    );
    const storedErrors = timeline.entries.filter((entry) => entry.item.type === "error");
    expect(storedNotifications).toHaveLength(1);
    expect(storedErrors).toHaveLength(1);

    const liveItems = collector.messages.flatMap((message) =>
      message.type === "agent_stream" &&
      message.payload.agentId === agent.id &&
      message.payload.event.type === "timeline"
        ? [message.payload.event.item]
        : [],
    );
    expect(liveItems.filter((item) => item.type === "notification")).toHaveLength(1);
    expect(liveItems.filter((item) => item.type === "error")).toHaveLength(1);

    // Every raw occurrence (including the first) must appear in the daemon info log.
    const noticeLogs = logs.filter(
      (entry) =>
        entry.level === 30 &&
        entry.msg === "agent.timeline.notice" &&
        entry.agentId === agent.id &&
        entry.itemType === "notification" &&
        entry.noticeLevel === "warning" &&
        entry.message === 'MCP server "github" disconnected',
    );
    const errorLogs = logs.filter(
      (entry) =>
        entry.level === 30 &&
        entry.msg === "agent.timeline.notice" &&
        entry.agentId === agent.id &&
        entry.itemType === "error" &&
        entry.message === "MCP transport unreachable",
    );
    expect(noticeLogs).toHaveLength(20);
    expect(errorLogs).toHaveLength(5);
  });
});
