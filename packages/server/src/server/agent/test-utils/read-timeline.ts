import type { AgentTimelineItem } from "../agent-sdk-types.js";
import type { AgentManager } from "../agent-manager.js";
import type { ProjectedTimelineRow } from "../timeline-projection.js";
import type { AgentTimeline, TimelineScope } from "../timeline/index.js";

const TEST_READ_BATCH_SIZE = 200;

type AgentTimelineWalkReader = Pick<AgentManager, "walkTimelineBack">;

async function collectWalkBack(
  walk: AsyncIterable<ProjectedTimelineRow>,
): Promise<ProjectedTimelineRow[]> {
  const rows: ProjectedTimelineRow[] = [];
  for await (const row of walk) {
    rows.push(row);
  }
  return rows.toReversed();
}

/**
 * Test-only helper: reads every active projected row from a sync timeline backend in order by
 * walking forward in bounded batches, without read-time item truncation.
 */
export function readAllBackendRows(
  backend: {
    rowsAfter(
      scope: TimelineScope,
      options: { afterSeq?: number; limit: number },
    ): ProjectedTimelineRow[];
  },
  scope: TimelineScope,
): ProjectedTimelineRow[] {
  const rows: ProjectedTimelineRow[] = [];
  let afterSeq: number | undefined;
  for (;;) {
    const batch = backend.rowsAfter(scope, { afterSeq, limit: TEST_READ_BATCH_SIZE });
    rows.push(...batch);
    if (batch.length < TEST_READ_BATCH_SIZE) return rows;
    afterSeq = batch[batch.length - 1]!.seqStart;
  }
}

/**
 * Test-only helper: reads every active projected row from an `AgentTimeline` in order by walking
 * backward in bounded batches.
 */
export function readAllTimelineRows(
  timeline: Pick<AgentTimeline, "walkBack">,
  scope: TimelineScope,
): Promise<ProjectedTimelineRow[]> {
  return collectWalkBack(timeline.walkBack(scope, { batchSize: TEST_READ_BATCH_SIZE }));
}

/**
 * Test-only helper: reads every active projected row through `AgentManager.walkTimelineBack`.
 */
export function readAllAgentTimelineRows(
  manager: AgentTimelineWalkReader,
  agentId: string,
): Promise<ProjectedTimelineRow[]> {
  return collectWalkBack(manager.walkTimelineBack(agentId, { batchSize: TEST_READ_BATCH_SIZE }));
}

/**
 * Test-only helper: reads every active timeline item through `AgentManager.walkTimelineBack`.
 */
export async function readAllAgentTimelineItems(
  manager: AgentTimelineWalkReader,
  agentId: string,
): Promise<AgentTimelineItem[]> {
  return (await readAllAgentTimelineRows(manager, agentId)).map((row) => row.item);
}
