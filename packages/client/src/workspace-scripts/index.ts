import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import type { PaseoRequestOptions } from "../request-options/index.js";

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
  const host = (): DaemonClient => {
    // COMPAT(workspaceScriptManagement): added in v0.1.105, remove gate after 2027-01-10.
    requireHostFeature(
      client,
      "workspaceScriptManagement",
      "Update the host to manage workspace scripts.",
    );
    return client;
  };
  return {
    list: async (options) => {
      const result = await host().listWorkspaceScripts(workspaceId, options?.requestId);
      if (result.error) throw new Error(result.error);
      // The wire payload is shared with start and stop, so `scripts` is optional there.
      return result.scripts ?? [];
    },
    start: async (scriptName, options) =>
      changedScript(
        await host().startWorkspaceScriptWithStatus(workspaceId, scriptName, options?.requestId),
      ),
    stop: async (scriptName, options) =>
      changedScript(await host().stopWorkspaceScript(workspaceId, scriptName, options?.requestId)),
  };
}

function changedScript(result: {
  script?: PaseoWorkspaceScript | null;
  error: string | null;
}): PaseoWorkspaceScript {
  if (result.error || !result.script) {
    throw new Error(result.error ?? "The daemon did not return the script");
  }
  return result.script;
}
