import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { vi } from "vitest";
import type {
  TestTimelineProjection,
  TimelineProjectionModule,
} from "../../../server/src/server/test-utils/timeline-projection-contract";
import type { ProjectedTimelineForwardFetchPlan } from "@/timeline/timeline-sync-plan";
import type { TimelineResponsePayload } from "@/timeline/viewed-timeline-sync";

// The daemon's own rules decide which rows a page holds and how they merge. A plain import would
// typecheck most of the server under the app's settings, which it does not pass.
export const { createTestTimelineProjection } = await vi.importActual<TimelineProjectionModule>(
  "../../../server/src/server/test-utils/timeline-projection",
);

/** The daemon's answer to a page request, over a history whose last row is at `head`. */
export function answerTimelineRead({
  history,
  head,
  request,
  keepsWholeTurns = true,
  limit,
  epoch,
  agentId,
  agent,
}: {
  history: TestTimelineProjection;
  head: number;
  request: ProjectedTimelineForwardFetchPlan;
  /** Off for a host that cuts a page inside a turn, whatever the app prefers. */
  keepsWholeTurns?: boolean;
  limit: number;
  epoch: string;
  agentId: string;
  agent: AgentSnapshotPayload | null;
}): TimelineResponsePayload {
  const window = { minSeq: Math.min(1, head), maxSeq: head };
  const { startSeq, endSeq, ...page } = history.selectPage({
    ...request,
    wholeTurns: keepsWholeTurns && request.wholeTurns,
    limit,
    cursorSeq: request.direction === "after" ? request.cursor.seq : undefined,
    bounds: window,
  });
  return {
    ...page,
    requestId: "read",
    agentId,
    agent,
    direction: request.direction,
    projection: "projected",
    epoch,
    reset: false,
    staleCursor: false,
    gap: false,
    window: { ...window, nextSeq: head + 1 },
    startCursor: startSeq === null ? null : { epoch, seq: startSeq },
    endCursor: endSeq === null ? null : { epoch, seq: endSeq },
    error: null,
  };
}
