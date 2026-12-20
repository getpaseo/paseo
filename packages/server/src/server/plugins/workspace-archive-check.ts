import type { PluginHookWorkspace } from "@getpaseo/plugin/server";
import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import type { WorkspaceArchiveCheck } from "../workspace-archive/index.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { describeHookWorkspace } from "./lifecycle/index.js";
import type { DaemonCaller } from "../authorization/index.js";

export interface PluginWorkspaceArchiveChecks {
  checkWorkspaceArchive(
    workspace: PluginHookWorkspace,
    options: { signal: AbortSignal; caller?: DaemonCaller },
  ): Promise<WorkspaceArchiveWarning[]>;
}

/** Plugin `workspace.archive.before` hooks as one archive check source. */
export function createPluginWorkspaceArchiveCheck(input: {
  plugins: PluginWorkspaceArchiveChecks;
  getWorkspace(workspaceId: string): Promise<PersistedWorkspaceRecord | null>;
}): WorkspaceArchiveCheck {
  return {
    name: "plugins",
    kind: "plugin",
    async check(target, { signal }) {
      const results = await Promise.all(
        target.workspaceIds.map(async (workspaceId) => {
          const record = await input.getWorkspace(workspaceId);
          if (!record) {
            return [];
          }
          return input.plugins.checkWorkspaceArchive(describeHookWorkspace(record), {
            signal,
            caller: target.caller,
          });
        }),
      );
      return results.flat();
    },
  };
}
