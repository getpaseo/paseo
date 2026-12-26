import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "./agent-manager.js";
import type { AgentTimelineFetchResult } from "./agent-timeline-store-types.js";
import type { ProjectedTimelineRow } from "./timeline-projection.js";
import { AGENT_WAIT_TIMEOUT_MS, waitForAgentWithTimeout } from "./mcp-shared.js";

function projectedRows(texts: string[]): ProjectedTimelineRow[] {
  return texts.map((text, index) => ({
    seq: index + 1,
    seqStart: index + 1,
    seqEnd: index + 1,
    timestamp: "2026-12-26T00:00:00.000Z",
    item: { type: "user_message", text },
  }));
}

function tailFetchResult(rows: ProjectedTimelineRow[]): AgentTimelineFetchResult {
  return {
    epoch: "epoch-1",
    direction: "tail",
    reset: false,
    staleCursor: false,
    gap: false,
    window: {
      minSeq: rows[0]?.seqStart ?? 0,
      maxSeq: rows.at(-1)?.seqEnd ?? 0,
      nextSeq: (rows.at(-1)?.seqEnd ?? 0) + 1,
    },
    hasOlder: true,
    hasNewer: false,
    startSeq: rows[0]?.seqStart ?? null,
    endSeq: rows.at(-1)?.seqEnd ?? null,
    rows,
    retirements: [],
    retirementCount: 0,
    activeSegmentStartSeq: 0,
  };
}

describe("waitForAgentWithTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads only the newest 5 rows on timeout without calling getTimeline", async () => {
    vi.useFakeTimers();
    const getTimeline = vi.fn().mockRejectedValue(new Error("must not call getTimeline"));
    const fetchTimeline = vi
      .fn()
      .mockResolvedValue(
        tailFetchResult(
          projectedRows(["row-0-span-extra", "row-1", "row-2", "row-3", "row-4", "row-5"]),
        ),
      );
    const waitForAgentEvent = vi.fn(
      (_agentId: string, options?: { signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          const onAbort = () => reject(options?.signal?.reason);
          options?.signal?.addEventListener("abort", onAbort, { once: true });
        }),
    );
    const agentManager = {
      waitForAgentEvent,
      getAgent: vi.fn().mockReturnValue({ lifecycle: "running" }),
      getTimeline,
      fetchTimeline,
    } as unknown as AgentManager;

    const pending = waitForAgentWithTimeout(agentManager, "agent-1");
    await vi.advanceTimersByTimeAsync(AGENT_WAIT_TIMEOUT_MS);
    const result = await pending;

    expect(result.timedOut).toBe(true);
    expect(result.status).toBe("running");
    expect(getTimeline).not.toHaveBeenCalled();
    expect(fetchTimeline).toHaveBeenCalledWith("agent-1", {
      direction: "tail",
      limit: 5,
    });
    expect(result.lastMessage).toContain("row-1");
    expect(result.lastMessage).toContain("row-5");
    expect(result.lastMessage).not.toContain("row-0-span-extra");
  });
});
