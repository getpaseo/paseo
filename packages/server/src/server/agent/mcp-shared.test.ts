import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTimelineFetchResult } from "./agent-timeline-store-types.js";
import type { ManagedAgent } from "./agent-manager.js";
import type { ProjectedTimelineRow } from "./timeline-projection.js";
import {
  AGENT_WAIT_TIMEOUT_MS,
  parseDurationString,
  waitForAgentWithTimeout,
  type AgentWaitManager,
} from "./mcp-shared.js";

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
    totalCount: rows.length,
  };
}

describe("waitForAgentWithTimeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads only the newest 5 rows on timeout via bounded fetchTimeline", async () => {
    vi.useFakeTimers();
    const fetchTimeline: AgentWaitManager["fetchTimeline"] = vi
      .fn<AgentWaitManager["fetchTimeline"]>()
      .mockResolvedValue(
        tailFetchResult(
          projectedRows(["row-0-span-extra", "row-1", "row-2", "row-3", "row-4", "row-5"]),
        ),
      );
    const waitForAgentEvent: AgentWaitManager["waitForAgentEvent"] = vi.fn(
      (_agentId, options) =>
        new Promise<never>((_resolve, reject) => {
          const onAbort = () => reject(options?.signal?.reason);
          options?.signal?.addEventListener("abort", onAbort, { once: true });
        }),
    );
    const agentManager = {
      waitForAgentEvent,
      getAgent: () => ({ lifecycle: "running" }) as ManagedAgent,
      fetchTimeline,
    } satisfies AgentWaitManager;

    const pending = waitForAgentWithTimeout(agentManager, "agent-1");
    await vi.advanceTimersByTimeAsync(AGENT_WAIT_TIMEOUT_MS);
    const result = await pending;

    expect(result.timedOut).toBe(true);
    expect(result.status).toBe("running");
    expect(fetchTimeline).toHaveBeenCalledWith("agent-1", {
      direction: "tail",
      limit: 5,
    });
    expect(result.lastMessage).toContain("row-1");
    expect(result.lastMessage).toContain("row-5");
    expect(result.lastMessage).not.toContain("row-0-span-extra");
  });
});

describe("parseDurationString", () => {
  it.each([
    ["5d", 432_000_000],
    ["1d12h", 129_600_000],
    [" 2d3h4m5s ", 183_845_000],
    ["90", 90_000],
    ["2h30m", 9_000_000],
    ["1h 30m", 5_400_000],
    ["0s", 0],
    ["1m1m", 120_000],
  ])("parses %s", (input, expected) => {
    expect(parseDurationString(input)).toBe(expected);
  });

  it.each(["", "5x", "junk1h", "1hjunk", "1h?30m", "1h, 30m", "-1h", "1.5h", "1D"])(
    "rejects invalid duration %j",
    (input) => {
      expect(() => parseDurationString(input)).toThrow(/Invalid duration format:.*1d/);
    },
  );
});
