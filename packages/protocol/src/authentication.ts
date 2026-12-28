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
export const AuthActionSchema = z.discriminatedUnion("type", [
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
]);
/** A step as a source may publish it. */
export const AuthStepSchema = z.object({
  message: z.string().max(2048),
  actions: z.array(AuthActionSchema).max(8),
  expiresAt: timestamp.optional(),
});
const AuthAttemptStateSchema = z.enum([
  "starting",
  "waiting",
  "finishing",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);
// A newer host can send actions and states this reader has never seen, so the wire leaves both
// open. Read them with `readAuthStep` and `parseAuthAttemptState`.
export const AuthAttemptSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  methodId: z.string(),
  state: z.string(),
  deadline: timestamp,
  step: AuthStepSchema.extend({ actions: z.array(z.unknown()) }).optional(),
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
export type AuthAction = z.infer<typeof AuthActionSchema>;
export type AuthStep = z.infer<typeof AuthStepSchema>;
export type AuthAttemptState = z.infer<typeof AuthAttemptStateSchema>;
export type AuthAttempt = z.infer<typeof AuthAttemptSchema>;
export type AuthSource = z.infer<typeof AuthSourceSchema>;

/** A state this reader does not know counts as `waiting`: the sign-in is still in progress. */
export function parseAuthAttemptState(raw: string): AuthAttemptState {
  const state = AuthAttemptStateSchema.safeParse(raw);
  return state.success ? state.data : "waiting";
}

export function isAuthAttemptInProgress(raw: string): boolean {
  const state = parseAuthAttemptState(raw);
  return state === "starting" || state === "waiting" || state === "finishing";
}

/**
 * The actions of an attempt's step that this reader can act on. `needsUpdate` means the sign-in
 * is still in progress and the host offers only actions this reader cannot use, with no prompt.
 */
export function readAuthStep(attempt: AuthAttempt): {
  actions: AuthAction[];
  needsUpdate: boolean;
} {
  const offered = attempt.step?.actions ?? [];
  const actions = offered.flatMap((entry) => {
    const action = AuthActionSchema.safeParse(entry);
    return action.success ? [action.data] : [];
  });
  const needsUpdate =
    offered.length > 0 &&
    actions.length === 0 &&
    !attempt.prompt &&
    isAuthAttemptInProgress(attempt.state);
  return { actions, needsUpdate };
}
