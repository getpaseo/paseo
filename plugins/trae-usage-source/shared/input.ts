import { z } from "zod";
export const inputSchema = z
  .object({
    store: z.literal("file"),
    locator: z.string().min(1),
    /** Account id discovered at discovery time; an identity, never a credential. */
    userId: z.string().min(1),
  })
  .strict();
export type UsageInput = z.infer<typeof inputSchema>;
