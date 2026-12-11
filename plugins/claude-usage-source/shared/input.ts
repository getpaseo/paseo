import { z } from "zod";

export const routeSchema = z.discriminatedUnion("store", [
  z.object({ store: z.enum(["claude", "pi"]), path: z.string().min(1) }).strict(),
  z
    .object({
      store: z.literal("keychain"),
      service: z.string().optional(),
      account: z.string().optional(),
    })
    .strict(),
  // A long-lived `claude setup-token` login supplied through CLAUDE_CODE_OAUTH_TOKEN. Only a
  // one-way fingerprint of the token is stored here; the token itself never leaves the process.
  z
    .object({
      store: z.literal("token"),
      fingerprint: z.string().regex(/^[a-f0-9]{32}$/),
    })
    .strict(),
]);
export const inputSchema = z
  .object({ route: routeSchema, accountKey: z.string().min(1).optional() })
  .strict();
export type UsageInput = z.infer<typeof inputSchema>;
