import type { PrepareWorktreeLifecycleCommand } from "../utils/worktree.js";
import type { PluginLifecycle, PluginLifecycleEmitContext } from "./plugins/lifecycle/index.js";

/** Runs plugins' `command.run.before` hooks for each setup or teardown command. */
export function commandRunHook(
  lifecycle: Pick<PluginLifecycle, "before"> | null,
  scope: {
    workspaceId: string | null;
    cwd: string;
    purpose: "setup" | "teardown";
    caller?: PluginLifecycleEmitContext;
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
