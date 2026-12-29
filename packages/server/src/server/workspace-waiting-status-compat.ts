import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "./messages.js";

function withoutWaiting(workspace: WorkspaceDescriptorPayload): WorkspaceDescriptorPayload {
  return workspace.status === "waiting" ? { ...workspace, status: "running" } : workspace;
}

/**
 * COMPAT(workspaceWaitingStatus): added in v0.21.0, remove after 2027-06-06 once client floor >= v0.21.0.
 *
 * Older clients reject a workspace whose `status` is "waiting" and drop it from lists and updates.
 * They showed this state as "running" before it had its own value, so they get "running".
 *
 * Only these three messages carry a computed status. Every other message that embeds a workspace
 * descriptor (create, open, worktree responses) carries the record's initial "done".
 */
export function workspaceStatusForClient(
  message: SessionOutboundMessage,
  supportsWaiting: boolean,
): SessionOutboundMessage {
  if (supportsWaiting) return message;
  if (message.type === "fetch_workspaces_response") {
    return {
      ...message,
      payload: { ...message.payload, entries: message.payload.entries.map(withoutWaiting) },
    };
  }
  if (message.type === "fetch_workspace_response" && message.payload.workspace) {
    return {
      ...message,
      payload: { ...message.payload, workspace: withoutWaiting(message.payload.workspace) },
    };
  }
  if (message.type === "workspace_update" && message.payload.kind === "upsert") {
    return {
      ...message,
      payload: { ...message.payload, workspace: withoutWaiting(message.payload.workspace) },
    };
  }
  return message;
}
