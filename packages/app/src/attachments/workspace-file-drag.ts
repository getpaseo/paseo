import type { DragPayload } from "@/dnd";
import type { WorkspaceFileComposerAttachment } from "./types";
import { createWorkspaceFileAttachment, isWorkspaceFileComposerAttachment } from "./workspace-file";

export type WorkspaceFileDragPayload = Extract<DragPayload, { kind: "workspace-file" }>;

export function resolveWorkspaceFileDrop(input: {
  payload: WorkspaceFileDragPayload;
  serverId: string;
  workspaceId: string;
}): WorkspaceFileComposerAttachment | null {
  if (
    !input.serverId ||
    !input.workspaceId ||
    input.payload.serverId !== input.serverId ||
    input.payload.workspaceId !== input.workspaceId
  ) {
    return null;
  }
  const attachment = createWorkspaceFileAttachment({
    path: input.payload.path,
    selection: input.payload.selection,
  });
  return isWorkspaceFileComposerAttachment(attachment) ? attachment : null;
}
