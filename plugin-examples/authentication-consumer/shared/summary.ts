import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const summary = defineRpc({
  name: "authentication.summary",
  input: z.object({ forceRefresh: z.boolean().optional() }),
  output: z.object({ status: z.string(), greeting: z.string().optional(), changes: z.number() }),
});
