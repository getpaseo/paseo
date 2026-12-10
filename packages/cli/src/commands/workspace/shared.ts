import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import type { OutputSchema } from "../../output/index.js";

export interface WorkspaceRow {
  workspaceId: string;
  project: string;
  name: string;
  isolation: "local" | "worktree" | "managed";
  status: WorkspaceDescriptorPayload["status"];
  cwd: string;
  background: boolean;
}

export const workspaceSchema: OutputSchema<WorkspaceRow> = {
  idField: "workspaceId",
  columns: [
    { header: "WORKSPACE ID", field: "workspaceId", width: 20 },
    { header: "PROJECT", field: "project", width: 20 },
    { header: "NAME", field: "name", width: 22 },
    { header: "ISOLATION", field: "isolation", width: 10 },
    { header: "STATUS", field: "status", width: 10 },
    { header: "CWD", field: "cwd", width: 42 },
  ],
};

/** `--background` listings add a column so hidden workspaces stand out. */
export const workspaceWithBackgroundSchema: OutputSchema<WorkspaceRow> = {
  ...workspaceSchema,
  columns: [
    ...workspaceSchema.columns,
    { header: "BACKGROUND", field: (row) => (row.background ? "yes" : ""), width: 8 },
  ],
};

function resolveWorkspaceRowIsolation(
  workspace: WorkspaceDescriptorPayload,
): WorkspaceRow["isolation"] {
  if (workspace.workspaceKind === "worktree") return "worktree";
  if (workspace.projectId === null && workspace.workspaceKind === "directory") return "managed";
  return "local";
}

export function toWorkspaceRow(workspace: WorkspaceDescriptorPayload): WorkspaceRow {
  return {
    workspaceId: workspace.id,
    project: workspace.projectDisplayName ?? "No project",
    name: workspace.name,
    isolation: resolveWorkspaceRowIsolation(workspace),
    status: workspace.status,
    cwd: workspace.workspaceDirectory,
    background: workspace.background === true,
  };
}
