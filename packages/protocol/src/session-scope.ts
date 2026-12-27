import { z } from "zod";

/**
 * Resource-level isolation boundary enforced by the daemon in memory.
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
