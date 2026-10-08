import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const control = defineRpc({
  name: "control",
  input: z.object({
    operation: z.enum([
      "browser-url",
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
    url: z.string().url().optional(),
  }),
  output: z.object({ saved: z.number(), renewals: z.number() }),
});
