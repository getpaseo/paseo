import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  AgentManager,
  createSessionEventQueue,
  getSessionEventQueueLength,
  shiftSessionEventQueue,
  takeProviderSubagentTimelineBatchFromQueue,
  type SessionEventQueue,
  type SessionEventQueueItem,
} from "./agent-manager.js";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentProvider,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
  ProviderCatalog,
} from "./agent-sdk-types.js";

const MAX_PROVIDER_SUBAGENT_TIMELINE_BATCH = 256;

type DispatchRecord =
  | { kind: "barrier"; id: number }
  | { kind: "event"; type: string; text?: string; subagentId?: string }
  | {
      kind: "subagent_batch";
      provider: AgentProvider;
      subagentId: string;
      size: number;
      texts: string[];
      timestamps: Array<string | undefined>;
    };

function makeAssistantItem(text: string): AgentTimelineItem {
  return {
    type: "assistant_message",
    text,
  };
}

function makeWorkload(totalCount: number): {
  items: SessionEventQueueItem[];
  barrierIds: WeakMap<Promise<unknown>, number>;
} {
  const items: SessionEventQueueItem[] = [];
  const barrierIds = new WeakMap<Promise<unknown>, number>();
  let barrierCounter = 0;

  let i = 0;
  while (i < totalCount) {
    const phase = i % 700;
    if (phase === 0 && i + 300 <= totalCount) {
      // Burst > MAX_PROVIDER_SUBAGENT_TIMELINE_BATCH (256) to verify exact batch splitting
      const subagentId = `sub-${Math.floor(i / 700) % 3}`;
      const provider: AgentProvider = i % 1400 === 0 ? "claude" : "codex";
      for (let j = 0; j < 300; j += 1) {
        const idx = i + j;
        items.push({
          kind: "event",
          event: {
            type: "provider_subagent",
            provider,
            event: {
              type: "timeline",
              id: subagentId,
              item: makeAssistantItem(`burst-${idx}`),
              timestamp: `2026-01-01T00:00:${String(idx % 60).padStart(2, "0")}Z`,
            },
          },
        });
      }
      i += 300;
      continue;
    }

    if (phase === 320 && i + 40 <= totalCount) {
      // Adjacent subagent runs with provider/id switches and upsert boundary
      for (let j = 0; j < 15; j += 1) {
        items.push({
          kind: "event",
          event: {
            type: "provider_subagent",
            provider: "claude",
            event: {
              type: "timeline",
              id: "sub-a",
              item: makeAssistantItem(`sub-a-${i + j}`),
            },
          },
        });
      }
      for (let j = 0; j < 10; j += 1) {
        items.push({
          kind: "event",
          event: {
            type: "provider_subagent",
            provider: "claude",
            event: {
              type: "timeline",
              id: "sub-b",
              item: makeAssistantItem(`sub-b-${i + 15 + j}`),
            },
          },
        });
      }
      for (let j = 0; j < 14; j += 1) {
        items.push({
          kind: "event",
          event: {
            type: "provider_subagent",
            provider: "codex",
            event: {
              type: "timeline",
              id: "sub-b",
              item: makeAssistantItem(`sub-b-codex-${i + 25 + j}`),
            },
          },
        });
      }
      items.push({
        kind: "event",
        event: {
          type: "provider_subagent",
          provider: "codex",
          event: {
            type: "upsert",
            id: "sub-b",
            status: "completed",
          },
        },
      });
      i += 40;
      continue;
    }

    if (i % 97 === 0) {
      const wait = Promise.resolve();
      barrierCounter += 1;
      barrierIds.set(wait, barrierCounter);
      items.push({ kind: "barrier", wait });
      i += 1;
      continue;
    }

    items.push({
      kind: "event",
      event: {
        type: "timeline",
        provider: "claude",
        item: makeAssistantItem(`msg-${i}`),
      },
    });
    i += 1;
  }

  return { items, barrierIds };
}

function baselineTakeBatch(
  queue: SessionEventQueueItem[],
  provider: AgentProvider,
  subagentId: string,
  first: { item: AgentTimelineItem; timestamp?: string },
): Array<{ item: AgentTimelineItem; timestamp?: string }> {
  const batch = [first];
  while (batch.length < MAX_PROVIDER_SUBAGENT_TIMELINE_BATCH && queue.length > 0) {
    const next = queue[0]!;
    if (
      next.kind !== "event" ||
      next.event.type !== "provider_subagent" ||
      next.event.provider !== provider ||
      next.event.event.type !== "timeline" ||
      next.event.event.id !== subagentId
    ) {
      break;
    }
    queue.shift();
    batch.push({ item: next.event.event.item, timestamp: next.event.event.timestamp });
  }
  return batch;
}

function drainWithBaseline(
  waves: SessionEventQueueItem[][],
  barrierIds: WeakMap<Promise<unknown>, number>,
): DispatchRecord[] {
  const queue: SessionEventQueueItem[] = [];
  const log: DispatchRecord[] = [];
  let waveIdx = 0;
  let stepsSinceWave = 0;

  if (waves.length > 0) {
    queue.push(...waves[0]!);
    waveIdx = 1;
  }

  while (queue.length > 0 || waveIdx < waves.length) {
    if (queue.length === 0 && waveIdx < waves.length) {
      queue.push(...waves[waveIdx]!);
      waveIdx += 1;
      stepsSinceWave = 0;
    }
    const head = queue.shift()!;
    if (head.kind === "barrier") {
      log.push({ kind: "barrier", id: barrierIds.get(head.wait) ?? -1 });
    } else if (head.event.type === "provider_subagent" && head.event.event.type === "timeline") {
      const batch = baselineTakeBatch(queue, head.event.provider, head.event.event.id, {
        item: head.event.event.item,
        timestamp: head.event.event.timestamp,
      });
      log.push({
        kind: "subagent_batch",
        provider: head.event.provider,
        subagentId: head.event.event.id,
        size: batch.length,
        texts: batch.map((b) => (b.item.type === "assistant_message" ? b.item.text : "")),
        timestamps: batch.map((b) => b.timestamp),
      });
    } else if (head.event.type === "timeline") {
      log.push({
        kind: "event",
        type: "timeline",
        text: head.event.item.type === "assistant_message" ? head.event.item.text : undefined,
      });
    } else if (head.event.type === "provider_subagent") {
      log.push({
        kind: "event",
        type: `provider_subagent:${head.event.event.type}`,
        subagentId: head.event.event.id,
      });
    } else {
      log.push({ kind: "event", type: head.event.type });
    }

    stepsSinceWave += 1;
    if (stepsSinceWave === 600 && waveIdx < waves.length) {
      queue.push(...waves[waveIdx]!);
      waveIdx += 1;
      stepsSinceWave = 0;
    }
  }

  return log;
}

function drainWithOptimized(
  waves: SessionEventQueueItem[][],
  barrierIds: WeakMap<Promise<unknown>, number>,
): { log: DispatchRecord[]; finalQueue: SessionEventQueue } {
  const queue = createSessionEventQueue();
  const log: DispatchRecord[] = [];
  let waveIdx = 0;
  let stepsSinceWave = 0;

  if (waves.length > 0) {
    queue.items.push(...waves[0]!);
    waveIdx = 1;
  }

  while (getSessionEventQueueLength(queue) > 0 || waveIdx < waves.length) {
    if (getSessionEventQueueLength(queue) === 0 && waveIdx < waves.length) {
      queue.items.push(...waves[waveIdx]!);
      waveIdx += 1;
      stepsSinceWave = 0;
    }
    const head = shiftSessionEventQueue(queue)!;
    if (head.kind === "barrier") {
      log.push({ kind: "barrier", id: barrierIds.get(head.wait) ?? -1 });
    } else if (head.event.type === "provider_subagent" && head.event.event.type === "timeline") {
      const batch = takeProviderSubagentTimelineBatchFromQueue(
        queue,
        head.event.provider,
        head.event.event.id,
        {
          item: head.event.event.item,
          timestamp: head.event.event.timestamp,
        },
      );
      log.push({
        kind: "subagent_batch",
        provider: head.event.provider,
        subagentId: head.event.event.id,
        size: batch.length,
        texts: batch.map((b) => (b.item.type === "assistant_message" ? b.item.text : "")),
        timestamps: batch.map((b) => b.timestamp),
      });
    } else if (head.event.type === "timeline") {
      log.push({
        kind: "event",
        type: "timeline",
        text: head.event.item.type === "assistant_message" ? head.event.item.text : undefined,
      });
    } else if (head.event.type === "provider_subagent") {
      log.push({
        kind: "event",
        type: `provider_subagent:${head.event.event.type}`,
        subagentId: head.event.event.id,
      });
    } else {
      log.push({ kind: "event", type: head.event.type });
    }

    stepsSinceWave += 1;
    if (stepsSinceWave === 600 && waveIdx < waves.length) {
      queue.items.push(...waves[waveIdx]!);
      waveIdx += 1;
      stepsSinceWave = 0;
    }
  }

  return { log, finalQueue: queue };
}

describe("AgentManager sessionEventQueues O(1) head-cursor queue", () => {
  test("matches baseline array-shift dispatch order and subagent batches across 1,000 events", () => {
    const { items, barrierIds } = makeWorkload(1_000);
    const baseline = drainWithBaseline([items], barrierIds);
    const { log: optimized, finalQueue } = drainWithOptimized([items], barrierIds);

    expect(optimized).toEqual(baseline);
    expect(finalQueue.head).toBe(0);
    expect(finalQueue.items.length).toBe(0);
    expect(getSessionEventQueueLength(finalQueue)).toBe(0);
  });

  test("matches baseline array-shift dispatch order and subagent batches across 10,000 interleaved events", () => {
    const { items, barrierIds } = makeWorkload(10_000);
    const waves: SessionEventQueueItem[][] = [
      items.slice(0, 2_500),
      items.slice(2_500, 5_000),
      items.slice(5_000, 7_500),
      items.slice(7_500),
    ];

    const baseline = drainWithBaseline(waves, barrierIds);
    const { log: optimized, finalQueue } = drainWithOptimized(waves, barrierIds);

    expect(optimized).toEqual(baseline);
    expect(finalQueue.head).toBe(0);
    expect(finalQueue.items.length).toBe(0);
    expect(getSessionEventQueueLength(finalQueue)).toBe(0);
  });

  test("clears consumed slots for GC and compacts at head >= 1024 && head * 2 >= items.length", () => {
    const queue = createSessionEventQueue();
    const { items } = makeWorkload(3_000);
    queue.items.push(...items);

    // Dequeue 1,024 items: head === 1024, items.length === 3000 -> head * 2 (2048) < 3000, so no compaction yet.
    for (let i = 0; i < 1_024; i += 1) {
      const shifted = shiftSessionEventQueue(queue);
      expect(shifted).toBe(items[i]);
    }
    expect(queue.head).toBe(1_024);
    expect(queue.items.length).toBe(3_000);
    expect(getSessionEventQueueLength(queue)).toBe(1_976);
    for (let i = 0; i < 1_024; i += 1) {
      expect(queue.items[i]).toBeUndefined();
    }

    // Dequeue 476 more items: head reaches 1500, head * 2 (3000) >= 3000 -> triggers compaction!
    for (let i = 1_024; i < 1_500; i += 1) {
      const shifted = shiftSessionEventQueue(queue);
      expect(shifted).toBe(items[i]);
    }
    expect(queue.head).toBe(0);
    expect(queue.items.length).toBe(1_500);
    expect(getSessionEventQueueLength(queue)).toBe(1_500);

    // Drain remaining 1,500 items -> resets completely to empty.
    for (let i = 1_500; i < 3_000; i += 1) {
      const shifted = shiftSessionEventQueue(queue);
      expect(shifted).toBe(items[i]);
    }
    expect(queue.head).toBe(0);
    expect(queue.items.length).toBe(0);
    expect(getSessionEventQueueLength(queue)).toBe(0);
    expect(shiftSessionEventQueue(queue)).toBeUndefined();
  });

  test("AgentManager drains 1,500+ queued stream and subagent timeline events in order and cleans up queues", async () => {
    const capabilities: AgentCapabilityFlags = {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    };

    const subscribers = new Set<(event: AgentStreamEvent) => void>();
    const session: AgentSession = {
      provider: "claude",
      capabilities,
      id: "sess-queue-1",
      async run(): Promise<AgentRunResult> {
        return { sessionId: "sess-queue-1", finalText: "", timeline: [] };
      },
      async startTurn(): Promise<void> {},
      subscribe(listener) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
      describePersistence(): AgentPersistenceHandle | null {
        return null;
      },
      async close(): Promise<void> {},
    };

    const client: AgentClient = {
      provider: "claude",
      capabilities,
      async isAvailable(): Promise<boolean> {
        return true;
      },
      async createSession(_config: AgentSessionConfig, _context?: AgentLaunchContext) {
        return session;
      },
      async resumeSession() {
        return session;
      },
      async listCatalog(): Promise<ProviderCatalog> {
        return { provider: "claude", models: [] };
      },
    };

    const manager = new AgentManager({
      clients: { claude: client },
      logger: createTestLogger(),
      idFactory: () => "00000000-0000-4000-8000-000000000099",
    });

    let createdAgentId: string | null = null;
    try {
      const created = await manager.createAgent(
        {
          provider: "claude",
          cwd: process.cwd(),
        },
        undefined,
        { workspaceId: undefined },
      );
      createdAgentId = created.id;

      const subagentTimelineTexts: string[] = [];
      const mainToolCallIds: string[] = [];
      manager.subscribe((event) => {
        if (event.type === "provider_subagent" && event.event.type === "timeline") {
          if (event.event.row.item.type === "assistant_message") {
            subagentTimelineTexts.push(event.event.row.item.text);
          }
        } else if (event.type === "agent_stream" && event.event.type === "timeline") {
          if (event.event.item.type === "tool_call") {
            mainToolCallIds.push(event.event.item.callId);
          }
        }
      });

      const emit = (event: AgentStreamEvent) => {
        for (const listener of subscribers) {
          listener(event);
        }
      };

      // Enqueue a synchronous burst of 1,800+ events: upsert + 600 subagent timeline items
      // (spanning 3 batches: 256 + 256 + 88) + 900 main tool_call items + 300 more subagent items.
      emit({
        type: "provider_subagent",
        provider: "claude",
        event: {
          type: "upsert",
          id: "sub-1",
          title: "Worker",
          status: "running",
        },
      });

      const expectedSubagentTexts: string[] = [];
      const expectedMainToolCallIds: string[] = [];

      for (let i = 0; i < 600; i += 1) {
        const text = `sub-first-${i}`;
        expectedSubagentTexts.push(text);
        emit({
          type: "provider_subagent",
          provider: "claude",
          event: {
            type: "timeline",
            id: "sub-1",
            item: makeAssistantItem(text),
          },
        });
      }

      for (let i = 0; i < 900; i += 1) {
        const callId = `main-call-${i}`;
        expectedMainToolCallIds.push(callId);
        emit({
          type: "timeline",
          provider: "claude",
          item: {
            type: "tool_call",
            callId,
            name: "shell",
            status: "completed",
            error: null,
            detail: {
              type: "shell",
              command: `echo ${i}`,
              output: `${i}`,
              exitCode: 0,
            },
          },
        });
      }

      for (let i = 0; i < 300; i += 1) {
        const text = `sub-second-${i}`;
        expectedSubagentTexts.push(text);
        emit({
          type: "provider_subagent",
          provider: "claude",
          event: {
            type: "timeline",
            id: "sub-1",
            item: makeAssistantItem(text),
          },
        });
      }

      // Wait for all queued session events to drain via manager's internal drain helper
      await (
        manager as unknown as { drainSessionEvents: (agentId: string) => Promise<void> }
      ).drainSessionEvents(created.id);

      expect(subagentTimelineTexts).toEqual(expectedSubagentTexts);
      expect(mainToolCallIds).toEqual(expectedMainToolCallIds);

      // Verify internal queue & tail maps are cleaned up after drain
      const internals = manager as unknown as {
        sessionEventQueues: Map<string, SessionEventQueue>;
        sessionEventTails: Map<string, Promise<void>>;
      };
      expect(internals.sessionEventQueues.size).toBe(0);
      expect(internals.sessionEventTails.size).toBe(0);
    } finally {
      if (createdAgentId) {
        await manager.closeAgent(createdAgentId);
      }
    }
  });
});
