import { z } from "zod";
import { type DaemonPermission, DaemonPermissionSchema } from "./daemon-permissions.js";
import { TunnelExposureStateSchema, TunnelStabilitySchema } from "./tunnels.js";

/** An optional tunnel that adds a public URL for the MCP Server. */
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
  /** Static tokens the owner created in Paseo work. */
  bearerTokens: z.boolean(),
  /**
   * Apps can sign in over OAuth 2.1, approved by the owner from a connected device. Missing from
   * daemons without `server_info.features.mcpServerOAuth`, where sign-in does not exist.
   */
  oauth: z.boolean().optional(),
  /** Permissions granted to every request while both `bearerTokens` and `oauth` are off. */
  defaultPermissions: z.array(DaemonPermissionSchema),
});

export const McpServerStatusSchema = z.object({
  enabled: z.boolean(),
  tunnel: McpServerTunnelStatusSchema.nullable(),
  /** The owner's own URL for a reverse proxy or domain in front of the daemon. */
  publicUrl: z.string().nullable(),
  /** Every MCP URL that works now, most public first. All of them can be used at once. */
  mcpUrls: z.array(z.string()),
  auth: McpServerAuthSettingsSchema,
});

/** `token`: created by the owner in Paseo. `oauth`: issued to an app the owner approved. */
export const McpServerAuthKindSchema = z.enum(["token", "oauth"]);

export const McpServerCredentialSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** Missing from daemons without `server_info.features.mcpServerOAuth`, which only have tokens. */
  authKind: McpServerAuthKindSchema.optional(),
  /** Where a signed-in app's browser returned after approval. Null for tokens. */
  redirectHost: z.string().nullable().optional(),
  permissions: z.array(DaemonPermissionSchema),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});

/** An app's sign-in waiting for the owner to approve or deny it. */
export const McpServerApprovalSchema = z.object({
  id: z.string(),
  clientName: z.string(),
  /** Where the app's browser returns once the owner decides. */
  redirectHost: z.string(),
  /** Shown on both the sign-in page and in Paseo, so the owner approves the right browser. */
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
  bearerTokens: z.boolean().optional(),
  oauth: z.boolean().optional(),
  defaultPermissions: McpServerDefaultPermissionsSchema.optional(),
});

/** Changes only the fields it carries. `null` clears the tunnel or public URL. */
export const McpServerConfigureRequestSchema = z.object({
  type: z.literal("mcp_server.configure.request"),
  requestId: z.string(),
  enabled: z.boolean().optional(),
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
  /** Sign-ins waiting for the owner. Missing from daemons without `mcpServerOAuth`. */
  approvals: z.array(McpServerApprovalSchema).optional(),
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

/** A one-time code the owner types into an app's sign-in page instead of approving in Paseo. */
export const McpServerApprovalCodesCreateRequestSchema = z.object({
  type: z.literal("mcp_server.approval_codes.create.request"),
  requestId: z.string(),
  permissions: McpServerPermissionsSchema,
});

export const McpServerApprovalCodesCreateResponseSchema = z.object({
  type: z.literal("mcp_server.approval_codes.create.response"),
  payload: z.object({ requestId: z.string(), code: z.string(), expiresAt: z.string() }),
});

export type McpServerTunnelStatus = z.infer<typeof McpServerTunnelStatusSchema>;
export type McpServerAuthSettings = z.infer<typeof McpServerAuthSettingsSchema>;
export type McpServerConfigureAuthPatch = z.infer<typeof McpServerConfigureAuthPatchSchema>;
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;
export type McpServerCredential = z.infer<typeof McpServerCredentialSchema>;
export type McpServerAccess = z.infer<typeof McpServerAccessSchema>;
export type McpServerAuthKind = z.infer<typeof McpServerAuthKindSchema>;
export type McpServerApproval = z.infer<typeof McpServerApprovalSchema>;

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
