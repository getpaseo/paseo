import { z } from "zod";

export const routeSchema = z.discriminatedUnion("store", [
  z.object({ store: z.enum(["codex", "opencode", "pi"]), path: z.string().min(1) }).strict(),
  z
    .object({
      store: z.literal("opencode-db"),
      path: z.string().min(1),
      credentialId: z.string().min(1),
    })
    .strict(),
  // A login only Codex can read, located by the launch that reported it.
  z
    .object({
      store: z.literal("codex-app-server"),
      launch: z.string().min(1),
      accountKey: z.string().min(1),
    })
    .strict(),
]);
export const inputSchema = z
  .object({ route: routeSchema, accountKey: z.string().min(1).optional() })
  .strict();
export type CodexUsageInput = z.infer<typeof inputSchema>;
