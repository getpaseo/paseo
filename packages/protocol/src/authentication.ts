import { z } from "zod";

const timestamp = z.iso.datetime();
export const AuthProblemSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("sign_in_required"),
    reason: z.enum(["missing", "expired", "rejected"]),
  }),
  z.object({ status: z.literal("error"), message: z.string().max(1024) }),
  z.object({ status: z.literal("unavailable"), message: z.string().max(1024) }),
]);
export const AuthStatusSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("connected"),
    accountLabel: z.string().max(256).optional(),
    via: z.enum(["login", "env_override"]).optional(),
    envKey: z.string().min(1).max(128).optional(),
    expiresAt: timestamp.optional(),
  }),
  ...AuthProblemSchema.options,
]);
export const AuthStepSchema = z.object({
  message: z.string().max(2048),
  actions: z
    .array(
      z.discriminatedUnion("type", [
        z.object({
          type: z.literal("open_url"),
          url: z
            .string()
            .max(4096)
            .regex(/^https?:\/\//i),
          label: z.string().max(256),
        }),
        z.object({
          type: z.literal("show_code"),
          code: z.string().max(512),
          instruction: z.string().max(1024),
        }),
        z.object({
          type: z.literal("copy_command"),
          command: z.string().min(1).max(2048),
          label: z.string().min(1).max(256),
        }),
      ]),
    )
    .max(8),
  expiresAt: timestamp.optional(),
});
export const AuthAttemptSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  methodId: z.string(),
  state: z.enum([
    "starting",
    "waiting",
    "finishing",
    "succeeded",
    "failed",
    "cancelled",
    "expired",
  ]),
  deadline: timestamp,
  step: AuthStepSchema.optional(),
  prompt: z.object({ id: z.string(), label: z.string().max(256), secret: z.boolean() }).optional(),
  error: z.string().optional(),
});
export const AuthSourceSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(256),
  icon: z.string().optional(),
  credentialType: z.string().min(1).optional(),
  methods: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })).min(1),
  supportsRevoke: z.boolean(),
  status: AuthStatusSchema,
});
export const AuthenticationLinkSchema = z.object({
  sourceId: z.string().min(1),
  credentialType: z.string().min(1).optional(),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;
export type AuthProblem = z.infer<typeof AuthProblemSchema>;
export type AuthStep = z.infer<typeof AuthStepSchema>;
export type AuthAttempt = z.infer<typeof AuthAttemptSchema>;
export type AuthSource = z.infer<typeof AuthSourceSchema>;
