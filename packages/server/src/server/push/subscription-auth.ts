import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { DaemonPermissionSchema } from "@getpaseo/protocol/daemon-permissions";
import { SessionScopeSchema } from "@getpaseo/protocol/session-scope";
import { z } from "zod";

/**
 * Who registered a push token and what that login was limited to, as the daemon knew it. It is the
 * only record of the login once the phone is offline, so the daemon can ask before each push whether
 * that login would still be let in.
 *
 * Stored in `push-tokens.json`. An older daemon ignores fields it does not know, so only a field
 * that limits the login needs a new `version`: an older daemon then drops the subscription instead
 * of pushing without the limit.
 */
export const PushSubscriptionAuthSchema = z.object({
  version: z.literal(1),
  accountId: z.string().min(1),
  sessionId: z.string().min(1),
  /** The live login behind `sessionId`, when the token arrived over a session opened on its behalf. */
  parentSessionId: z.string().min(1).nullable(),
  credentialId: z.string().min(1).nullable(),
  authMethod: z.enum([
    "local_credential",
    "password",
    "unprotected",
    "header_bearer",
    "hub",
    "plugin",
    "device_key",
  ]),
  /** Which rules for signing in applied: they differ between the host itself, a network and relay. */
  route: z.enum(["local", "direct", "relay"]),
  /** What access plugins are told about the connection. */
  transport: z.enum(["direct", "tailscale", "relay"]),
  permissionCeiling: z.array(DaemonPermissionSchema).nullable(),
  scope: SessionScopeSchema.strict().nullable(),
  sessionExpiresAt: z.iso.datetime().nullable(),
  sessionMetadata: z.record(z.string(), z.custom<JsonValue>()).nullable(),
  /** Which host password was set at sign-in, for a login that rests on it. Not the password. */
  passwordEpoch: z.string().min(1).nullable(),
});

export type PushSubscriptionAuth = Readonly<z.infer<typeof PushSubscriptionAuthSchema>>;
