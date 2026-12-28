/**
 * What `timeline-projection.ts` offers. Kept apart from it so a test in another package can
 * import the types without compiling the daemon.
 */
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

type TimelinePage = Extract<
  SessionOutboundMessage,
  { type: "fetch_agent_timeline_response" }
>["payload"];

/** One agent's stored rows, and the pages the daemon would answer reads of them with. */
export interface TestTimelineProjection {
  /** Answers with the start of the stored row it changed, which the daemon names to its clients. */
  append: (row: { seq: number; timestamp: string; turnId: string; item: AgentTimelineItem }) => {
    seqStart: number;
  };
  retire: (retirement: { seq: number; retireFromSeq: number }) => void;
  selectPage: (request: {
    direction: TimelinePage["direction"];
    limit: number;
    wholeTurns?: boolean;
    cursorSeq?: number;
    bounds: { minSeq: number; maxSeq: number };
  }) => Pick<TimelinePage, "entries" | "hasOlder" | "hasNewer" | "retirements"> & {
    startSeq: number | null;
    endSeq: number | null;
  };
}

export interface TimelineProjectionModule {
  /** `provider` is the agent's, which its rows take unless they name one. */
  createTestTimelineProjection: (provider: string) => TestTimelineProjection;
}
