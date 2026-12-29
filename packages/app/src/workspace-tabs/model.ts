import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { WorkspaceFileTabTarget } from "@/workspace/file-open";
import { parseWorkspaceRef, workspaceRefFromKey } from "@/workspace/ref";

export interface WorkspaceDraftTabSetup {
  provider: AgentProvider;
  cwd: string;
  modeId: string | null;
  model: string | null;
  thinkingOptionId: string | null;
  providerOptions: Record<string, unknown>;
  systemPrompt?: string | null;
}

export interface WorkspaceWorkingDiffTabTarget {
  kind: "working_diff";
  focusPath?: string;
  focusRequestId?: number;
}

export type PluginWorkspaceTabTarget =
  | {
      kind: "plugin";
      pluginId: string;
      panelId: string;
      context: "workspace";
      params?: Record<string, string | number>;
      identityKey?: string;
    }
  | {
      kind: "plugin";
      pluginId: string;
      panelId: string;
      context: "agent";
      agentId: string;
      params?: Record<string, string | number>;
      identityKey?: string;
    };

export type WorkspaceTabTarget =
  | { kind: "new_tab" }
  | { kind: "draft"; draftId: string; setup?: WorkspaceDraftTabSetup }
  | { kind: "agent"; agentId: string }
  | { kind: "provider_subagent"; parentAgentId: string; subagentId: string }
  | { kind: "terminal"; terminalId: string }
  | { kind: "browser"; browserId: string }
  | { kind: "changes_tree" }
  | { kind: "files" }
  | { kind: "pull_request" }
  | WorkspaceFileTabTarget
  | WorkspaceWorkingDiffTabTarget
  | PluginWorkspaceTabTarget
  | { kind: "setup"; workspaceId: string }
  | { kind: "commit_diff"; sha: string };

export interface WorkspaceTab {
  tabId: string;
  target: WorkspaceTabTarget;
  createdAt: number;
  state?: JsonValue;
}

export function buildWorkspaceTabPersistenceKey(input: {
  serverId: string;
  workspaceId: string;
}): string | null {
  return parseWorkspaceRef(input)?.key ?? null;
}

/** The inverse of {@link buildWorkspaceTabPersistenceKey}. Server ids contain no colon. */
export function parseWorkspaceTabPersistenceKey(
  workspaceKey: string,
): { serverId: string; workspaceId: string } | null {
  const ref = workspaceRefFromKey(workspaceKey);
  return ref ? { serverId: ref.serverId, workspaceId: ref.workspaceId } : null;
}

export interface PaneTabOrderInput {
  paneId: string;
  tabIds: string[];
  movedTabId: string;
}
export interface WorkspacePaneTabOrderInput extends PaneTabOrderInput {
  workspaceKey: string;
}
export interface WorkspaceTabOrderInput {
  workspaceKey: string;
  tabIds: string[];
  movedTabId: string;
}
