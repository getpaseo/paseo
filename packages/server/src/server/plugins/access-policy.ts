import type { IncomingHttpHeaders } from "node:http";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  DaemonPermissionSchema,
  type DaemonPermission,
} from "@getpaseo/protocol/daemon-permissions";
import { parseHelloRejectedAction, type HelloRejectedAction } from "@getpaseo/protocol/access";
import type {
  PluginAccessAdmitDecision,
  PluginAccessAdmitRequest,
  PluginAccessAuthMethod,
  PluginAccessAuthResult,
  PluginAccessConnection,
  PluginAccessIdentity,
  PluginAccessPolicyDecision,
  PluginAccessRefusalAction,
  PluginAccessTransport,
  PluginAccount,
  PluginAgentPermissionDecision,
  PluginCallOrigin,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { intersectPermissions } from "../authorization/index.js";

/** Error thrown when a blocking plugin policy gate denies an operation. */
export class AccessPolicyError extends Error {
  readonly code = "policy_denied" as const;

  constructor(message: string) {
    super(message);
    this.name = "AccessPolicyError";
  }
}

const refusalActionSchema = z
  .object({
    type: z.literal("open_url"),
    url: z.string().min(1).max(2048),
    label: z.string().min(1).max(120).optional(),
  })
  .strict();

const metadataSchema = z.record(z.string(), z.custom<JsonValue>());
const reasonFields = {
  reason: z.string().min(1).max(64).optional(),
  message: z.string().max(400).optional(),
  action: refusalActionSchema.optional(),
};

const identitySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("account"), accountId: z.string().min(1).max(256) }).strict(),
  z
    .object({
      type: z.literal("external"),
      provider: z.string().min(1).max(128),
      subject: z.string().min(1).max(512),
      label: z.string().min(1).max(128).optional(),
      permissions: z.array(DaemonPermissionSchema).optional(),
      service: z.boolean().optional(),
      metadata: metadataSchema.optional(),
    })
    .strict(),
]);

const authenticatorResultSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("abstain") }).strict(),
  z
    .object({
      type: z.literal("authenticated"),
      identity: identitySchema,
      permissions: z.array(DaemonPermissionSchema).optional(),
      expiresAt: z.string().min(1).max(64).optional(),
      sessionMetadata: metadataSchema.optional(),
    })
    .strict(),
  z.object({ type: z.literal("challenge"), ...reasonFields }).strict(),
  z.object({ type: z.literal("rejected"), ...reasonFields }).strict(),
]);

const admitDecisionSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("allow"),
      permissions: z.array(DaemonPermissionSchema).optional(),
      expiresAt: z.string().min(1).max(64).optional(),
      sessionMetadata: metadataSchema.optional(),
    })
    .strict(),
  z.object({ type: z.literal("deny"), ...reasonFields }).strict(),
]);

const policyDecisionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("allow") }).strict(),
  z.object({ type: z.literal("deny"), message: z.string().max(400).optional() }).strict(),
]);

const permissionDecisionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("passthrough") }).strict(),
  z.object({ type: z.literal("allow") }).strict(),
  z.object({ type: z.literal("deny"), message: z.string().max(400).optional() }).strict(),
]);

/** Drops unsafe refusal actions (e.g. `javascript:`, `data:`, `file:`) at the plugin boundary. */
export function sanitizeRefusalAction(
  action: PluginAccessRefusalAction | undefined,
): HelloRejectedAction | undefined {
  return action ? parseHelloRejectedAction(action) : undefined;
}

/** Parses an ISO timestamp string into epoch milliseconds, throwing on invalid dates. */
export function parseExpiryMs(expiresAt: string | undefined): number | undefined {
  if (expiresAt === undefined) return undefined;
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid expiresAt timestamp: ${expiresAt}`);
  return parsed;
}

function normalizeReasonPayload<
  T extends { reason?: string; message?: string; action?: PluginAccessRefusalAction },
>(parsed: T) {
  const safeAction = sanitizeRefusalAction(parsed.action);
  return {
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    ...(parsed.message !== undefined ? { message: parsed.message } : {}),
    ...(safeAction !== undefined ? { action: safeAction } : {}),
  };
}

/** Validates and normalizes an authenticator callback result. */
export function parseAccessAuthenticatorResult(raw: unknown): PluginAccessAuthResult {
  const parsed = authenticatorResultSchema.parse(raw);
  if (parsed.type === "abstain") return parsed;
  if (parsed.type === "authenticated") {
    parseExpiryMs(parsed.expiresAt);
    return parsed;
  }
  return { type: parsed.type, ...normalizeReasonPayload(parsed) };
}

/** Validates and normalizes an `access.admit.before` hook decision. */
export function parseAccessAdmitDecision(raw: unknown): PluginAccessAdmitDecision {
  if (raw === undefined || raw === null) return undefined;
  const parsed = admitDecisionSchema.parse(raw);
  if (parsed.type === "allow") {
    parseExpiryMs(parsed.expiresAt);
    return parsed;
  }
  return { type: "deny", ...normalizeReasonPayload(parsed) };
}

/** Validates a coarse allow/deny policy hook decision. */
export function parseAccessPolicyDecision(raw: unknown): PluginAccessPolicyDecision {
  return raw === undefined || raw === null ? undefined : policyDecisionSchema.parse(raw);
}

/** Validates an `agent.permission.before` hook decision. */
export function parseAgentPermissionDecision(raw: unknown): PluginAgentPermissionDecision {
  return raw === undefined || raw === null ? undefined : permissionDecisionSchema.parse(raw);
}

export interface CombinedAdmissionResult {
  readonly kind: "allow";
  readonly permissions: readonly DaemonPermission[];
  readonly expiresAt?: number;
  readonly sessionMetadata?: Record<string, JsonValue>;
}

export interface CombinedAdmissionDenied {
  readonly kind: "deny";
  readonly reason: string;
  readonly message?: string;
  readonly action?: HelloRejectedAction;
}

/**
 * Single server-side combiner for `access.admit.before`:
 * first deny rejects; permissions narrow monotonically; earliest `expiresAt` wins;
 * `sessionMetadata` shallow-merges without mutating stored account metadata.
 */
export function combineAdmissionDecisions(
  base: {
    permissions: readonly DaemonPermission[];
    expiresAt?: number;
    sessionMetadata?: Readonly<Record<string, JsonValue>>;
  },
  decisions: readonly PluginAccessAdmitDecision[],
): CombinedAdmissionResult | CombinedAdmissionDenied {
  let permissions = [...base.permissions];
  let expiresAt = base.expiresAt;
  let sessionMetadata: Record<string, JsonValue> | undefined = base.sessionMetadata
    ? { ...base.sessionMetadata }
    : undefined;

  for (const decision of decisions) {
    if (!decision) continue;
    if (decision.type === "deny") {
      const action = sanitizeRefusalAction(decision.action);
      return {
        kind: "deny",
        reason: decision.reason ?? "access_denied",
        ...(decision.message !== undefined ? { message: decision.message } : {}),
        ...(action !== undefined ? { action } : {}),
      };
    }
    if (decision.permissions !== undefined) {
      permissions = intersectPermissions(permissions, decision.permissions);
    }
    const candidateExpiry = parseExpiryMs(decision.expiresAt);
    if (candidateExpiry !== undefined) {
      expiresAt = expiresAt === undefined ? candidateExpiry : Math.min(expiresAt, candidateExpiry);
    }
    if (decision.sessionMetadata !== undefined) {
      sessionMetadata = sessionMetadata ?? {};
      Object.assign(sessionMetadata, decision.sessionMetadata);
    }
  }

  return {
    kind: "allow",
    permissions,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(sessionMetadata !== undefined ? { sessionMetadata } : {}),
  };
}

/** Combines coarse allow/deny policy gates: any deny rejects. */
export function combinePolicyGateDecisions(
  decisions: readonly PluginAccessPolicyDecision[],
  defaultMessage: string,
): { allowed: true } | { allowed: false; message: string } {
  for (const decision of decisions) {
    if (decision?.type === "deny") {
      return { allowed: false, message: decision.message?.trim() || defaultMessage };
    }
  }
  return { allowed: true };
}

/** Combines `agent.permission.before` decisions: deny beats allow beats passthrough. */
export function combinePermissionDecisions(
  decisions: readonly PluginAgentPermissionDecision[],
): { type: "passthrough" } | { type: "allow" } | { type: "deny"; message?: string } {
  let allow = false;
  for (const decision of decisions) {
    if (!decision || decision.type === "passthrough") continue;
    if (decision.type === "deny") {
      return decision.message !== undefined
        ? { type: "deny", message: decision.message }
        : { type: "deny" };
    }
    if (decision.type === "allow") allow = true;
  }
  return allow ? { type: "allow" } : { type: "passthrough" };
}

/** Normalizes HTTP upgrade/request headers into a lowercase plain string map. */
export function sanitizeAccessHeaders(
  headers: IncomingHttpHeaders | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") out[key.toLowerCase()] = value;
    else if (Array.isArray(value)) out[key.toLowerCase()] = value.join(", ");
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface PluginAuthAdmission {
  readonly principalId: string;
  readonly accountId?: string;
  readonly accountLabel?: string;
  readonly credentialId?: string | null;
  readonly permissions: readonly DaemonPermission[];
  readonly authMethod?: Exclude<PluginAccessAuthMethod, "invite">;
  readonly expiresAt?: number;
  readonly sessionMetadata?: Record<string, JsonValue>;
}

export type PluginAuthResolveResult =
  | { kind: "abstain" }
  | { kind: "admitted"; admission: PluginAuthAdmission }
  | {
      kind: "rejected";
      reason: string;
      status: number;
      message?: string;
      authMethod: PluginAccessAuthMethod;
      action?: HelloRejectedAction;
    };

/** Shared WS/HTTP authenticator execution, identity resolution, expiry check, and permission ceiling. */
export async function authenticateAndResolve(input: {
  connection: PluginAccessConnection;
  authenticate: (connection: PluginAccessConnection) => Promise<PluginAccessAuthResult>;
  resolveIdentity: (
    identity: PluginAccessIdentity,
  ) =>
    | { kind: "admitted"; admission: PluginAuthAdmission }
    | { kind: "rejected"; reason: string; message?: string; authMethod?: PluginAccessAuthMethod };
  requireMatch?: boolean;
  now?: number;
}): Promise<PluginAuthResolveResult> {
  const result = await input.authenticate(input.connection);
  if (result.type === "abstain") {
    return input.requireMatch
      ? {
          kind: "rejected",
          reason: "auth_required",
          status: 401,
          message: "No authenticator accepted plugin credentials",
          authMethod: "plugin",
        }
      : { kind: "abstain" };
  }
  if (result.type === "challenge" || result.type === "rejected") {
    return {
      kind: "rejected",
      status: result.type === "challenge" ? 401 : 403,
      authMethod: "plugin",
      reason: result.reason ?? (result.type === "challenge" ? "auth_required" : "access_denied"),
      ...normalizeReasonPayload({ ...result, reason: undefined }),
    };
  }
  const resolved = input.resolveIdentity(result.identity);
  if (resolved.kind === "rejected") {
    return {
      kind: "rejected",
      reason: resolved.reason,
      status: 403,
      ...(resolved.message !== undefined ? { message: resolved.message } : {}),
      authMethod: resolved.authMethod ?? "plugin",
    };
  }
  const expiresAt = parseExpiryMs(result.expiresAt);
  if (expiresAt !== undefined && expiresAt <= (input.now ?? Date.now())) {
    return {
      kind: "rejected",
      reason: "auth_required",
      status: 401,
      message: "Session expired",
      authMethod: "plugin",
    };
  }
  return {
    kind: "admitted",
    admission: {
      ...resolved.admission,
      permissions: intersectPermissions(resolved.admission.permissions, result.permissions),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(result.sessionMetadata !== undefined
        ? { sessionMetadata: { ...result.sessionMetadata } }
        : {}),
    },
  };
}

/** Shared WS/HTTP `access.admit.before` evaluation using the single admission combiner. */
export async function evaluatePluginAdmission(input: {
  check: (
    request: PluginAccessAdmitRequest,
    context: { account: PluginAccount; origin: PluginCallOrigin },
  ) => Promise<PluginAccessAdmitDecision[]>;
  authMethod: PluginAccessAuthMethod;
  transport: PluginAccessTransport;
  account: PluginAccount;
  origin: PluginCallOrigin;
  permissions: readonly DaemonPermission[];
  credentialId?: string | null;
  sessionId?: string;
  resumed?: boolean;
  expiresAt?: number;
  sessionMetadata?: Readonly<Record<string, JsonValue>>;
  now?: number;
}): Promise<CombinedAdmissionResult | CombinedAdmissionDenied> {
  const decisions = await input.check(
    {
      authMethod: input.authMethod,
      transport: input.transport,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      credentialId: input.credentialId ?? null,
      resumed: input.resumed === true,
      permissions: input.permissions,
      ...(input.expiresAt !== undefined
        ? { expiresAt: new Date(input.expiresAt).toISOString() }
        : {}),
      ...(input.sessionMetadata !== undefined ? { sessionMetadata: input.sessionMetadata } : {}),
    },
    { account: input.account, origin: input.origin },
  );
  const combined = combineAdmissionDecisions(input, decisions);
  if (combined.kind === "deny") return combined;
  if (combined.expiresAt !== undefined && combined.expiresAt <= (input.now ?? Date.now())) {
    return { kind: "deny", reason: "auth_required", message: "Session expired" };
  }
  return combined;
}
