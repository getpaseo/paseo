import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const consume = defineRpc({
  name: "consume",
  input: z.object({
    sourceId: z.string().optional(),
    initialization: z.boolean().optional(),
    mismatch: z.enum(["id", "schema"]).optional(),
    forceRefresh: z.boolean().optional(),
    retain: z.boolean().optional(),
    snapshot: z.boolean().optional(),
  }),
  output: z.object({ status: z.string(), name: z.string().optional(), changes: z.number() }),
});
