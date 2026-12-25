import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  workspaceLabelKey,
  type WorkspaceLabelColor,
  type WorkspaceLabelDefinition,
} from "@getpaseo/protocol/workspace-labels";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

export type PaseoWorkspaceLabelColor = WorkspaceLabelColor;
export type PaseoWorkspaceLabel = WorkspaceLabelDefinition;

export type PaseoWorkspaceLabelUpdate =
  | {
      readonly type: "upsert";
      readonly label: PaseoWorkspaceLabel;
      /** Set when the label was renamed. */
      readonly previousName?: string;
    }
  | { readonly type: "remove"; readonly name: string };

export interface PaseoWorkspaceLabelActions {
  list(options?: PaseoRequestOptions): Promise<{ labels: PaseoWorkspaceLabel[] }>;
  update(input: {
    name: string;
    newName?: string;
    color?: PaseoWorkspaceLabelColor;
    requestId?: string;
  }): Promise<{ label: PaseoWorkspaceLabel; affectedWorkspaceCount: number }>;
  inspectDelete(
    name: string,
    options?: PaseoRequestOptions,
  ): Promise<{ affectedWorkspaceCount: number }>;
  delete(name: string, options?: PaseoRequestOptions): Promise<{ affectedWorkspaceCount: number }>;
  /** Delivers catalog changes, not the current catalog. Read that with `list()`. */
  subscribe(listener: (update: PaseoWorkspaceLabelUpdate) => void): () => void;
}

function labelHost(client: DaemonClient): DaemonClient {
  // COMPAT(workspaceLabels): added in v0.5.0, remove gate after 2027-08-14.
  requireHostFeature(client, "workspaceLabels", "Update the host to use workspace labels.");
  return client;
}

export function createWorkspaceLabelActions(input: {
  client: DaemonClient;
  own: <T extends { release(): Promise<void> }>(create: () => T) => T;
}): PaseoWorkspaceLabelActions {
  const { client, own } = input;
  return {
    list: async (options) => {
      const { labels } = await labelHost(client).listWorkspaceLabels(toRequestOptions(options));
      return { labels };
    },
    update: async (change) => {
      const { label, affectedWorkspaceCount } =
        await labelHost(client).updateWorkspaceLabel(change);
      return { label, affectedWorkspaceCount };
    },
    inspectDelete: async (name, options) => {
      const { affectedWorkspaceCount } = await labelHost(client).inspectWorkspaceLabelDelete({
        name,
        ...toRequestOptions(options),
      });
      return { affectedWorkspaceCount };
    },
    delete: async (name, options) => {
      const { affectedWorkspaceCount } = await labelHost(client).deleteWorkspaceLabel({
        name,
        ...toRequestOptions(options),
      });
      return { affectedWorkspaceCount };
    },
    subscribe: (listener) => {
      const host = labelHost(client);
      const observation = own(() => host.observeWorkspaceLabels());
      observation.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type === "workspace.label.update") listener(toLabelUpdate(message.payload));
        },
      });
      return () => {
        void observation
          .release()
          .catch((error) => console.error("Workspace label subscription cleanup failed", error));
      };
    },
  };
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

/** `color` applies only when the name is new to the catalog; an existing label keeps its own. */
export async function assignWorkspaceLabel(input: {
  client: DaemonClient;
  workspaceId: string;
  name: string;
  assigned: boolean;
  color?: PaseoWorkspaceLabelColor;
}): Promise<{ labels: string[] }> {
  const host = labelHost(input.client);
  const catalog = await host.listWorkspaceLabels();
  const key = workspaceLabelKey(input.name);
  const existing = catalog.labels.find((label) => workspaceLabelKey(label.name) === key);
  const label = existing ?? { name: input.name, color: input.color ?? "violet" };
  const result = await host.setWorkspaceLabel({
    workspaceId: input.workspaceId,
    label,
    assigned: input.assigned,
  });
  return { labels: result.workspaceLabels };
}
