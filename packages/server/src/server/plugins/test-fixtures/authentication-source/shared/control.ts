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
      "env-override",
      "env-override-no-key",
      "env-override-clear",
      "login-only-reset",
    ]),
    url: z.string().url().optional(),
  }),
  output: z.object({ saved: z.number(), renewals: z.number(), renewalJoined: z.number() }),
});
