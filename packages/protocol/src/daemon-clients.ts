import { z } from "zod";
import { DaemonPermissionSchema } from "./daemon-permissions.js";

export const WSClientTypeSchema = z.enum(["mobile", "browser", "cli", "mcp", "hub"]);
export type WSClientType = z.infer<typeof WSClientTypeSchema>;

export const HelloClientPlatformSchema = z.enum([
  "macos",
  "linux",
  "windows",
  "ios",
  "android",
  "web",
  "unknown",
]);
export type HelloClientPlatform = z.infer<typeof HelloClientPlatformSchema>;

export const HostDisplayNameSchema = z
  .string()
  .max(128)
  .regex(/\S/)
  .regex(/^[^\p{Cc}\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]+$/u);

export const HelloClientInfoSchema = z.object({
  name: z.string().max(128).optional(),
  platform: HelloClientPlatformSchema.optional(),
  // Optional additive wire fields; older clients omit them and older daemons ignore unknown keys.
  appKind: z.string().max(32).optional(),
  osName: z.string().max(48).optional(),
  osVersion: z.string().max(48).optional(),
  deviceModel: z.string().max(96).optional(),
  browserName: z.string().max(48).optional(),
});
export type HelloClientInfo = z.infer<typeof HelloClientInfoSchema>;

export const DaemonSessionTransportSchema = z.enum([
  "local_ipc",
  "local",
  "tailscale",
  "direct",
  "relay",
  "via",
  "hub",
]);
export type DaemonSessionTransport = z.infer<typeof DaemonSessionTransportSchema>;

export const DaemonSessionIpSourceSchema = z.enum(["direct", "relay"]);
export type DaemonSessionIpSource = z.infer<typeof DaemonSessionIpSourceSchema>;

export const DaemonSessionSummarySchema = z.object({
  sessionId: z.string(),
  deviceKey: z.string().optional(),
  principalId: z.string(),
  accountId: z.string().optional(),
  accountLabel: z.string().optional(),
  credentialId: z.string().nullable().optional(),
  isCurrentSession: z.boolean(),
  name: z.string().nullable(),
  platform: z.string().nullable(),
  clientType: WSClientTypeSchema,
  appKind: z.string().nullable().optional(),
  osName: z.string().nullable().optional(),
  osVersion: z.string().nullable().optional(),
  deviceModel: z.string().nullable().optional(),
  browserName: z.string().nullable().optional(),
  appVersion: z.string().nullable(),
  transport: DaemonSessionTransportSchema,
  remoteIp: z.string().nullable().optional(),
  ipSource: DaemonSessionIpSourceSchema.nullable().optional(),
  authMethod: z.string().nullable().optional(),
  viaSessionId: z.string().optional(),
  servesHostLink: z.boolean().optional(),
  permissions: z.array(DaemonPermissionSchema),
  connectedAt: z.string(),
  socketCount: z.number().int().nonnegative(),
});
export type DaemonSessionSummary = z.infer<typeof DaemonSessionSummarySchema>;

export const DaemonClientsSnapshotSchema = z.object({
  sessions: z.array(DaemonSessionSummarySchema),
});
export type DaemonClientsSnapshot = z.infer<typeof DaemonClientsSnapshotSchema>;

export const DaemonClientsListRequestSchema = z.object({
  type: z.literal("daemon.clients.list.request"),
  requestId: z.string(),
  observe: z.boolean().optional(),
  includeInternal: z.boolean().optional(),
});

export const DaemonClientsListResponseSchema = z.object({
  type: z.literal("daemon.clients.list.response"),
  payload: z.object({
    requestId: z.string(),
    subscriptionId: z.string().optional(),
    sessions: z.array(DaemonSessionSummarySchema),
  }),
});

export const DaemonClientsChangedSchema = z.object({
  type: z.literal("daemon.clients.changed"),
  payload: z.object({
    subscriptionId: z.string(),
    sessions: z.array(DaemonSessionSummarySchema),
  }),
});

export type DaemonClientsListRequest = z.infer<typeof DaemonClientsListRequestSchema>;
export type DaemonClientsListResponse = z.infer<typeof DaemonClientsListResponseSchema>;
export type DaemonClientsChanged = z.infer<typeof DaemonClientsChangedSchema>;
