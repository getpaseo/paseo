import { z } from "zod";
import { type DaemonPermission, DaemonPermissionSchema } from "./daemon-permissions.js";
import { TunnelExposureStateSchema, TunnelStabilitySchema } from "./tunnels.js";

export const EXTERNAL_MCP_DEFAULT_LISTEN_HOST = "127.0.0.1";
export const EXTERNAL_MCP_DEFAULT_PORT = 6770;

/**
 * The External MCP listener. It always runs while External MCP is on and never shares the
 * daemon's own port. Binding 0.0.0.0 or putting a reverse proxy in front exposes it directly.
 */
export const ExternalMcpListenerStatusSchema = z.object({
  host: z.string(),
  port: z.number().int(),
  state: z.enum(["stopped", "listening", "error"]),
  /** The MCP URL at the listener's own address. */
  url: z.string().nullable(),
  error: z.string().nullable(),
});

/** An optional tunnel that adds a public URL for the running listener. */
export const ExternalMcpTunnelStatusSchema = z.object({
  providerId: z.string(),
  state: TunnelExposureStateSchema,
  url: z.string().nullable(),
  /** `ephemeral` URLs change when the tunnel restarts, which breaks saved app connections. */
  stability: TunnelStabilitySchema.nullable(),
  detail: z.string().nullable(),
  error: z.string().nullable(),
});

export const ExternalMcpStatusSchema = z.object({
  enabled: z.boolean(),
  /** The daemon's "Enable tools" switch. External MCP lists no tools while it is off. */
  toolsEnabled: z.boolean(),
  listener: ExternalMcpListenerStatusSchema,
  tunnel: ExternalMcpTunnelStatusSchema.nullable(),
  /** The owner's own URL for a reverse proxy or domain in front of the listener. */
  publicUrl: z.string().nullable(),
  /** Every MCP URL that works now, most public first. All of them can be used at once. */
  mcpUrls: z.array(z.string()),
});

export const ExternalMcpAuthKindSchema = z.enum(["oauth", "token"]);

export const ExternalMcpCredentialSchema = z.object({
  id: z.string(),
  label: z.string(),
  authKind: ExternalMcpAuthKindSchema,
  permissions: z.array(DaemonPermissionSchema),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  /** Host of the redirect URI an OAuth app registered. */
  redirectHost: z.string().nullable(),
});

export const ExternalMcpApprovalSchema = z.object({
  id: z.string(),
  clientName: z.string(),
  redirectHost: z.string(),
  /** Shown on both the sign-in page and in Paseo so the owner approves the right browser. */
  verificationCode: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

const ExternalMcpPermissionsSchema = z.array(DaemonPermissionSchema).min(1).max(32);

export const ExternalMcpGetStatusRequestSchema = z.object({
  type: z.literal("external_mcp.get_status.request"),
  requestId: z.string(),
  observe: z.boolean().optional(),
});

export const ExternalMcpGetStatusResponseSchema = z.object({
  type: z.literal("external_mcp.get_status.response"),
  payload: z.object({
    requestId: z.string(),
    status: ExternalMcpStatusSchema,
    subscriptionId: z.string().optional(),
  }),
});

export const ExternalMcpStatusChangedSchema = z.object({
  type: z.literal("external_mcp.status.changed"),
  payload: z.object({ subscriptionId: z.string(), status: ExternalMcpStatusSchema }),
});

/** Changes only the fields it carries. `null` clears the tunnel or public URL. */
export const ExternalMcpConfigureRequestSchema = z.object({
  type: z.literal("external_mcp.configure.request"),
  requestId: z.string(),
  enabled: z.boolean().optional(),
  listenHost: z.string().trim().min(1).max(256).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  tunnelProviderId: z.string().min(1).max(256).nullable().optional(),
  publicUrl: z.string().min(1).max(2048).nullable().optional(),
});

export const ExternalMcpConfigureResponseSchema = z.object({
  type: z.literal("external_mcp.configure.response"),
  payload: z.object({ requestId: z.string(), status: ExternalMcpStatusSchema }),
});

export const ExternalMcpAccessListRequestSchema = z.object({
  type: z.literal("external_mcp.access.list.request"),
  requestId: z.string(),
  observe: z.boolean().optional(),
});

const ExternalMcpAccessSchema = z.object({
  credentials: z.array(ExternalMcpCredentialSchema),
  approvals: z.array(ExternalMcpApprovalSchema),
});

export const ExternalMcpAccessListResponseSchema = z.object({
  type: z.literal("external_mcp.access.list.response"),
  payload: ExternalMcpAccessSchema.extend({
    requestId: z.string(),
    subscriptionId: z.string().optional(),
  }),
});

export const ExternalMcpAccessChangedSchema = z.object({
  type: z.literal("external_mcp.access.changed"),
  payload: ExternalMcpAccessSchema.extend({ subscriptionId: z.string() }),
});

export const ExternalMcpTokensCreateRequestSchema = z.object({
  type: z.literal("external_mcp.tokens.create.request"),
  requestId: z.string(),
  label: z.string().trim().min(1).max(100),
  permissions: ExternalMcpPermissionsSchema,
  expiresAt: z.string().optional(),
});

export const ExternalMcpTokensCreateResponseSchema = z.object({
  type: z.literal("external_mcp.tokens.create.response"),
  payload: z.object({
    requestId: z.string(),
    credential: ExternalMcpCredentialSchema,
    /** Shown once. The daemon keeps only its hash. */
    token: z.string(),
  }),
});

export const ExternalMcpCredentialsRevokeRequestSchema = z.object({
  type: z.literal("external_mcp.credentials.revoke.request"),
  requestId: z.string(),
  credentialId: z.string().min(1).max(256),
});

export const ExternalMcpCredentialsRevokeResponseSchema = z.object({
  type: z.literal("external_mcp.credentials.revoke.response"),
  payload: z.object({ requestId: z.string(), credentialId: z.string(), revoked: z.boolean() }),
});

export const ExternalMcpApprovalsDecideRequestSchema = z.object({
  type: z.literal("external_mcp.approvals.decide.request"),
  requestId: z.string(),
  approvalId: z.string().min(1).max(256),
  decision: z.enum(["approve", "deny"]),
  /** Required to approve. */
  permissions: ExternalMcpPermissionsSchema.optional(),
});

export const ExternalMcpApprovalsDecideResponseSchema = z.object({
  type: z.literal("external_mcp.approvals.decide.response"),
  payload: z.object({ requestId: z.string(), approvalId: z.string() }),
});

export const ExternalMcpApprovalCodesCreateRequestSchema = z.object({
  type: z.literal("external_mcp.approval_codes.create.request"),
  requestId: z.string(),
  permissions: ExternalMcpPermissionsSchema,
});

export const ExternalMcpApprovalCodesCreateResponseSchema = z.object({
  type: z.literal("external_mcp.approval_codes.create.response"),
  payload: z.object({ requestId: z.string(), code: z.string(), expiresAt: z.string() }),
});

export type ExternalMcpListenerStatus = z.infer<typeof ExternalMcpListenerStatusSchema>;
export type ExternalMcpTunnelStatus = z.infer<typeof ExternalMcpTunnelStatusSchema>;
export type ExternalMcpStatus = z.infer<typeof ExternalMcpStatusSchema>;
export type ExternalMcpAuthKind = z.infer<typeof ExternalMcpAuthKindSchema>;
export type ExternalMcpCredential = z.infer<typeof ExternalMcpCredentialSchema>;
export type ExternalMcpApproval = z.infer<typeof ExternalMcpApprovalSchema>;
export type ExternalMcpAccess = z.infer<typeof ExternalMcpAccessSchema>;

/**
 * Access presets the owner picks from. They expand into explicit permissions before they reach
 * the daemon, which stores only the permissions, so a preset that grows never widens old grants.
 */
export const EXTERNAL_MCP_PERMISSION_PRESETS = {
  read: ["daemon.read", "workspace.read"],
  orchestrate: ["daemon.read", "workspace.read", "workspace.write"],
  full: [
    "daemon.read",
    "workspace.read",
    "workspace.write",
    "workspace.manage",
    "automation.manage",
  ],
} as const satisfies Record<string, readonly DaemonPermission[]>;

export type ExternalMcpPermissionPreset = keyof typeof EXTERNAL_MCP_PERMISSION_PRESETS;

export const EXTERNAL_MCP_PERMISSION_PRESET_ORDER: readonly ExternalMcpPermissionPreset[] = [
  "read",
  "orchestrate",
  "full",
];

/** The preset whose permissions equal `permissions`, or null for a custom set. */
export function matchExternalMcpPermissionPreset(
  permissions: readonly DaemonPermission[],
): ExternalMcpPermissionPreset | null {
  const granted = new Set(permissions);
  for (const preset of EXTERNAL_MCP_PERMISSION_PRESET_ORDER) {
    const expected: readonly DaemonPermission[] = EXTERNAL_MCP_PERMISSION_PRESETS[preset];
    if (expected.length === granted.size && expected.every((p) => granted.has(p))) return preset;
  }
  return null;
}
