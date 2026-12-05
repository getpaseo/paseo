import { z } from "zod";
import { type DaemonPermission, DaemonPermissionSchema } from "./daemon-permissions.js";
import { TunnelExposureStateSchema, TunnelStabilitySchema } from "./tunnels.js";

export const MCP_SERVER_DEFAULT_LISTEN_HOST = "127.0.0.1";
export const MCP_SERVER_DEFAULT_PORT = 6770;

/**
 * The MCP Server listener. It always runs while the MCP Server is on and never shares the
 * daemon's own port. Binding 0.0.0.0 or putting a reverse proxy in front exposes it directly.
 */
export const McpServerListenerStatusSchema = z.object({
  host: z.string(),
  port: z.number().int(),
  state: z.enum(["stopped", "listening", "error"]),
  /** The MCP URL at the listener's own address. */
  url: z.string().nullable(),
  error: z.string().nullable(),
});

/** An optional tunnel that adds a public URL for the running listener. */
export const McpServerTunnelStatusSchema = z.object({
  providerId: z.string(),
  state: TunnelExposureStateSchema,
  url: z.string().nullable(),
  /** `ephemeral` URLs change when the tunnel restarts, which breaks saved app connections. */
  stability: TunnelStabilitySchema.nullable(),
  detail: z.string().nullable(),
  error: z.string().nullable(),
});

export const McpServerAuthSettingsSchema = z.object({
  oauth: z.boolean(),
  bearerTokens: z.boolean(),
  /** Permissions granted to unauthenticated requests when both OAuth and Bearer tokens are off. */
  defaultPermissions: z.array(DaemonPermissionSchema),
});

export const McpServerStatusSchema = z.object({
  enabled: z.boolean(),
  listener: McpServerListenerStatusSchema,
  tunnel: McpServerTunnelStatusSchema.nullable(),
  /** The owner's own URL for a reverse proxy or domain in front of the listener. */
  publicUrl: z.string().nullable(),
  /** Every MCP URL that works now, most public first. All of them can be used at once. */
  mcpUrls: z.array(z.string()),
  auth: McpServerAuthSettingsSchema,
});

export const McpServerAuthKindSchema = z.enum(["oauth", "token"]);

export const McpServerCredentialSchema = z.object({
  id: z.string(),
  label: z.string(),
  authKind: McpServerAuthKindSchema,
  permissions: z.array(DaemonPermissionSchema),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  /** Host of the redirect URI an OAuth app registered. */
  redirectHost: z.string().nullable(),
});

export const McpServerApprovalSchema = z.object({
  id: z.string(),
  clientName: z.string(),
  redirectHost: z.string(),
  /** Shown on both the sign-in page and in Paseo so the owner approves the right browser. */
  verificationCode: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
});

const McpServerPermissionsSchema = z.array(DaemonPermissionSchema).min(1).max(32);
const McpServerDefaultPermissionsSchema = z.array(DaemonPermissionSchema).max(32);

export const McpServerGetStatusRequestSchema = z.object({
  type: z.literal("mcp_server.get_status.request"),
  requestId: z.string(),
  observe: z.boolean().optional(),
});

export const McpServerGetStatusResponseSchema = z.object({
  type: z.literal("mcp_server.get_status.response"),
  payload: z.object({
    requestId: z.string(),
    status: McpServerStatusSchema,
    subscriptionId: z.string().optional(),
  }),
});

export const McpServerStatusChangedSchema = z.object({
  type: z.literal("mcp_server.status.changed"),
  payload: z.object({ subscriptionId: z.string(), status: McpServerStatusSchema }),
});

export const McpServerConfigureAuthPatchSchema = z.object({
  oauth: z.boolean().optional(),
  bearerTokens: z.boolean().optional(),
  defaultPermissions: McpServerDefaultPermissionsSchema.optional(),
});

/** Changes only the fields it carries. `null` clears the tunnel or public URL. */
export const McpServerConfigureRequestSchema = z.object({
  type: z.literal("mcp_server.configure.request"),
  requestId: z.string(),
  enabled: z.boolean().optional(),
  listenHost: z.string().trim().min(1).max(256).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  tunnelProviderId: z.string().min(1).max(256).nullable().optional(),
  publicUrl: z.string().min(1).max(2048).nullable().optional(),
  auth: McpServerConfigureAuthPatchSchema.optional(),
});

export const McpServerConfigureResponseSchema = z.object({
  type: z.literal("mcp_server.configure.response"),
  payload: z.object({ requestId: z.string(), status: McpServerStatusSchema }),
});

export const McpServerAccessListRequestSchema = z.object({
  type: z.literal("mcp_server.access.list.request"),
  requestId: z.string(),
  observe: z.boolean().optional(),
});

const McpServerAccessSchema = z.object({
  credentials: z.array(McpServerCredentialSchema),
  approvals: z.array(McpServerApprovalSchema),
});

export const McpServerAccessListResponseSchema = z.object({
  type: z.literal("mcp_server.access.list.response"),
  payload: McpServerAccessSchema.extend({
    requestId: z.string(),
    subscriptionId: z.string().optional(),
  }),
});

export const McpServerAccessChangedSchema = z.object({
  type: z.literal("mcp_server.access.changed"),
  payload: McpServerAccessSchema.extend({ subscriptionId: z.string() }),
});

export const McpServerTokensCreateRequestSchema = z.object({
  type: z.literal("mcp_server.tokens.create.request"),
  requestId: z.string(),
  label: z.string().trim().min(1).max(100),
  permissions: McpServerPermissionsSchema,
  expiresAt: z.string().optional(),
});

export const McpServerTokensCreateResponseSchema = z.object({
  type: z.literal("mcp_server.tokens.create.response"),
  payload: z.object({
    requestId: z.string(),
    credential: McpServerCredentialSchema,
    /** Shown once. The daemon keeps only its hash. */
    token: z.string(),
  }),
});

export const McpServerCredentialsRevokeRequestSchema = z.object({
  type: z.literal("mcp_server.credentials.revoke.request"),
  requestId: z.string(),
  credentialId: z.string().min(1).max(256),
});

export const McpServerCredentialsRevokeResponseSchema = z.object({
  type: z.literal("mcp_server.credentials.revoke.response"),
  payload: z.object({ requestId: z.string(), credentialId: z.string(), revoked: z.boolean() }),
});

export const McpServerApprovalsDecideRequestSchema = z.object({
  type: z.literal("mcp_server.approvals.decide.request"),
  requestId: z.string(),
  approvalId: z.string().min(1).max(256),
  decision: z.enum(["approve", "deny"]),
  /** Required to approve. */
  permissions: McpServerPermissionsSchema.optional(),
});

export const McpServerApprovalsDecideResponseSchema = z.object({
  type: z.literal("mcp_server.approvals.decide.response"),
  payload: z.object({ requestId: z.string(), approvalId: z.string() }),
});

export const McpServerApprovalCodesCreateRequestSchema = z.object({
  type: z.literal("mcp_server.approval_codes.create.request"),
  requestId: z.string(),
  permissions: McpServerPermissionsSchema,
});

export const McpServerApprovalCodesCreateResponseSchema = z.object({
  type: z.literal("mcp_server.approval_codes.create.response"),
  payload: z.object({ requestId: z.string(), code: z.string(), expiresAt: z.string() }),
});

export type McpServerListenerStatus = z.infer<typeof McpServerListenerStatusSchema>;
export type McpServerTunnelStatus = z.infer<typeof McpServerTunnelStatusSchema>;
export type McpServerAuthSettings = z.infer<typeof McpServerAuthSettingsSchema>;
export type McpServerConfigureAuthPatch = z.infer<typeof McpServerConfigureAuthPatchSchema>;
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;
export type McpServerAuthKind = z.infer<typeof McpServerAuthKindSchema>;
export type McpServerCredential = z.infer<typeof McpServerCredentialSchema>;
export type McpServerApproval = z.infer<typeof McpServerApprovalSchema>;
export type McpServerAccess = z.infer<typeof McpServerAccessSchema>;

/**
 * Access presets the owner picks from. They expand into explicit permissions before they reach
 * the daemon, which stores only the permissions, so a preset that grows never widens old grants.
 */
export const MCP_SERVER_PERMISSION_PRESETS = {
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

export type McpServerPermissionPreset = keyof typeof MCP_SERVER_PERMISSION_PRESETS;

export const MCP_SERVER_PERMISSION_PRESET_ORDER: readonly McpServerPermissionPreset[] = [
  "read",
  "orchestrate",
  "full",
];

/** The preset whose permissions equal `permissions`, or null for a custom set. */
export function matchMcpServerPermissionPreset(
  permissions: readonly DaemonPermission[],
): McpServerPermissionPreset | null {
  const granted = new Set(permissions);
  for (const preset of MCP_SERVER_PERMISSION_PRESET_ORDER) {
    const expected: readonly DaemonPermission[] = MCP_SERVER_PERMISSION_PRESETS[preset];
    if (expected.length === granted.size && expected.every((p) => granted.has(p))) return preset;
  }
  return null;
}
