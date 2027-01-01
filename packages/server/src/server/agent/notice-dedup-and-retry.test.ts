import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTestPaseoDaemon, DaemonClient } from "../test-utils/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createMessageCollector, type MessageCollector } from "../test-utils/message-collector.js";
import { PiRpcAgentClient } from "./providers/pi/agent.js";
import { FakePi } from "./providers/pi/test-utils/fake-pi.js";
import type {
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallTimelineItem,
} from "./agent-sdk-types.js";

interface CapturedLogEntry {
  level: number;
  msg?: string;
  agentId?: string;
  provider?: string;
  itemType?: string;
  noticeLevel?: string;
  message?: string;
}

function collectLiveTimelineItems(
  collector: MessageCollector,
  agentId: string,
): AgentTimelineItem[] {
  const items: AgentTimelineItem[] = [];
  for (const message of collector.messages) {
    if (
      message.type === "agent_stream" &&
      message.payload.agentId === agentId &&
      message.payload.event.type === "timeline"
    ) {
      items.push(message.payload.event.item);
    }
  }
  return items;
}

function filterNamedToolCalls(
  items: readonly AgentTimelineItem[],
  name: string,
): ToolCallTimelineItem[] {
  return items.filter(
    (item): item is ToolCallTimelineItem => item.type === "tool_call" && item.name === name,
  );
}

function createInfoLogCapture() {
  const logs: CapturedLogEntry[] = [];
  const logger = pino(
    { level: "info" },
    {
      write: (line: string) => {
        logs.push(JSON.parse(line) as CapturedLogEntry);
      },
    },
  );
  return { logger, logs };
}

class TestPiAgentClient extends PiRpcAgentClient {
  override async isAvailable(): Promise<boolean> {
    return true;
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
        pi: new TestPiAgentClient({
          logger: pino({ level: "silent" }),
          runtime: fakePi,
        }),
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
    await vi.waitFor(() =>
      expect(
        filterNamedToolCalls(collectLiveTimelineItems(collector, agent.id), "pi_retry"),
      ).toHaveLength(1),
    );
    piSession.emit({
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 2000,
      errorMessage: "MCP gateway timeout",
    });
    await vi.waitFor(() =>
      expect(
        filterNamedToolCalls(collectLiveTimelineItems(collector, agent.id), "pi_retry"),
      ).toHaveLength(2),
    );
    piSession.emit({
      type: "auto_retry_start",
      attempt: 3,
      maxAttempts: 5,
      delayMs: 4000,
      errorMessage: "MCP gateway timeout",
    });
    await vi.waitFor(() =>
      expect(
        filterNamedToolCalls(collectLiveTimelineItems(collector, agent.id), "pi_retry"),
      ).toHaveLength(3),
    );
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

    const liveItemsAfterRecovery = collectLiveTimelineItems(collector, agent.id);
    const liveRetries = filterNamedToolCalls(liveItemsAfterRecovery, "pi_retry");
    expect(liveRetries).toHaveLength(4);
    const recoveryCallId = liveRetries[0]!.callId;
    expect(liveRetries.map((item) => item.callId)).toEqual([
      recoveryCallId,
      recoveryCallId,
      recoveryCallId,
      recoveryCallId,
    ]);
    expect(liveRetries).toMatchObject([
      { status: "running", detail: { label: "Provider retry (attempt 1): MCP gateway timeout" } },
      { status: "running", detail: { label: "Provider retry (attempt 2): MCP gateway timeout" } },
      { status: "running", detail: { label: "Provider retry (attempt 3): MCP gateway timeout" } },
      {
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "Reconnected", icon: "sparkles" },
      },
    ]);
    expect(liveItemsAfterRecovery.filter((item) => item.type === "error")).toEqual([]);

    const timelineAfterRecovery = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      projection: "canonical",
    });
    const storedRetriesAfterRecovery = filterNamedToolCalls(
      timelineAfterRecovery.entries.map((entry) => entry.item),
      "pi_retry",
    );
    expect(storedRetriesAfterRecovery).toHaveLength(1);
    expect(storedRetriesAfterRecovery[0]).toMatchObject({
      callId: recoveryCallId,
      status: "completed",
      detail: { type: "plain_text", label: "Reconnected" },
    });
    expect(
      timelineAfterRecovery.entries.filter((entry) => entry.item.type === "error"),
    ).toHaveLength(0);

    // 2) Retry burst interrupted by cancellation settles the live and stored row as canceled.
    const liveCountBeforeSecondTurn = liveItemsAfterRecovery.length;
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
    await vi.waitFor(() =>
      expect(
        filterNamedToolCalls(
          collectLiveTimelineItems(collector, agent.id).slice(liveCountBeforeSecondTurn),
          "pi_retry",
        ),
      ).toHaveLength(1),
    );
    piSession.emit({
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 2000,
      errorMessage: "Temporary 503",
    });
    await vi.waitFor(() =>
      expect(
        filterNamedToolCalls(
          collectLiveTimelineItems(collector, agent.id).slice(liveCountBeforeSecondTurn),
          "pi_retry",
        ),
      ).toHaveLength(2),
    );

    await client.cancelAgent(agent.id);
    await client.waitForFinish(agent.id, 10_000);

    const liveItemsAfterCancel = collectLiveTimelineItems(collector, agent.id).slice(
      liveCountBeforeSecondTurn,
    );
    const liveCancelRetries = filterNamedToolCalls(liveItemsAfterCancel, "pi_retry");
    expect(liveCancelRetries).toHaveLength(3);
    const cancelCallId = liveCancelRetries[0]!.callId;
    expect(cancelCallId).not.toBe(recoveryCallId);
    expect(liveCancelRetries.map((item) => item.callId)).toEqual([
      cancelCallId,
      cancelCallId,
      cancelCallId,
    ]);
    expect(liveCancelRetries).toMatchObject([
      { status: "running", detail: { label: "Provider retry (attempt 1): Temporary 503" } },
      { status: "running", detail: { label: "Provider retry (attempt 2): Temporary 503" } },
      {
        status: "canceled",
        error: null,
        detail: { type: "plain_text", label: "Provider retry (attempt 2): Temporary 503" },
      },
    ]);

    const timelineAfterCancel = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      projection: "canonical",
    });
    const storedRetriesAfterCancel = filterNamedToolCalls(
      timelineAfterCancel.entries.map((entry) => entry.item),
      "pi_retry",
    );
    expect(storedRetriesAfterCancel).toHaveLength(2);
    expect(storedRetriesAfterCancel[1]).toMatchObject({
      callId: cancelCallId,
      type: "tool_call",
      name: "pi_retry",
      status: "canceled",
      error: null,
      detail: { type: "plain_text", label: "Provider retry (attempt 2): Temporary 503" },
    });
  });

  test("deduplicates idle notice bursts for connected clients while logging every raw occurrence at info level", async () => {
    const { logger, logs } = createInfoLogCapture();

    let session!: { id: string; emit: (event: AgentStreamEvent) => void };
    const daemon = await createTestPaseoDaemon({
      logger,
      agentClients: createTestAgentClients({
        onSession: (created) => {
          session = created;
        },
      }),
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
    expect(timeline.entries.filter((entry) => entry.item.type === "notification")).toHaveLength(1);
    expect(timeline.entries.filter((entry) => entry.item.type === "error")).toHaveLength(1);

    const liveItems = collectLiveTimelineItems(collector, agent.id);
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
