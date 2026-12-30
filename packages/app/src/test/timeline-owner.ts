import {
  createTimelineReplica,
  createViewedTimelineOwner,
  type TimelineReplicaStorage,
  type ViewedTimelineOwner,
  type ViewedTimelineOwnerPorts,
} from "@/timeline/viewed-timeline-sync";
import type { TurnLivenessTransition } from "@/timeline/turn-liveness";
import { afterPaintScheduler } from "@/utils/after-paint-scheduler";

interface TestTimelineOwnerOptions extends Partial<ViewedTimelineOwnerPorts> {
  serverId: string;
  storage: TimelineReplicaStorage;
  applyTurnLiveness?: (agentId: string, transitions: readonly TurnLivenessTransition[]) => void;
}

/** The timeline owner over the real session store, as the host runtime builds it. */
export function createTestTimelineOwner({
  serverId,
  storage,
  applyTurnLiveness = () => undefined,
  afterPaint = afterPaintScheduler,
  canCheckFreshness = () => false,
  observe = () => ({ ready: Promise.resolve(), release: async () => undefined }),
  fetchPage = async () => ({ hasNewer: false, endCursor: null, outcome: "applied" }),
  fetchLatestTail = async () => undefined,
  reportError = () => undefined,
}: TestTimelineOwnerOptions): ViewedTimelineOwner {
  return createViewedTimelineOwner({
    serverId,
    replica: createTimelineReplica({ serverId, storage, prepareAgent: async () => undefined }),
    replaceDemandedAgentIds: () => undefined,
    applyTurnLiveness,
    ports: {
      afterPaint,
      canCheckFreshness,
      observe,
      fetchPage,
      fetchLatestTail,
      reportError,
    },
  });
}
