import type { PrepareWorktreeLifecycleCommand } from "../utils/worktree.js";
import type { PluginLifecycle, PluginWireBeforeRequests } from "./plugins/lifecycle/index.js";
import type { DaemonCaller } from "./authorization/index.js";

/** Runs plugins' `command.run.before` hooks for each setup, teardown, or port script command. */
export function commandRunHook(
  lifecycle: Pick<PluginLifecycle, "before"> | null,
  scope: {
    workspaceId: string | null;
    cwd: string;
    purpose: PluginWireBeforeRequests["command.run.before"]["purpose"];
    caller?: DaemonCaller;
  },
): PrepareWorktreeLifecycleCommand | undefined {
  if (!lifecycle) return undefined;
  const { caller, ...hookScope } = scope;
  return async ({ command, env }) => {
    const request = await lifecycle.before(
      "command.run.before",
      { ...hookScope, command, env },
      caller,
    );
    return { env: request.env, ...(request.wrap ? { wrap: request.wrap } : {}) };
  };
}
