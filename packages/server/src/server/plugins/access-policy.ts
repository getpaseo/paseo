import type { IncomingHttpHeaders } from "node:http";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  DaemonPermissionSchema,
  type DaemonPermission,
} from "@getpaseo/protocol/daemon-permissions";
import {
  HelloRejectedOpenUrlActionSchema,
  SessionScopeSchema,
  parseHelloRejectedAction,
  type HelloRejectedAction,
  type SessionScope,
} from "@getpaseo/protocol/access";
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
  PluginHookChecks,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { intersectPermissions, intersectSessionScopes } from "../authorization/index.js";

/** Error thrown when a blocking plugin policy gate denies an operation. */
export class AccessPolicyError extends Error {
  readonly code = "policy_denied" as const;

  constructor(message: string) {
    super(message);
    this.name = "AccessPolicyError";
  }
}

const refusalActionSchema = HelloRejectedOpenUrlActionSchema.strict();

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
      scope: SessionScopeSchema.optional(),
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
      scope: SessionScopeSchema.optional(),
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
  readonly permissionCeiling?: readonly DaemonPermission[];
  readonly scope?: SessionScope;
  readonly expiresAt?: number;
  readonly sessionMetadata?: Record<string, JsonValue>;
}

export interface CombinedAdmissionDenied {
  readonly kind: "deny";
  readonly reason: string;
  readonly message?: string;
  readonly action?: HelloRejectedAction;
}

export type CombinedPolicyGateResult = { allowed: true } | { allowed: false; message: string };

export type CombinedPermissionDecisionResult =
  | { type: "passthrough" }
  | { type: "allow" }
  | { type: "deny"; message?: string };

/** Intersects two optional permission ceilings, leaving unrestricted sessions undefined. */
export function intersectOptionalCeilings(
  current: readonly DaemonPermission[] | undefined,
  next: readonly DaemonPermission[] | undefined,
): readonly DaemonPermission[] | undefined {
  if (current === undefined) return next === undefined ? undefined : [...next];
  if (next === undefined) return [...current];
  return intersectPermissions(current, next);
}

export type PluginDecisionHookName = Exclude<keyof PluginHookChecks, "workspace.archive.before">;

export const decisionHookParsers = {
  "access.admit.before": parseAccessAdmitDecision,
  "access.policy.before": parseAccessPolicyDecision,
  "access.invitation.before": parseAccessPolicyDecision,
  "agent.permission.before": parseAgentPermissionDecision,
  "agent.message.before": parseAccessPolicyDecision,
} satisfies {
  [Name in PluginDecisionHookName]: (raw: unknown) => PluginHookChecks[Name]["result"];
};

export interface AdmissionLimits {
  readonly permissionCeiling?: readonly DaemonPermission[];
  readonly scope?: SessionScope;
  readonly expiresAt?: number;
  readonly sessionMetadata?: Readonly<Record<string, JsonValue>>;
}

/** Shared merge rules for session limits across initial admission and reconnect resume. */
export function mergeAdmissionLimits(
  current: AdmissionLimits,
  next: AdmissionLimits,
): {
  permissionCeiling?: readonly DaemonPermission[];
  scope?: SessionScope;
  expiresAt?: number;
  sessionMetadata?: Record<string, JsonValue>;
} {
  const permissionCeiling = intersectOptionalCeilings(
    current.permissionCeiling,
    next.permissionCeiling,
  );
  const scope = intersectSessionScopes(current.scope, next.scope);
  let expiresAt = current.expiresAt;
  if (next.expiresAt !== undefined) {
    expiresAt = expiresAt === undefined ? next.expiresAt : Math.min(expiresAt, next.expiresAt);
  }
  const sessionMetadata =
    current.sessionMetadata !== undefined || next.sessionMetadata !== undefined
      ? { ...current.sessionMetadata, ...next.sessionMetadata }
      : undefined;
  return {
    ...(permissionCeiling !== undefined ? { permissionCeiling } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(sessionMetadata !== undefined ? { sessionMetadata } : {}),
  };
}

/** Converts an `access.admit.before` request into initial combiner state. */
export function toAdmissionState(request: PluginAccessAdmitRequest): CombinedAdmissionResult {
  const expiresAt = parseExpiryMs(request.expiresAt);
  const scope = intersectSessionScopes(request.scope, undefined);
  return {
    kind: "allow",
    permissions: request.permissions,
    ...(scope !== undefined ? { scope } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(request.sessionMetadata !== undefined
      ? { sessionMetadata: { ...request.sessionMetadata } }
      : {}),
  };
}

/** Rebuilds the next `access.admit.before` request from the base request and accumulated state. */
export function applyAdmissionStateToRequest(
  base: PluginAccessAdmitRequest,
  state: CombinedAdmissionResult,
): PluginAccessAdmitRequest {
  return {
    ...base,
    permissions: state.permissions,
    ...(state.scope !== undefined ? { scope: state.scope } : {}),
    ...(state.expiresAt !== undefined
      ? { expiresAt: new Date(state.expiresAt).toISOString() }
      : {}),
    ...(state.sessionMetadata !== undefined ? { sessionMetadata: state.sessionMetadata } : {}),
  };
}

export type AdmissionRefreshFn = (params: {
  accountId?: string;
  credentialId?: string | null;
  permissionCeiling?: readonly DaemonPermission[];
  expiresAt?: number;
  authMethod: Exclude<PluginAccessAuthMethod, "invite">;
}) =>
  | { kind: "admitted"; accountLabel?: string; permissions?: readonly DaemonPermission[] }
  | { kind: "rejected"; reason: string; message: string; authMethod: PluginAccessAuthMethod };

export type FinalizedAdmission =
  | {
      kind: "admitted";
      permissions: readonly DaemonPermission[];
      permissionCeiling?: readonly DaemonPermission[];
      scope?: SessionScope;
      accountLabel?: string;
      expiresAt?: number;
      sessionMetadata?: Record<string, JsonValue>;
    }
  | {
      kind: "rejected";
      reason: string;
      message?: string;
      authMethod: PluginAccessAuthMethod;
      action?: HelloRejectedAction;
    };

function buildAdmittedResult(input: {
  permissions: readonly DaemonPermission[];
  permissionCeiling?: readonly DaemonPermission[];
  scope?: SessionScope;
  accountLabel?: string;
  expiresAt?: number;
  sessionMetadata?: Record<string, JsonValue>;
}): FinalizedAdmission {
  return {
    kind: "admitted",
    permissions: input.permissions,
    ...(input.permissionCeiling !== undefined
      ? { permissionCeiling: input.permissionCeiling }
      : {}),
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.accountLabel !== undefined ? { accountLabel: input.accountLabel } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.sessionMetadata !== undefined ? { sessionMetadata: input.sessionMetadata } : {}),
  };
}

/**
 * Combines the authenticator's ceiling and scope with the admission hook result and refreshes live
 * account grants/revocation/expiry in one shared path across HTTP and WebSocket transports.
 */
export function finalizeAdmissionWithRefresh(input: {
  combined: CombinedAdmissionResult | CombinedAdmissionDenied;
  basePermissionCeiling?: readonly DaemonPermission[];
  baseScope?: SessionScope;
  accountId?: string;
  credentialId?: string | null;
  authMethod: PluginAccessAuthMethod;
  refresh?: AdmissionRefreshFn;
  nowMs?: number;
}): FinalizedAdmission {
  if (input.combined.kind === "deny") {
    return {
      kind: "rejected",
      reason: input.combined.reason,
      ...(input.combined.message !== undefined ? { message: input.combined.message } : {}),
      authMethod: input.authMethod,
      ...(input.combined.action !== undefined ? { action: input.combined.action } : {}),
    };
  }
  const permissionCeiling = intersectOptionalCeilings(
    input.basePermissionCeiling,
    input.combined.permissionCeiling,
  );
  const scope = intersectSessionScopes(input.baseScope, input.combined.scope);
  if (input.refresh && input.authMethod !== "invite") {
    const refreshed = input.refresh({
      accountId: input.accountId,
      credentialId: input.credentialId,
      permissionCeiling,
      expiresAt: input.combined.expiresAt,
      authMethod: input.authMethod,
    });
    if (refreshed.kind === "rejected") {
      return {
        kind: "rejected",
        reason: refreshed.reason,
        message: refreshed.message,
        authMethod: refreshed.authMethod,
      };
    }
    return buildAdmittedResult({
      permissions: refreshed.permissions ?? input.combined.permissions,
      permissionCeiling,
      scope,
      accountLabel: refreshed.accountLabel,
      expiresAt: input.combined.expiresAt,
      sessionMetadata: input.combined.sessionMetadata,
    });
  }
  if (
    input.combined.expiresAt !== undefined &&
    input.combined.expiresAt <= (input.nowMs ?? Date.now())
  ) {
    return {
      kind: "rejected",
      reason: input.authMethod === "plugin" ? "plugin_auth_required" : "auth_required",
      message: "Session expired",
      authMethod: input.authMethod,
    };
  }
  return buildAdmittedResult({
    permissions: input.combined.permissions,
    permissionCeiling,
    scope,
    expiresAt: input.combined.expiresAt,
    sessionMetadata: input.combined.sessionMetadata,
  });
}

/**
 * Single transport-agnostic admission entrypoint shared by HTTP and WebSocket callers.
 * Builds the `access.admit.before` request and hook origin from the authenticated identity and
 * carries ceilings, scope, expiry, and metadata monotonically through live account refresh.
 */
export async function runAccessAdmission(input: {
  authMethod: PluginAccessAuthMethod;
  transport: PluginAccessTransport | "local_ipc" | "hub" | "plugin";
  originTransport: NonNullable<PluginCallOrigin["transport"]>;
  sessionId?: string;
  credentialId?: string | null;
  resumed: boolean;
  accountId?: string;
  permissions: readonly DaemonPermission[];
  permissionCeiling?: readonly DaemonPermission[];
  scope?: SessionScope;
  expiresAt?: number;
  sessionMetadata?: Readonly<Record<string, JsonValue>>;
  checkAccessAdmitBefore?: (
    request: PluginAccessAdmitRequest,
    context: { account: PluginAccount; origin: PluginCallOrigin },
  ) => Promise<CombinedAdmissionResult | CombinedAdmissionDenied>;
  resolveActorAccount: (accountId?: string) => PluginAccount;
  refresh?: AdmissionRefreshFn;
  isCancelled?: () => boolean;
  nowMs?: number;
}): Promise<FinalizedAdmission | null> {
  if (!input.checkAccessAdmitBefore) {
    return {
      kind: "admitted",
      permissions: input.permissions,
      ...(input.permissionCeiling !== undefined
        ? { permissionCeiling: input.permissionCeiling }
        : {}),
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.sessionMetadata !== undefined
        ? { sessionMetadata: { ...input.sessionMetadata } }
        : {}),
    };
  }
  const combined = await input.checkAccessAdmitBefore(
    {
      authMethod: input.authMethod,
      transport: input.transport,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      credentialId: input.credentialId ?? null,
      resumed: input.resumed,
      permissions: input.permissions,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.expiresAt !== undefined
        ? { expiresAt: new Date(input.expiresAt).toISOString() }
        : {}),
      ...(input.sessionMetadata !== undefined ? { sessionMetadata: input.sessionMetadata } : {}),
    },
    {
      account: input.resolveActorAccount(input.accountId),
      origin: {
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        transport: input.originTransport,
        ...(input.sessionMetadata !== undefined ? { sessionMetadata: input.sessionMetadata } : {}),
      },
    },
  );
  if (input.isCancelled?.()) return null;
  const finalized = finalizeAdmissionWithRefresh({
    combined,
    basePermissionCeiling: input.permissionCeiling,
    baseScope: input.scope,
    accountId: input.accountId,
    credentialId: input.credentialId,
    authMethod: input.authMethod,
    refresh: input.refresh,
    nowMs: input.nowMs,
  });
  if (input.isCancelled?.()) return null;
  return finalized;
}

/**
 * Single server-side combiner for `access.admit.before`:
 * first deny rejects; permissions and scope narrow monotonically; earliest `expiresAt` wins;
 * `sessionMetadata` shallow-merges without mutating stored account metadata.
 */
export function combineAdmissionDecisions(
  base: {
    permissions: readonly DaemonPermission[];
    permissionCeiling?: readonly DaemonPermission[];
    scope?: SessionScope;
    expiresAt?: number;
    sessionMetadata?: Readonly<Record<string, JsonValue>>;
  },
  decisions: readonly PluginAccessAdmitDecision[],
): CombinedAdmissionResult | CombinedAdmissionDenied {
  let permissions = [...base.permissions];
  let limits: ReturnType<typeof mergeAdmissionLimits> = mergeAdmissionLimits(base, {});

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
    limits = mergeAdmissionLimits(limits, {
      ...(decision.permissions !== undefined ? { permissionCeiling: decision.permissions } : {}),
      ...(decision.scope !== undefined ? { scope: decision.scope } : {}),
      ...(decision.expiresAt !== undefined ? { expiresAt: parseExpiryMs(decision.expiresAt) } : {}),
      ...(decision.sessionMetadata !== undefined
        ? { sessionMetadata: decision.sessionMetadata }
        : {}),
    });
  }

  return {
    kind: "allow",
    permissions,
    ...limits,
  };
}

/** Combines coarse allow/deny policy gates: any deny rejects. */
export function combinePolicyGateDecisions(
  decisions: readonly PluginAccessPolicyDecision[],
  defaultMessage: string,
): CombinedPolicyGateResult {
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
): CombinedPermissionDecisionResult {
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
  readonly permissionCeiling?: readonly DaemonPermission[];
  readonly scope?: SessionScope;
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
      reason:
        result.reason ?? (result.type === "challenge" ? "plugin_auth_required" : "access_denied"),
      ...normalizeReasonPayload({ ...result, reason: undefined }),
    };
  }
  // Reject expired authentications BEFORE resolving/upserting external identities so a stale
  // sign-in can never overwrite live account grants.
  const expiresAt = parseExpiryMs(result.expiresAt);
  if (expiresAt !== undefined && expiresAt <= (input.now ?? Date.now())) {
    return {
      kind: "rejected",
      reason: "plugin_auth_required",
      status: 401,
      message: "Session expired",
      authMethod: "plugin",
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
  const permissionCeiling = intersectOptionalCeilings(
    resolved.admission.permissionCeiling,
    result.permissions,
  );
  const scope = intersectSessionScopes(resolved.admission.scope, result.scope);
  return {
    kind: "admitted",
    admission: {
      ...resolved.admission,
      permissions: intersectPermissions(resolved.admission.permissions, result.permissions),
      ...(permissionCeiling !== undefined ? { permissionCeiling } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(result.sessionMetadata !== undefined
        ? { sessionMetadata: { ...result.sessionMetadata } }
        : {}),
    },
  };
}
