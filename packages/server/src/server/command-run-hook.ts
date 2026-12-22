import type { PrepareWorktreeLifecycleCommand } from "../utils/worktree.js";
import type { PluginLifecycle, PluginWireBeforeRequests } from "./plugins/lifecycle/index.js";

/** Runs plugins' `command.run.before` hooks for each setup, teardown, or port script command. */
export function commandRunHook(
  lifecycle: Pick<PluginLifecycle, "before"> | null,
  scope: {
    workspaceId: string | null;
    cwd: string;
    purpose: PluginWireBeforeRequests["command.run.before"]["purpose"];
  },
): PrepareWorktreeLifecycleCommand | undefined {
  if (!lifecycle) return undefined;
  return async ({ command, env }) => {
    const request = await lifecycle.before("command.run.before", { ...scope, command, env });
    return { env: request.env, ...(request.wrap ? { wrap: request.wrap } : {}) };
  };
}
