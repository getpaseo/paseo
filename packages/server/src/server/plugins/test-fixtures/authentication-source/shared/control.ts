import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const control = defineRpc({
  name: "control",
  input: z.object({
    operation: z.enum([
      "change",
      "expire",
      "network",
      "normal",
      "release",
      "revoke-fail",
      "revoke-ok",
      "inspect",
      "renewable",
    ]),
  }),
  output: z.object({ saved: z.number(), renewals: z.number() }),
});
