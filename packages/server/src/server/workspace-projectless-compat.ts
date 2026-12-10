import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "./messages.js";

function hasProject(workspace: WorkspaceDescriptorPayload): boolean {
  return workspace.projectId !== null;
}

/**
 * COMPAT(projectlessWorkspaces): added in v0.22.0, remove after 2027-06-10 once client floor >= v0.22.0.
 *
 * Older clients validate non-null `projectId`, `projectDisplayName`, `projectRootPath`, and
 * `projectKind` on `WorkspaceDescriptorPayload`, non-null `projectId` and `projectName` on
 * `ArchivedWorkspacePayload`, and non-null `project` on `AgentDirectoryResponseEntry`.
 * Filter those entries (or downgrade an upsert to a remove) when the receiving source did not
 * advertise `projectless_workspaces`.
 */
function downgradeUpdateMetadata(payload: {
  subscriptionId?: string;
  generation?: string;
  seq?: number;
}) {
  return {
    ...(payload.subscriptionId ? { subscriptionId: payload.subscriptionId } : {}),
    ...(payload.generation ? { generation: payload.generation } : {}),
    ...(payload.seq !== undefined ? { seq: payload.seq } : {}),
  };
}

function projectlessUpdateForLegacyClient(message: SessionOutboundMessage): SessionOutboundMessage {
  if (
    message.type === "workspace_update" &&
    message.payload.kind === "upsert" &&
    !hasProject(message.payload.workspace)
  ) {
    return {
      ...message,
      payload: {
        kind: "remove",
        id: message.payload.workspace.id,
        ...downgradeUpdateMetadata(message.payload),
      },
    };
  }
  if (
    message.type === "agent_update" &&
    message.payload.kind === "upsert" &&
    message.payload.project === null
  ) {
    return {
      ...message,
      payload: {
        kind: "remove",
        agentId: message.payload.agent.id,
        ...downgradeUpdateMetadata(message.payload),
      },
    };
  }
  return message;
}

export function workspaceProjectlessForClient(
  message: SessionOutboundMessage,
  supportsProjectless: boolean,
): SessionOutboundMessage {
  if (supportsProjectless) return message;
  switch (message.type) {
    case "fetch_workspaces_response": {
      const entries = message.payload.entries.filter(hasProject);
      return entries.length === message.payload.entries.length
        ? message
        : { ...message, payload: { ...message.payload, entries } };
    }
    case "fetch_workspace_response":
      return message.payload.workspace && !hasProject(message.payload.workspace)
        ? { ...message, payload: { ...message.payload, workspace: null } }
        : message;
    case "workspace.archive.list.response": {
      const workspaces = message.payload.workspaces.filter((entry) => entry.projectId !== null);
      return workspaces.length === message.payload.workspaces.length
        ? message
        : { ...message, payload: { ...message.payload, workspaces } };
    }
    case "fetch_agents_response":
    case "fetch_agent_history_response": {
      const entries = message.payload.entries.filter((entry) => entry.project !== null);
      return entries.length === message.payload.entries.length
        ? message
        : { ...message, payload: { ...message.payload, entries } };
    }
    case "workspace_update":
    case "agent_update":
      return projectlessUpdateForLegacyClient(message);
    default:
      return message;
  }
}
