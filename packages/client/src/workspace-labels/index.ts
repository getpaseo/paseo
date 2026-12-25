import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  workspaceLabelKey,
  type WorkspaceLabelColor,
  type WorkspaceLabelDefinition,
} from "@getpaseo/protocol/workspace-labels";
import type { DaemonClient } from "../daemon-client.js";
import { followSubscription, type FollowedSubscription } from "../followed-subscription/index.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

export type PaseoWorkspaceLabelColor = WorkspaceLabelColor;
export type PaseoWorkspaceLabel = WorkspaceLabelDefinition;
export type PaseoWorkspaceLabelsSubscription = FollowedSubscription;

export type PaseoWorkspaceLabelUpdate =
  | {
      readonly type: "upsert";
      readonly label: PaseoWorkspaceLabel;
      /** Set when the label was renamed. */
      readonly previousName?: string;
    }
  | { readonly type: "remove"; readonly name: string }
  /** Live delivery resumed after a reconnect; `labels` is the fresh full catalog. */
  | { readonly type: "subscription_restored"; readonly labels: readonly PaseoWorkspaceLabel[] }
  /** The subscription failed and was released. */
  | { readonly type: "error"; readonly error: string };

export interface PaseoWorkspaceLabelActions {
  list(options?: PaseoRequestOptions): Promise<{ labels: PaseoWorkspaceLabel[] }>;
  /** Renames or recolors a label everywhere it is used. */
  update(
    input: PaseoRequestOptions & {
      name: string;
      newName?: string;
      color?: PaseoWorkspaceLabelColor;
    },
  ): Promise<{ label: PaseoWorkspaceLabel; affectedWorkspaceCount: number }>;
  inspectDelete(
    name: string,
    options?: PaseoRequestOptions,
  ): Promise<{ affectedWorkspaceCount: number }>;
  delete(name: string, options?: PaseoRequestOptions): Promise<{ affectedWorkspaceCount: number }>;
  /**
   * Delivers catalog changes, not the current catalog. Await `ready` before `list()` so no change
   * falls between them.
   */
  subscribe(
    listener: (update: PaseoWorkspaceLabelUpdate) => void,
  ): PaseoWorkspaceLabelsSubscription;
}

export function createWorkspaceLabelActions(input: {
  client: DaemonClient;
  own: <T extends { release(): Promise<void> }>(create: () => T) => T;
}): PaseoWorkspaceLabelActions {
  const { client, own } = input;
  return {
    list: async (options) => {
      requireWorkspaceLabels(client);
      const { labels } = await client.listWorkspaceLabels(toRequestOptions(options));
      return { labels };
    },
    update: async ({ name, newName, color, ...options }) => {
      requireWorkspaceLabels(client);
      const { label, affectedWorkspaceCount } = await client.updateWorkspaceLabel({
        name,
        newName,
        color,
        ...toRequestOptions(options),
      });
      return { label, affectedWorkspaceCount };
    },
    inspectDelete: async (name, options) => {
      requireWorkspaceLabels(client);
      const { affectedWorkspaceCount } = await client.inspectWorkspaceLabelDelete({
        name,
        ...toRequestOptions(options),
      });
      return { affectedWorkspaceCount };
    },
    delete: async (name, options) => {
      requireWorkspaceLabels(client);
      const { affectedWorkspaceCount } = await client.deleteWorkspaceLabel({
        name,
        ...toRequestOptions(options),
      });
      return { affectedWorkspaceCount };
    },
    subscribe: (listener) => {
      requireWorkspaceLabels(client);
      return own(() => subscribe(client, listener));
    },
  };
}

/** `color` applies only when the name is new to the catalog; an existing label keeps its own. */
export async function assignWorkspaceLabel(input: {
  client: DaemonClient;
  workspaceId: string;
  name: string;
  assigned: boolean;
  color?: PaseoWorkspaceLabelColor;
}): Promise<{ labels: string[] }> {
  const { client, workspaceId, name, assigned, color = "violet" } = input;
  requireWorkspaceLabels(client);
  const catalog = await client.listWorkspaceLabels();
  const key = workspaceLabelKey(name);
  const existing = catalog.labels.find((label) => workspaceLabelKey(label.name) === key);
  const result = await client.setWorkspaceLabel({
    workspaceId,
    label: existing ?? { name, color },
    assigned,
  });
  return { labels: result.workspaceLabels };
}

function requireWorkspaceLabels(client: DaemonClient): void {
  // COMPAT(workspaceLabels): added in v0.5.0, remove gate after 2027-08-14.
  requireHostFeature(client, "workspaceLabels", "Update the host to use workspace labels.");
}

function subscribe(
  client: DaemonClient,
  listener: (update: PaseoWorkspaceLabelUpdate) => void,
): PaseoWorkspaceLabelsSubscription {
  return followSubscription<{ labels: readonly PaseoWorkspaceLabel[] }, PaseoWorkspaceLabelUpdate>({
    observation: client.observeWorkspaceLabels(),
    events: {
      restored: ({ labels }) => ({ type: "subscription_restored", labels }),
      update: (message) =>
        message.type === "workspace.label.update" ? toLabelUpdate(message.payload) : null,
      failed: (error) => ({ type: "error", error }),
    },
    handler: listener,
    reportError: (error) => console.error("Workspace label subscription failed", error),
  });
}

function toLabelUpdate(
  change: Extract<SessionOutboundMessage, { type: "workspace.label.update" }>["payload"],
): PaseoWorkspaceLabelUpdate {
  if (change.kind === "remove") return { type: "remove", name: change.name };
  const { label, previousName } = change;
  return previousName === undefined
    ? { type: "upsert", label }
    : { type: "upsert", label, previousName };
}
