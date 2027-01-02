import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

/** A script or service from the workspace's `paseo.json`, with its live state. */
export type PaseoWorkspaceScript = WorkspaceScriptPayload;

export interface PaseoWorkspaceScriptsHandle {
  list(options?: PaseoRequestOptions): Promise<PaseoWorkspaceScript[]>;
  start(scriptName: string, options?: PaseoRequestOptions): Promise<PaseoWorkspaceScript>;
  stop(scriptName: string, options?: PaseoRequestOptions): Promise<PaseoWorkspaceScript>;
}

export function createWorkspaceScriptsHandle(input: {
  client: DaemonClient;
  workspaceId: string;
}): PaseoWorkspaceScriptsHandle {
  const { client, workspaceId } = input;
  const requireScriptManagement = () => {
    // COMPAT(workspaceScriptManagement): added in v0.1.105, remove gate after 2027-01-10.
    requireHostFeature(
      client,
      "workspaceScriptManagement",
      "Update the host to manage workspace scripts.",
    );
  };
  return {
    list: async (options) => {
      requireScriptManagement();
      const { requestId, timeout } = toRequestOptions(options);
      const result = await client.listWorkspaceScripts(workspaceId, requestId, timeout);
      if (result.error) throw new Error(result.error);
      // The wire payload is shared with start and stop, so `scripts` is optional there.
      return result.scripts ?? [];
    },
    start: async (scriptName, options) => {
      requireScriptManagement();
      const { requestId, timeout } = toRequestOptions(options);
      return changedScript(
        await client.startWorkspaceScriptWithStatus(workspaceId, scriptName, requestId, timeout),
      );
    },
    stop: async (scriptName, options) => {
      requireScriptManagement();
      const { requestId, timeout } = toRequestOptions(options);
      return changedScript(
        await client.stopWorkspaceScript(workspaceId, scriptName, requestId, timeout),
      );
    },
  };
}

function changedScript(result: {
  script?: PaseoWorkspaceScript | null;
  error: string | null;
}): PaseoWorkspaceScript {
  if (result.error || !result.script) {
    throw new Error(result.error ?? "The host did not return the script");
  }
  return result.script;
}
