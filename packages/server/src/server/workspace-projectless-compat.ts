import type {
  CreationSnapshot,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "./messages.js";

const PROJECTLESS_CLIENT_REQUIRED_ERROR = "Projectless workspaces require a newer client";

function hasProject(workspace: WorkspaceDescriptorPayload): boolean {
  return workspace.projectId !== null;
}

function creationForLegacyClient<T extends CreationSnapshot>(snapshot: T): T {
  if (!snapshot.workspace || hasProject(snapshot.workspace)) {
    return snapshot;
  }
  const { workspace: _workspace, agent: _agent, ...rest } = snapshot;
  return rest as T;
}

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

function archivedHeadRowsWithProject<T extends { value: { projectId: string | null } }>(
  rows: readonly T[],
): T[] {
  return rows.filter((row) => row.value.projectId !== null);
}

/**
 * The archived-workspace head is a synced collection. Its rows are the archive list's rows, so
 * a client that cannot show a projectless workspace must not receive one. Dropping rows keeps
 * the head's `complete` and `hasOlder` flags true: they only say nothing else is missing.
 */
function archiveHeadForLegacyClient(
  message: Extract<
    SessionOutboundMessage,
    { type: "workspace.archive.sync.response" | "workspace.archive.update" }
  >,
): SessionOutboundMessage {
  if (message.type === "workspace.archive.update") {
    const { upserts } = message.payload.event;
    const kept = archivedHeadRowsWithProject(upserts);
    return kept.length === upserts.length
      ? message
      : {
          ...message,
          payload: { ...message.payload, event: { ...message.payload.event, upserts: kept } },
        };
  }
  const { snapshot, delta } = message.payload;
  const snapshotItems = snapshot ? archivedHeadRowsWithProject(snapshot.items) : undefined;
  const deltaUpserts = delta ? archivedHeadRowsWithProject(delta.upserts) : undefined;
  const unchanged =
    (!snapshot || snapshotItems?.length === snapshot.items.length) &&
    (!delta || deltaUpserts?.length === delta.upserts.length);
  if (unchanged) return message;
  return {
    ...message,
    payload: {
      ...message.payload,
      ...(snapshot && snapshotItems ? { snapshot: { ...snapshot, items: snapshotItems } } : {}),
      ...(delta && deltaUpserts ? { delta: { ...delta, upserts: deltaUpserts } } : {}),
    },
  };
}

function workspaceCreateResponseForLegacyClient(
  message: Extract<SessionOutboundMessage, { type: "workspace.create.response" }>,
): SessionOutboundMessage {
  const workspaceHidden =
    message.payload.workspace !== null && !hasProject(message.payload.workspace);
  const creation = message.payload.creation
    ? creationForLegacyClient(message.payload.creation)
    : undefined;
  if (!workspaceHidden && creation === message.payload.creation) {
    return message;
  }
  const { agent: _agent, ...rest } = message.payload;
  return {
    ...message,
    payload: {
      ...rest,
      workspace: workspaceHidden ? null : message.payload.workspace,
      ...(creation !== undefined ? { creation } : {}),
      ...(workspaceHidden && !message.payload.error
        ? { error: PROJECTLESS_CLIENT_REQUIRED_ERROR }
        : {}),
    },
  };
}

function creationMessageForLegacyClient(
  message: Extract<
    SessionOutboundMessage,
    {
      type:
        | "workspace.create.update"
        | "agent.create.update"
        | "agent.create.response"
        | "creation.subscribe.response";
    }
  >,
): SessionOutboundMessage {
  if (message.type === "agent.create.response") {
    if (!message.payload.creation) return message;
    const creation = creationForLegacyClient(message.payload.creation);
    return creation === message.payload.creation
      ? message
      : { ...message, payload: { ...message.payload, creation } };
  }
  if (message.type === "creation.subscribe.response") {
    if (!message.payload.snapshot) return message;
    const snapshot = creationForLegacyClient(message.payload.snapshot);
    return snapshot === message.payload.snapshot
      ? message
      : { ...message, payload: { ...message.payload, snapshot } };
  }
  const sanitized = creationForLegacyClient(message.payload);
  return sanitized === message.payload ? message : { ...message, payload: sanitized };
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
function legacyResponsePayloadForClient(message: SessionOutboundMessage): SessionOutboundMessage {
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
    case "open_project_response":
      return message.payload.workspace && !hasProject(message.payload.workspace)
        ? {
            ...message,
            payload: {
              ...message.payload,
              workspace: null,
              error: message.payload.error ?? PROJECTLESS_CLIENT_REQUIRED_ERROR,
            },
          }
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
    default:
      return message;
  }
}

export function workspaceProjectlessForClient(
  message: SessionOutboundMessage,
  supportsProjectless: boolean,
): SessionOutboundMessage {
  if (supportsProjectless) return message;
  switch (message.type) {
    case "workspace.create.response":
      return workspaceCreateResponseForLegacyClient(message);
    case "workspace.create.update":
    case "agent.create.update":
    case "agent.create.response":
    case "creation.subscribe.response":
      return creationMessageForLegacyClient(message);
    case "workspace_update":
    case "agent_update":
      return projectlessUpdateForLegacyClient(message);
    case "workspace.archive.sync.response":
    case "workspace.archive.update":
      return archiveHeadForLegacyClient(message);
    default:
      return legacyResponsePayloadForClient(message);
  }
}
