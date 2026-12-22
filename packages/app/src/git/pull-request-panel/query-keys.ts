import { normalizeWorkspacePath } from "@/utils/workspace-identity";

export const prPaneTimelineQueryKind = "prPaneTimeline";

export function prPaneTimelineQueryKey({
  serverId,
  cwd,
  prNumber,
}: {
  serverId: string;
  cwd: string;
  prNumber: number | null;
}) {
  return [prPaneTimelineQueryKind, serverId, normalizeWorkspacePath(cwd) ?? cwd, prNumber] as const;
}

export const prPanePipelineQueryKind = "prPanePipeline";

export function prPanePipelineQueryKey({
  serverId,
  cwd,
  pipelineId,
  changeRequestNumber,
}: {
  serverId: string;
  cwd: string;
  pipelineId: number | null;
  /** MR iid the pipeline is fetched by; part of the key since the fetch routes by it. */
  changeRequestNumber: number;
}) {
  return [
    prPanePipelineQueryKind,
    serverId,
    normalizeWorkspacePath(cwd) ?? cwd,
    pipelineId,
    changeRequestNumber,
  ] as const;
}
