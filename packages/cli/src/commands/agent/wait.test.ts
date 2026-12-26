import { describe, expect, it } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type {
  DaemonClient,
  FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
import { buildWaitResult, getRecentActivityTranscript } from "./wait.js";

const agentId = "11111111-1111-4111-8111-111111111111";

describe("buildWaitResult", () => {
  it("reports an identifier the daemon could not resolve as a missing agent", () => {
    expect(() =>
      buildWaitResult({
        state: {
          status: "error",
          final: null,
          error: "Agent not found: does-not-exist",
          lastMessage: null,
        },
        resolvedAgentId: "does-not-exist",
        recentActivity: null,
        timeoutLabel: null,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "AGENT_NOT_FOUND",
        message: "Agent not found: does-not-exist",
        details: "Use `paseo ls` to list available agents",
      }),
    );
  });

  it("still reports an agent that finished in error as a result", () => {
    const result = buildWaitResult({
      state: {
        status: "error",
        final: { id: agentId, lastError: "The provider returned 500" } as AgentSnapshotPayload,
        error: "The provider returned 500",
        lastMessage: null,
      },
      resolvedAgentId: agentId,
      recentActivity: null,
      timeoutLabel: null,
    });

    expect(result).toEqual({
      agentId,
      status: "error",
      message: "The provider returned 500",
    });
  });

  it("fetches a small bounded tail preview instead of limit 0", async () => {
    const requests: Array<Parameters<DaemonClient["fetchAgentTimeline"]>[1]> = [];
    const client = {
      async fetchAgentTimeline(
        _agentId: string,
        options?: Parameters<DaemonClient["fetchAgentTimeline"]>[1],
      ): Promise<FetchAgentTimelinePayload> {
        requests.push(options);
        return {
          requestId: "req-1",
          agentId,
          agent: null,
          direction: "tail",
          projection: "projected",
          epoch: "epoch-1",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
          startCursor: { epoch: "epoch-1", seq: 1 },
          endCursor: { epoch: "epoch-1", seq: 1 },
          hasOlder: false,
          hasNewer: false,
          error: null,
          entries: [
            {
              provider: "codex",
              item: { type: "assistant_message", text: "Done." },
              timestamp: "2026-01-01T00:00:00Z",
              seqStart: 1,
              seqEnd: 1,
              sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
              collapsed: [],
            },
          ],
        };
      },
    };

    const transcript = await getRecentActivityTranscript(
      client as unknown as DaemonClient,
      agentId,
    );
    expect(transcript).toBe("Done.");
    expect(requests).toEqual([
      expect.objectContaining({
        direction: "tail",
        limit: 5,
        projection: "projected",
      }),
    ]);
  });
});
