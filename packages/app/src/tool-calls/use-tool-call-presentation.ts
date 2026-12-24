import { useMemo, type ReactElement } from "react";
import { useCreatedAgentModel } from "@/tool-calls/created-agent-model";
import {
  buildToolCallPresentation,
  type BuildToolCallPresentationInput,
  type ToolCallPresentation,
} from "@/tool-calls/presentation";
import { useTargetAgentTitle } from "@/tool-calls/use-target-agent-title";
import { resolveToolCallIcon } from "@/utils/tool-call-icon";

export interface ToolCallRowPresentation extends ToolCallPresentation {
  /** Follows the labels and stays visible while they truncate. */
  trailing: ReactElement | undefined;
}

/** What a tool call's row shows, including the names resolved from the app's stores. */
export function useToolCallPresentation(
  input: Omit<BuildToolCallPresentationInput, "targetAgentTitle" | "resolveIcon"> & {
    serverId: string | undefined;
  },
): ToolCallRowPresentation {
  const { serverId, toolName, mcp, status, error, detail, cwd, metadata } = input;
  const targetAgentTitle = useTargetAgentTitle({ serverId, toolName, mcp, detail });
  const trailing = useCreatedAgentModel({ serverId, cwd, toolName, mcp, detail });
  return useMemo(
    () => ({
      ...buildToolCallPresentation({
        toolName,
        mcp,
        status,
        error,
        detail,
        cwd,
        metadata,
        targetAgentTitle,
        resolveIcon: resolveToolCallIcon,
      }),
      trailing,
    }),
    [toolName, mcp, status, error, detail, cwd, metadata, targetAgentTitle, trailing],
  );
}
