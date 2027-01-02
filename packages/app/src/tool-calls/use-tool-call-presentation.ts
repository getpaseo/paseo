import { useMemo } from "react";
import type { RenderQualifier } from "@/components/row-qualifier";
import { useCreatedAgentModel } from "@/tool-calls/created-agent-model";
import {
  buildToolCallPresentation,
  type BuildToolCallPresentationInput,
  type ToolCallPresentation,
} from "@/tool-calls/presentation";
import { useTargetAgentTitle } from "@/tool-calls/use-target-agent-title";
import { resolveToolCallIcon } from "@/utils/tool-call-icon";

export interface ToolCallRowPresentation extends ToolCallPresentation {
  /** Sits between the name and the summary, and stays visible while the summary truncates. */
  renderQualifier: RenderQualifier | undefined;
}

/** What a tool call's row shows, including the names resolved from the app's stores. */
export function useToolCallPresentation(
  input: Omit<BuildToolCallPresentationInput, "targetAgentTitle" | "resolveIcon"> & {
    serverId: string | undefined;
  },
): ToolCallRowPresentation {
  const { serverId, toolName, mcp, status, error, detail, images, cwd, metadata } = input;
  const targetAgentTitle = useTargetAgentTitle({ serverId, toolName, mcp, detail });
  const renderQualifier = useCreatedAgentModel({ serverId, cwd, toolName, mcp, detail });
  return useMemo(
    () => ({
      ...buildToolCallPresentation({
        toolName,
        mcp,
        status,
        error,
        detail,
        images,
        cwd,
        metadata,
        targetAgentTitle,
        resolveIcon: resolveToolCallIcon,
      }),
      renderQualifier,
    }),
    [
      toolName,
      mcp,
      status,
      error,
      detail,
      images,
      cwd,
      metadata,
      targetAgentTitle,
      renderQualifier,
    ],
  );
}
