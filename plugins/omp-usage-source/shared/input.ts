import { z } from "zod";

export const inputSchema = z
  .object({
    launch: z.string().min(1),
    accountKey: z.string().min(1),
  })
  .strict();

export type OmpUsageInput = z.infer<typeof inputSchema>;
