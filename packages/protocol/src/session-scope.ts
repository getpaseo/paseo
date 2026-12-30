import { z } from "zod";

/**
 * Limits which projects, workspaces and paths a session sees and can name in requests. The daemon
 * enforces it in memory.
 *
 * It constrains what Paseo shows and accepts. It is not an OS sandbox: a session with
 * `workspace.write` can run agents and terminals, and those run as the daemon user.
 *
 * - Omitted dimension = unrestricted on that dimension.
 * - Empty array `[]` = matches nothing on that dimension (fail-closed).
 * - All provided dimensions are AND-ed together.
 */
export const SessionScopeSchema = z.object({
  projectIds: z.array(z.string().min(1)).optional(),
  workspaceIds: z.array(z.string().min(1)).optional(),
  pathPrefixes: z.array(z.string().min(1)).optional(),
});

export type SessionScope = {
  readonly [K in keyof z.infer<typeof SessionScopeSchema>]?: readonly string[];
};
