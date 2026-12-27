import { z } from "zod";
import {
  DAEMON_PERMISSIONS,
  DaemonPermissionSchema,
  type DaemonPermission,
} from "./daemon-permissions.js";
import { EntityMetadataSchema } from "./entity-metadata.js";
import {
  HELLO_REJECTED_ACTION_LABEL_MAX,
  HELLO_REJECTED_ACTION_URL_MAX,
  parseHelloRejectedAction,
  type HelloRejectedAction,
  type HelloRejectedOpenUrlAction,
} from "./hello-rejected-action.js";
import { SessionScopeSchema, type SessionScope } from "./session-scope.js";

export {
  HELLO_REJECTED_ACTION_LABEL_MAX,
  HELLO_REJECTED_ACTION_URL_MAX,
  parseHelloRejectedAction,
  SessionScopeSchema,
  type HelloRejectedAction,
  type HelloRejectedOpenUrlAction,
  type SessionScope,
};

export const AccessModeSchema = z.enum(["open", "protected"]);
export type AccessMode = z.infer<typeof AccessModeSchema>;

export const AccessPolicySchema = z.object({
  mode: AccessModeSchema,
  relayRequiresAuth: z.boolean(),
  updatedAt: z.string(),
});
export type AccessPolicy = z.infer<typeof AccessPolicySchema>;

export const AccessAccountSummarySchema = z.object({
  id: z.string(),
  /** Software rather than a person. What an account may do comes only from its permissions. */
  service: z.boolean(),
  label: z.string(),
  avatarRevision: z.string().nullable(),
});
export type AccessAccountSummary = z.infer<typeof AccessAccountSummarySchema>;

export const AccessCredentialSummarySchema = z.object({
  id: z.string(),
  accountId: z.string(),
  alg: z.literal("ed25519"),
  publicKeyB64: z.string(),
  label: z.string(),
  clientType: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string(),
  revokedAt: z.string().nullable(),
});
export type AccessCredentialSummary = z.infer<typeof AccessCredentialSummarySchema>;

export const AccessAccountEntrySchema = AccessAccountSummarySchema.extend({
  permissions: z.array(DaemonPermissionSchema).optional(),
  /** Only an account manager receives it. */
  metadata: EntityMetadataSchema.optional(),
  createdAt: z.string().optional(),
  credentials: z.array(AccessCredentialSummarySchema).optional(),
});
export type AccessAccountEntry = z.infer<typeof AccessAccountEntrySchema>;

export const AccessInvitationTargetKindSchema = z.enum(["existing_account", "new_account"]);
export type AccessInvitationTargetKind = z.infer<typeof AccessInvitationTargetKindSchema>;

export const AccessInvitationSummarySchema = z.object({
  id: z.string(),
  targetKind: AccessInvitationTargetKindSchema,
  targetAccountId: z.string().nullable(),
  targetLabel: z.string().nullable(),
  targetPermissions: z.array(DaemonPermissionSchema).nullable(),
  expiresAt: z.string(),
  createdByAccountId: z.string(),
  createdAt: z.string(),
});
export type AccessInvitationSummary = z.infer<typeof AccessInvitationSummarySchema>;

export const AccessAvatarSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("default") }),
  // 512 KiB of image bytes is 699,052 base64 characters; the cap leaves headroom for padding.
  z.object({ type: z.literal("upload"), data: z.string().min(1).max(720_000) }),
]);
export type AccessAvatarSource = z.infer<typeof AccessAvatarSourceSchema>;

export const AccessAvatarPayloadSchema = z.object({
  data: z.string(),
  mimeType: z.string(),
});
export type AccessAvatarPayload = z.infer<typeof AccessAvatarPayloadSchema>;

export const ACCESS_PERMISSION_PRESETS = {
  owner: [...DAEMON_PERMISSIONS],
  collaborator: DAEMON_PERMISSIONS.filter(
    (permission) =>
      permission !== "daemon.manage" &&
      permission !== "access.manage" &&
      permission !== "tunnel.manage",
  ),
} as const satisfies Record<string, readonly DaemonPermission[]>;

export type AccessPermissionPreset = keyof typeof ACCESS_PERMISSION_PRESETS;

/** The built-in owner is the root of trust on a host. */
export const BUILT_IN_OWNER_ACCOUNT_ID = "owner";

/** Classifies a non-service account into the role shown in the app and CLI. */
export function classifyHumanAccountRole(account: {
  id: string;
  permissions?: readonly DaemonPermission[];
}): AccessPermissionPreset {
  return account.id === BUILT_IN_OWNER_ACCOUNT_ID || account.permissions?.includes("access.manage")
    ? "owner"
    : "collaborator";
}

export const AccessStatusGetRequestSchema = z.object({
  type: z.literal("access.status.get.request"),
  requestId: z.string(),
});

export const AccessStatusGetResponseSchema = z.object({
  type: z.literal("access.status.get.response"),
  payload: z.object({
    requestId: z.string(),
    policy: AccessPolicySchema,
    currentAccount: AccessAccountSummarySchema.extend({
      permissions: z.array(DaemonPermissionSchema),
    }),
  }),
});

export const AccessPolicySetRequestSchema = z.object({
  type: z.literal("access.policy.set.request"),
  requestId: z.string(),
  mode: AccessModeSchema.optional(),
  relayRequiresAuth: z.boolean().optional(),
});

export const AccessPolicySetResponseSchema = z.object({
  type: z.literal("access.policy.set.response"),
  payload: z.object({
    requestId: z.string(),
    policy: AccessPolicySchema,
    enrolledCredentialId: z.string().nullable().optional(),
    disconnectedSessionCount: z.number().int().nonnegative(),
  }),
});

export const AccessAccountsListRequestSchema = z.object({
  type: z.literal("access.accounts.list.request"),
  requestId: z.string(),
  observe: z.boolean().optional(),
});

export const AccessAccountsListResponseSchema = z.object({
  type: z.literal("access.accounts.list.response"),
  payload: z.object({
    requestId: z.string(),
    subscriptionId: z.string().optional(),
    accounts: z.array(AccessAccountEntrySchema),
    invitations: z.array(AccessInvitationSummarySchema).optional(),
  }),
});

export const AccessAccountsChangedSchema = z.object({
  type: z.literal("access.accounts.changed"),
  payload: z.object({
    subscriptionId: z.string(),
    accounts: z.array(AccessAccountEntrySchema),
    invitations: z.array(AccessInvitationSummarySchema).optional(),
  }),
});

export const AccessAccountUpdateRequestSchema = z.object({
  type: z.literal("access.account.update.request"),
  requestId: z.string(),
  accountId: z.string().min(1).optional(),
  label: z.string().trim().min(1).max(128).optional(),
  permissions: z.array(DaemonPermissionSchema).min(1).max(32).optional(),
  // Top-level keys replace; null removes the key.
  metadata: EntityMetadataSchema.optional(),
});

export const AccessAccountUpdateResponseSchema = z.object({
  type: z.literal("access.account.update.response"),
  payload: z.object({
    requestId: z.string(),
    account: AccessAccountEntrySchema,
  }),
});

export const AccessAccountAvatarSetRequestSchema = z.object({
  type: z.literal("access.account.avatar.set.request"),
  requestId: z.string(),
  accountId: z.string().min(1).optional(),
  source: AccessAvatarSourceSchema,
});

export const AccessAccountAvatarSetResponseSchema = z.object({
  type: z.literal("access.account.avatar.set.response"),
  payload: z.object({
    requestId: z.string(),
    accountId: z.string(),
    avatarRevision: z.string().nullable(),
  }),
});

export const AccessAccountAvatarGetRequestSchema = z.object({
  type: z.literal("access.account.avatar.get.request"),
  requestId: z.string(),
  accountId: z.string().min(1),
});

export const AccessAccountAvatarGetResponseSchema = z.object({
  type: z.literal("access.account.avatar.get.response"),
  payload: z.object({
    requestId: z.string(),
    accountId: z.string(),
    avatarRevision: z.string().nullable(),
    avatar: AccessAvatarPayloadSchema.nullable(),
  }),
});

export const AccessAccountRevokeRequestSchema = z.object({
  type: z.literal("access.account.revoke.request"),
  requestId: z.string(),
  accountId: z.string().min(1),
});

export const AccessAccountRevokeResponseSchema = z.object({
  type: z.literal("access.account.revoke.response"),
  payload: z.object({
    requestId: z.string(),
    accountId: z.string(),
    revoked: z.boolean(),
  }),
});

export const AccessAccountUpsertExternalRequestSchema = z.object({
  type: z.literal("access.account.upsert_external.request"),
  requestId: z.string(),
  provider: z.string().trim().min(1).max(128),
  subject: z.string().trim().min(1).max(256),
  label: z.string().trim().min(1).max(128),
  service: z.boolean().optional(),
  permissions: z.array(DaemonPermissionSchema).min(1).max(32),
  metadata: EntityMetadataSchema.optional(),
  allowReactivate: z.boolean().optional(),
});

export const AccessAccountUpsertExternalResponseSchema = z.object({
  type: z.literal("access.account.upsert_external.response"),
  payload: z.object({
    requestId: z.string(),
    account: AccessAccountEntrySchema,
  }),
});

export const AccessSessionEvictRequestSchema = z.object({
  type: z.literal("access.session.evict.request"),
  requestId: z.string(),
  sessionId: z.string().min(1).optional(),
  accountId: z.string().min(1).optional(),
});

export const AccessSessionEvictResponseSchema = z.object({
  type: z.literal("access.session.evict.response"),
  payload: z.object({
    requestId: z.string(),
    evicted: z.number().int().nonnegative(),
  }),
});

export const AccessSessionSetScopeRequestSchema = z.object({
  type: z.literal("access.session.set_scope.request"),
  requestId: z.string(),
  sessionId: z.string().min(1),
  scope: SessionScopeSchema.nullable(),
});

export const AccessSessionSetScopeResponseSchema = z.object({
  type: z.literal("access.session.set_scope.response"),
  payload: z.object({
    requestId: z.string(),
    sessionId: z.string(),
    updated: z.boolean(),
    scope: SessionScopeSchema.nullable(),
  }),
});

export const AccessCredentialRevokeRequestSchema = z.object({
  type: z.literal("access.credential.revoke.request"),
  requestId: z.string(),
  credentialId: z.string().min(1),
});

export const AccessCredentialRevokeResponseSchema = z.object({
  type: z.literal("access.credential.revoke.response"),
  payload: z.object({
    requestId: z.string(),
    credentialId: z.string(),
    revoked: z.boolean(),
  }),
});

export const AccessInvitationCreateRequestSchema = z.object({
  type: z.literal("access.invitation.create.request"),
  requestId: z.string(),
  targetKind: AccessInvitationTargetKindSchema,
  targetAccountId: z.string().min(1).optional(),
  targetLabel: z.string().trim().min(1).max(128).optional(),
  targetPermissions: z.array(DaemonPermissionSchema).min(1).max(32).optional(),
  expiresInMs: z.number().int().positive().optional(),
});

export const AccessInvitationCreateResponseSchema = z.object({
  type: z.literal("access.invitation.create.response"),
  payload: z.object({
    requestId: z.string(),
    invitation: AccessInvitationSummarySchema,
    /** Shown once. The daemon persists only its SHA-256 hash. */
    token: z.string(),
  }),
});

export const AccessInvitationListRequestSchema = z.object({
  type: z.literal("access.invitation.list.request"),
  requestId: z.string(),
});

export const AccessInvitationListResponseSchema = z.object({
  type: z.literal("access.invitation.list.response"),
  payload: z.object({
    requestId: z.string(),
    invitations: z.array(AccessInvitationSummarySchema),
  }),
});

export const AccessInvitationRevokeRequestSchema = z.object({
  type: z.literal("access.invitation.revoke.request"),
  requestId: z.string(),
  invitationId: z.string().min(1),
});

export const AccessInvitationRevokeResponseSchema = z.object({
  type: z.literal("access.invitation.revoke.response"),
  payload: z.object({
    requestId: z.string(),
    invitationId: z.string(),
    revoked: z.boolean(),
  }),
});

export type AccessStatusGetRequest = z.infer<typeof AccessStatusGetRequestSchema>;
export type AccessStatusGetResponse = z.infer<typeof AccessStatusGetResponseSchema>;
export type AccessPolicySetRequest = z.infer<typeof AccessPolicySetRequestSchema>;
export type AccessPolicySetResponse = z.infer<typeof AccessPolicySetResponseSchema>;
export type AccessAccountsListRequest = z.infer<typeof AccessAccountsListRequestSchema>;
export type AccessAccountsListResponse = z.infer<typeof AccessAccountsListResponseSchema>;
export type AccessAccountsChanged = z.infer<typeof AccessAccountsChangedSchema>;
export type AccessAccountUpdateRequest = z.infer<typeof AccessAccountUpdateRequestSchema>;
export type AccessAccountUpdateResponse = z.infer<typeof AccessAccountUpdateResponseSchema>;
export type AccessAccountAvatarSetRequest = z.infer<typeof AccessAccountAvatarSetRequestSchema>;
export type AccessAccountAvatarSetResponse = z.infer<typeof AccessAccountAvatarSetResponseSchema>;
export type AccessAccountAvatarGetRequest = z.infer<typeof AccessAccountAvatarGetRequestSchema>;
export type AccessAccountAvatarGetResponse = z.infer<typeof AccessAccountAvatarGetResponseSchema>;
export type AccessAccountRevokeRequest = z.infer<typeof AccessAccountRevokeRequestSchema>;
export type AccessAccountRevokeResponse = z.infer<typeof AccessAccountRevokeResponseSchema>;
export type AccessCredentialRevokeRequest = z.infer<typeof AccessCredentialRevokeRequestSchema>;
export type AccessCredentialRevokeResponse = z.infer<typeof AccessCredentialRevokeResponseSchema>;
export type AccessInvitationCreateRequest = z.infer<typeof AccessInvitationCreateRequestSchema>;
/** An invitation as a caller specifies it, without the RPC envelope. */
export type AccessInvitationRequest = Omit<AccessInvitationCreateRequest, "type" | "requestId">;
export type AccessInvitationCreateResponse = z.infer<typeof AccessInvitationCreateResponseSchema>;
export type AccessInvitationListRequest = z.infer<typeof AccessInvitationListRequestSchema>;
export type AccessInvitationListResponse = z.infer<typeof AccessInvitationListResponseSchema>;
export type AccessInvitationRevokeRequest = z.infer<typeof AccessInvitationRevokeRequestSchema>;
export type AccessInvitationRevokeResponse = z.infer<typeof AccessInvitationRevokeResponseSchema>;
export type AccessAccountUpsertExternalRequest = z.infer<
  typeof AccessAccountUpsertExternalRequestSchema
>;
/** Input for upserting an external account without the RPC envelope. */
export type AccessAccountUpsertExternalInput = Omit<
  AccessAccountUpsertExternalRequest,
  "type" | "requestId" | "permissions"
> & {
  permissions: readonly DaemonPermission[];
};
export type AccessAccountUpsertExternalResponse = z.infer<
  typeof AccessAccountUpsertExternalResponseSchema
>;
export type AccessSessionEvictRequest = z.infer<typeof AccessSessionEvictRequestSchema>;
export const HelloRejectedOpenUrlActionSchema = z.object({
  type: z.literal("open_url"),
  url: z.string().min(1).max(HELLO_REJECTED_ACTION_URL_MAX),
  label: z.string().min(1).max(HELLO_REJECTED_ACTION_LABEL_MAX).optional(),
});

export const HelloRejectedActionSchema = z.discriminatedUnion("type", [
  HelloRejectedOpenUrlActionSchema,
]);

export type AccessSessionEvictResponse = z.infer<typeof AccessSessionEvictResponseSchema>;
export type AccessSessionSetScopeRequest = z.infer<typeof AccessSessionSetScopeRequestSchema>;
export type AccessSessionSetScopeResponse = z.infer<typeof AccessSessionSetScopeResponseSchema>;
