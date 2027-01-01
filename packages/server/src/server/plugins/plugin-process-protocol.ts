import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  DaemonPermissionSchema,
  type DaemonPermission,
} from "@getpaseo/protocol/daemon-permissions";
import type {
  PluginAccessConnection,
  PluginAccount,
  PluginCallOrigin,
  PluginHookAgent,
  PluginNotificationSendResult,
  TunnelEvent,
  TunnelProviderStatus,
  TunnelTarget,
} from "@getpaseo/plugin/server";
import { UsageScopeSchema, type UsageScope } from "@getpaseo/plugin/server/usage";
import {
  WORKER_INSTANCE_OPERATIONS,
  WorkerInstanceRequestSchema,
  type WorkerInstanceMetadata,
  type WorkerInstanceRequest,
} from "../agent/provider-instances/worker.js";
import { ProviderConfigFieldSchema } from "@getpaseo/protocol/provider-config";
import type {
  ProviderCatalogOptions,
  ProviderCatalogRefreshMode,
  ProviderConnectRequest,
  ProviderEvent,
  ProviderInput,
  ProviderInstallationLaunch,
  ProviderStatusRequest,
  ProviderUpdateReport,
} from "@getpaseo/plugin/server/provider";
import {
  ProviderCatalogRefreshModeSchema,
  ProviderClientInfoSchema,
  ProviderUpdateReportSchema,
  ProviderEventSchema,
  ProviderInputSchema,
  ProviderLaunchSchema,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import {
  AuthSourceSchema,
  AuthenticationLinkSchema,
  type AuthSource,
} from "@getpaseo/protocol/messages";

/** Internal default permission for plugin RPCs and subscriptions that omit `permissions`. */
export const DEFAULT_PLUGIN_RPC_PERMISSIONS: readonly DaemonPermission[] = ["daemon.manage"];

/** Normalizes a contract's optional `permissions` declaration into a non-empty deduplicated list. */
export function normalizeContractPermissions(
  permissions: DaemonPermission | readonly DaemonPermission[] | undefined,
): DaemonPermission[] {
  if (permissions === undefined) return [...DEFAULT_PLUGIN_RPC_PERMISSIONS];
  const list = typeof permissions === "string" ? [permissions] : [...new Set(permissions)];
  return list.length > 0 ? list : [...DEFAULT_PLUGIN_RPC_PERMISSIONS];
}

/** Serializes a handler registry's declared permissions using the single default policy. */
export function buildContractPermissionsCatalog(
  entries: Iterable<
    readonly [
      string,
      { contract: { permissions?: DaemonPermission | readonly DaemonPermission[] } },
    ]
  >,
): Record<string, DaemonPermission[]> {
  const catalog: Record<string, DaemonPermission[]> = {};
  for (const [name, { contract }] of entries) {
    catalog[name] = normalizeContractPermissions(contract.permissions);
  }
  return catalog;
}

/** Builds a method-to-permissions map from a plugin's `ready` payload using the single default policy. */
export function buildContractPermissionsMap(
  names: readonly string[],
  declared: Record<string, DaemonPermission[]> | undefined,
): ReadonlyMap<string, readonly DaemonPermission[]> {
  const map = new Map<string, readonly DaemonPermission[]>();
  for (const name of names) {
    map.set(name, normalizeContractPermissions(declared?.[name]));
  }
  return map;
}

interface PluginProviderMetadataBase {
  requiresConfiguration?: boolean;
  catalogRefresh?: ProviderCatalogRefreshMode;
  authentication?: { sourceId: string; credentialType?: string };
  hasCatalogCacheKey?: boolean;
  hasStatus?: boolean;
  installation?: PluginProviderInstallationMetadata;
  launchWrap?: boolean;
  id: string;
  label: string;
  description?: string;
  iconPath?: string;
  docsUrl?: string;
}

type PluginProviderCommand = readonly [string, ...string[]];

/** Instance hooks travel with the command their arguments are added to, as in `ProviderRegistration`. */
export type PluginProviderMetadata = PluginProviderMetadataBase &
  (
    | { command?: PluginProviderCommand; instance?: undefined }
    | { command: PluginProviderCommand; instance: WorkerInstanceMetadata }
  );

export interface PluginProviderInstallationMetadata {
  installUrl?: string;
  updateUrl?: string;
  hasInspect: boolean;
  hasCheckForUpdates: boolean;
  hasUpdate?: boolean;
}

export interface PluginUsageSourceMetadata {
  id: string;
  label: string;
  provider?: string;
  providers?: string[];
  locatorEnvKeys?: string[];
  icon?: string;
  refresh?: "automatic" | "manual";
  cacheTtlMs?: number;
}

export interface PluginWorktreeManagerCapabilities {
  hasRemove: boolean;
  hasRestore: boolean;
}

export interface PluginAuthenticationSourceMetadata extends Omit<AuthSource, "status"> {
  credentialBindingKey?: string;
}

export interface PluginTunnelProviderMetadata {
  id: string;
  label: string;
  description?: string;
  docsUrl?: string;
}

export const TunnelTargetSchema: z.ZodType<TunnelTarget> = z
  .object({
    id: z.string().min(1),
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    label: z.string().optional(),
    slug: z.string().optional(),
  })
  .strip();

export const TunnelProviderStatusSchema: z.ZodType<TunnelProviderStatus> = z.discriminatedUnion(
  "status",
  [
    z
      .object({
        status: z.literal("available"),
        detail: z.string().optional(),
      })
      .strip(),
    z
      .object({
        status: z.literal("unavailable"),
        reason: z.string().min(1),
        installUrl: z.string().optional(),
        fixHint: z.string().optional(),
      })
      .strip(),
  ],
);

export const TunnelEventSchema: z.ZodType<TunnelEvent> = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("connecting"),
      detail: z.string().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("ready"),
      url: z.string().min(1),
      stability: z.enum(["ephemeral", "stable"]).optional(),
      detail: z.string().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("reconnecting"),
      reason: z.string().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("error"),
      message: z.string().min(1),
      recoverable: z.boolean().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("closed"),
      reason: z.string().optional(),
    })
    .strip(),
]);

export type PluginProcessRequest =
  | { type: "tool.call"; requestId: string; agent: PluginHookAgent; name: string; input: unknown }
  | { type: "tool.cancel"; requestId: string }
  | { type: "tools.detach"; agentId: string }
  | {
      type: "auth.call";
      requestId: string;
      sourceId: string;
      operation: "status" | "authenticate" | "acquire" | "disconnect" | "revoke";
      input: unknown;
    }
  | { type: "auth.cancel"; requestId: string }
  | { type: "auth.response"; requestId: string; output?: unknown; error?: string }
  | { type: "auth.changed"; sourceId: string }
  | {
      type: "provider.status";
      requestId: string;
      providerId: string;
      request: ProviderStatusRequest;
    }
  | {
      type: "provider.instance";
      requestId: string;
      providerId: string;
      request: WorkerInstanceRequest;
    }
  | {
      type: "provider.installation.inspect" | "provider.installation.update";
      requestId: string;
      providerId: string;
      request: { launch?: ProviderInstallationLaunch };
    }
  | {
      type: "provider.installation.check_updates";
      requestId: string;
      providerId: string;
      request: { launch?: ProviderInstallationLaunch; installedVersion?: string };
    }
  | { type: "provider.installation.cancel"; requestId: string }
  | {
      type: "initialize";
      pluginId: string;
      bundle: string;
      appVersion: string;
      pluginDirectory: string;
      settingsDirectory?: string;
      dataDir: string;
      host: { id: string; label: string };
    }
  | {
      type: "provider.catalog_key";
      requestId: string;
      providerId: string;
      options: ProviderCatalogOptions;
    }
  | {
      type: "hook";
      requestId: string;
      name: string;
      input: unknown;
      account?: PluginAccount;
      origin?: PluginCallOrigin;
    }
  | { type: "hook.cancel"; requestId: string }
  | {
      type: "worktree.create";
      requestId: string;
      request: unknown;
      account?: PluginAccount;
      origin?: PluginCallOrigin;
    }
  | {
      type: "worktree.remove";
      requestId: string;
      request: unknown;
      account?: PluginAccount;
      origin?: PluginCallOrigin;
    }
  | {
      type: "worktree.restore";
      requestId: string;
      request: unknown;
      account?: PluginAccount;
      origin?: PluginCallOrigin;
    }
  | { type: "worktree.cancel"; requestId: string }
  | { type: "tunnel.status"; requestId: string; providerId: string }
  | { type: "tunnel.status.cancel"; requestId: string }
  | { type: "tunnel.open"; exposureId: string; providerId: string; target: TunnelTarget }
  | { type: "tunnel.close"; exposureId: string }
  | {
      type: "access.authenticate";
      requestId: string;
      authenticatorId: string;
      connection: PluginAccessConnection;
    }
  | { type: "access.authenticate.cancel"; requestId: string }
  | { type: "usage.fetch"; requestId: string; sourceId: string; input: unknown }
  | { type: "usage.discover"; requestId: string; sourceId: string; scope: UsageScope }
  | {
      type: "invoke";
      requestId: string;
      method: string;
      input: unknown;
      callScopeId?: string;
      account?: PluginAccount;
      origin?: PluginCallOrigin;
    }
  | {
      type: "subscribe";
      requestId: string;
      subscriptionId: string;
      method: string;
      input: unknown;
      callScopeId?: string;
      account?: PluginAccount;
      origin?: PluginCallOrigin;
    }
  | { type: "unsubscribe"; subscriptionId: string }
  | {
      type: "provider.connect";
      providerId: string;
      connectionId: string;
      request: ProviderConnectRequest;
    }
  | {
      type: "provider.send";
      connectionId: string;
      acceptanceId: string;
      input: ProviderInput;
    }
  | { type: "provider.close"; connectionId: string }
  | { type: "notification.result"; requestId: string; result: PluginNotificationSendResult }
  | { type: "notification.error"; requestId: string; error: string }
  | { type: "shutdown" }
  | { type: "paseo_frame"; data: string | Uint8Array; isBinary: boolean; callScopeId?: string }
  | { type: "paseo_close"; callScopeId?: string };

export type PluginProcessMessage =
  | {
      type: "auth.request";
      requestId: string;
      operation: "acquire" | "publish" | "input" | "commit" | "saved" | "changed";
      input: unknown;
    }
  | { type: "auth.abort"; requestId: string }
  | { type: "settings.changed"; settingsId: string }
  | { type: "hooks.changed"; hooks: string[] }
  | {
      type: "worktree_manager.changed";
      worktreeManager: PluginWorktreeManagerCapabilities | null;
    }
  | {
      type: "tunnel_providers.changed";
      tunnelProviders: PluginTunnelProviderMetadata[];
    }
  | {
      type: "access_authenticators.changed";
      ids: string[];
    }
  | {
      type: "ready";
      methods: string[];
      subscriptions?: string[];
      methodPermissions?: Record<string, DaemonPermission[]>;
      subscriptionPermissions?: Record<string, DaemonPermission[]>;
      providers: PluginProviderMetadata[];
      usageSources?: PluginUsageSourceMetadata[];
      authenticationSources?: PluginAuthenticationSourceMetadata[];
      hooks?: string[];
      worktreeManager?: PluginWorktreeManagerCapabilities | null;
      tunnelProviders?: PluginTunnelProviderMetadata[];
      accessAuthenticators?: string[];
    }
  | { type: "tunnel.event"; exposureId: string; event: TunnelEvent }
  | { type: "tunnel.closed"; exposureId: string; error?: string }
  | { type: "result"; requestId: string; output: unknown }
  | { type: "error"; requestId: string; error: string }
  | { type: "provider.installation.report"; requestId: string; report: ProviderUpdateReport }
  | { type: "fatal"; error: string }
  | { type: "subscription.event"; subscriptionId: string; event: unknown }
  | { type: "subscription.closed"; subscriptionId: string; error?: string }
  | {
      type: "provider.connected";
      connectionId: string;
      version: number;
      capabilities: readonly string[];
    }
  | { type: "provider.connect_failed"; connectionId: string; error: string }
  | { type: "provider.accepted"; connectionId: string; acceptanceId: string }
  | {
      type: "provider.rejected";
      connectionId: string;
      acceptanceId: string;
      error: string;
    }
  | { type: "provider.event"; connectionId: string; event: ProviderEvent }
  | { type: "provider.closed"; connectionId: string; error?: string }
  | { type: "notification.send"; requestId: string; input: unknown }
  | { type: "paseo_frame"; data: string | Uint8Array; isBinary: boolean; callScopeId?: string }
  | { type: "paseo_close"; callScopeId?: string };

const pluginAccountSchema = z
  .object({
    id: z.string().min(1),
    service: z.boolean(),
    label: z.string(),
    permissions: z.array(DaemonPermissionSchema),
    metadata: z.record(z.string(), z.custom<JsonValue>()),
  })
  .strict();

const pluginCallOriginSchema = z
  .object({
    sessionId: z.string().optional(),
    agentId: z.string().optional(),
    scheduleId: z.string().optional(),
    transport: z.enum(["local_ipc", "direct", "relay", "hub", "plugin"]).optional(),
    sessionMetadata: z.record(z.string(), z.custom<JsonValue>()).optional(),
  })
  .strict();

const permissionsByMethodSchema = z.record(z.string(), z.array(DaemonPermissionSchema));

const hooksSchema = z.array(z.string());
const worktreeManagerCapabilitiesSchema = z
  .object({
    hasRemove: z.boolean(),
    hasRestore: z.boolean(),
  })
  .strict();

const pluginAccessConnectionSchema: z.ZodType<PluginAccessConnection> = z
  .object({
    transport: z.enum(["direct", "tailscale", "relay", "http"]),
    peer: z.enum(["loopback", "local_ipc", "external"]),
    remoteAddress: z.string().optional(),
    host: z.string().optional(),
    origin: z.string().optional(),
    userAgent: z.string().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    auth: z
      .object({
        kind: z.literal("plugin"),
        pluginId: z.string().optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .optional(),
    clientId: z.string().optional(),
    clientType: z.string().optional(),
  })
  .strict();

const tunnelProviderMetadataSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
    docsUrl: z.string().optional(),
  })
  .strict();

const pluginAuthenticationSourceMetadataSchema = AuthSourceSchema.omit({ status: true }).extend({
  credentialBindingKey: z.string().min(1).optional(),
});

const providerMetadataFields = {
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  iconPath: z.string().optional(),
  docsUrl: z.string().optional(),
  requiresConfiguration: z.boolean().optional(),
  catalogRefresh: ProviderCatalogRefreshModeSchema.optional(),
  authentication: AuthenticationLinkSchema.optional(),
  hasCatalogCacheKey: z.boolean().optional(),
  hasStatus: z.boolean().optional(),
  installation: z
    .object({
      installUrl: z.string().optional(),
      updateUrl: z.string().optional(),
      hasInspect: z.boolean(),
      hasCheckForUpdates: z.boolean(),
      hasUpdate: z.boolean().optional(),
    })
    .strict()
    .optional(),
  launchWrap: z.boolean().optional(),
};
const providerCommandSchema = z.tuple([z.string().min(1)], z.string());
// Instance hooks arrive with the command their arguments are added to.
const providerMetadataSchema = z.union([
  z
    .object({
      ...providerMetadataFields,
      command: providerCommandSchema,
      instance: z
        .object({
          fields: z.array(ProviderConfigFieldSchema).optional(),
          operations: z.array(z.enum(WORKER_INSTANCE_OPERATIONS)),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...providerMetadataFields,
      command: providerCommandSchema.optional(),
      instance: z.undefined().optional(),
    })
    .strict(),
]);
const usageSourceMetadataSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    provider: z.string().min(1).optional(),
    providers: z.array(z.string().trim().min(1)).optional(),
    locatorEnvKeys: z.array(z.string().trim().min(1)).optional(),
    icon: z.string().optional(),
    refresh: z.enum(["automatic", "manual"]).optional(),
    cacheTtlMs: z.number().finite().positive().optional(),
  })
  .strict();
const ProviderInstallationLaunchSchema = ProviderLaunchSchema.extend({
  resolved: z.boolean(),
}).strict();

const providerConnectRequestSchema = z
  .object({
    launch: ProviderLaunchSchema.optional(),
    clientInfo: ProviderClientInfoSchema.optional(),
    versions: z.array(z.number().int().positive()),
    capabilities: z.array(z.string()),
  })
  .strict();
const frameFields = {
  data: z.union([z.string(), z.instanceof(Uint8Array)]),
  isBinary: z.boolean(),
  callScopeId: z.string().min(1).optional(),
};

export const PluginProcessRequestSchema: z.ZodType<PluginProcessRequest> = z.discriminatedUnion(
  "type",
  [
    z
      .object({
        type: z.literal("tool.call"),
        requestId: z.string(),
        agent: z
          .object({
            id: z.string(),
            workspaceId: z.string().nullable(),
            parentAgentId: z.string().nullable(),
            provider: z.string(),
            cwd: z.string(),
            title: z.string().nullable(),
            background: z.boolean(),
            metadata: z.record(z.string(), z.custom<JsonValue>()),
          })
          .strict(),
        name: z.string(),
        input: z.unknown(),
      })
      .strict(),
    z.object({ type: z.literal("tool.cancel"), requestId: z.string() }).strict(),
    z.object({ type: z.literal("tools.detach"), agentId: z.string() }).strict(),
    z
      .object({
        type: z.literal("auth.call"),
        requestId: z.string(),
        sourceId: z.string(),
        operation: z.enum(["status", "authenticate", "acquire", "disconnect", "revoke"]),
        input: z.unknown(),
      })
      .strict(),
    z.object({ type: z.literal("auth.cancel"), requestId: z.string() }).strict(),
    z
      .object({
        type: z.literal("auth.response"),
        requestId: z.string(),
        output: z.unknown().optional(),
        error: z.string().optional(),
      })
      .strict(),
    z.object({ type: z.literal("auth.changed"), sourceId: z.string() }).strict(),
    z
      .object({
        type: z.literal("provider.status"),
        requestId: z.string().min(1),
        providerId: z.string().min(1),
        request: z.object({ launch: ProviderLaunchSchema.optional() }).strict(),
      })
      .strict(),
    z
      .object({
        type: z.enum(["provider.installation.inspect", "provider.installation.update"]),
        requestId: z.string().min(1),
        providerId: z.string().min(1),
        request: z.object({ launch: ProviderInstallationLaunchSchema.optional() }).strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.installation.check_updates"),
        requestId: z.string().min(1),
        providerId: z.string().min(1),
        request: z
          .object({
            launch: ProviderInstallationLaunchSchema.optional(),
            installedVersion: z.string().optional(),
          })
          .strict(),
      })
      .strict(),
    z.object({ type: z.literal("provider.installation.cancel"), requestId: z.string() }).strict(),
    z
      .object({
        type: z.literal("initialize"),
        pluginId: z.string().min(1),
        bundle: z.string(),
        appVersion: z.string(),
        pluginDirectory: z.string(),
        settingsDirectory: z.string().optional(),
        dataDir: z.string().min(1),
        host: z.object({ id: z.string().min(1), label: z.string() }).strict(),
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.instance"),
        requestId: z.string().min(1),
        providerId: z.string().min(1),
        request: WorkerInstanceRequestSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.catalog_key"),
        requestId: z.string().min(1),
        providerId: z.string().min(1),
        options: z.discriminatedUnion("scope", [
          z
            .object({
              scope: z.literal("global"),
              force: z.boolean().optional(),
              launch: ProviderLaunchSchema.optional(),
            })
            .strict(),
          z
            .object({
              scope: z.literal("workspace"),
              cwd: z.string(),
              force: z.boolean().optional(),
              launch: ProviderLaunchSchema.optional(),
            })
            .strict(),
        ]),
      })
      .strict(),
    z
      .object({
        type: z.literal("hook"),
        requestId: z.string(),
        name: z.string(),
        input: z.unknown(),
        account: pluginAccountSchema.optional(),
        origin: pluginCallOriginSchema.optional(),
      })
      .strict(),
    z.object({ type: z.literal("hook.cancel"), requestId: z.string() }).strict(),
    z
      .object({
        type: z.enum(["worktree.create", "worktree.remove", "worktree.restore"]),
        requestId: z.string().min(1),
        request: z.unknown(),
        account: pluginAccountSchema.optional(),
        origin: pluginCallOriginSchema.optional(),
      })
      .strict(),
    z.object({ type: z.literal("worktree.cancel"), requestId: z.string().min(1) }).strict(),
    z
      .object({
        type: z.literal("tunnel.status"),
        requestId: z.string().min(1),
        providerId: z.string().min(1),
      })
      .strict(),
    z.object({ type: z.literal("tunnel.status.cancel"), requestId: z.string().min(1) }).strict(),
    z
      .object({
        type: z.literal("tunnel.open"),
        exposureId: z.string().min(1),
        providerId: z.string().min(1),
        target: TunnelTargetSchema,
      })
      .strict(),
    z.object({ type: z.literal("tunnel.close"), exposureId: z.string().min(1) }).strict(),
    z
      .object({
        type: z.literal("access.authenticate"),
        requestId: z.string().min(1),
        authenticatorId: z.string().min(1),
        connection: pluginAccessConnectionSchema,
      })
      .strict(),
    z
      .object({ type: z.literal("access.authenticate.cancel"), requestId: z.string().min(1) })
      .strict(),
    z
      .object({
        type: z.literal("usage.fetch"),
        requestId: z.string(),
        sourceId: z.string(),
        input: z.unknown(),
      })
      .strict(),
    z
      .object({
        type: z.literal("usage.discover"),
        requestId: z.string(),
        sourceId: z.string(),
        scope: UsageScopeSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("invoke"),
        requestId: z.string().min(1),
        method: z.string().min(1),
        input: z.unknown(),
        callScopeId: z.string().min(1).optional(),
        account: pluginAccountSchema.optional(),
        origin: pluginCallOriginSchema.optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("subscribe"),
        requestId: z.string().min(1),
        subscriptionId: z.string().min(1),
        method: z.string().min(1),
        input: z.unknown(),
        callScopeId: z.string().min(1).optional(),
        account: pluginAccountSchema.optional(),
        origin: pluginCallOriginSchema.optional(),
      })
      .strict(),
    z.object({ type: z.literal("unsubscribe"), subscriptionId: z.string().min(1) }).strict(),
    z
      .object({
        type: z.literal("provider.connect"),
        providerId: z.string().min(1),
        connectionId: z.string().min(1),
        request: providerConnectRequestSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.send"),
        connectionId: z.string().min(1),
        acceptanceId: z.string().min(1),
        input: ProviderInputSchema,
      })
      .strict(),
    z.object({ type: z.literal("provider.close"), connectionId: z.string().min(1) }).strict(),
    z
      .object({
        type: z.literal("notification.result"),
        requestId: z.string().min(1),
        result: z.discriminatedUnion("status", [
          z
            .object({
              status: z.literal("sent"),
              notificationId: z.string().min(1),
            })
            .strict(),
          z.object({ status: z.literal("suppressed"), reason: z.literal("focused") }).strict(),
          z.object({ status: z.literal("deduplicated") }).strict(),
          z.object({ status: z.literal("rate_limited") }).strict(),
        ]),
      })
      .strict(),
    z
      .object({
        type: z.literal("notification.error"),
        requestId: z.string().min(1),
        error: z.string(),
      })
      .strict(),
    z.object({ type: z.literal("shutdown") }).strict(),
    z.object({ type: z.literal("paseo_frame"), ...frameFields }).strict(),
    z
      .object({ type: z.literal("paseo_close"), callScopeId: z.string().min(1).optional() })
      .strict(),
  ],
);

export const PluginProcessMessageSchema: z.ZodType<PluginProcessMessage> = z.discriminatedUnion(
  "type",
  [
    z
      .object({
        type: z.literal("auth.request"),
        requestId: z.string(),
        operation: z.enum(["acquire", "publish", "input", "commit", "saved", "changed"]),
        input: z.unknown(),
      })
      .strict(),
    z.object({ type: z.literal("auth.abort"), requestId: z.string() }).strict(),
    z.object({ type: z.literal("settings.changed"), settingsId: z.string() }).strict(),
    z.object({ type: z.literal("hooks.changed"), hooks: hooksSchema }).strict(),
    z
      .object({
        type: z.literal("worktree_manager.changed"),
        worktreeManager: worktreeManagerCapabilitiesSchema.nullable(),
      })
      .strict(),
    z
      .object({
        type: z.literal("tunnel_providers.changed"),
        tunnelProviders: z.array(tunnelProviderMetadataSchema),
      })
      .strict(),
    z
      .object({
        type: z.literal("access_authenticators.changed"),
        ids: z.array(z.string().min(1)),
      })
      .strict(),
    z
      .object({
        type: z.literal("ready"),
        methods: z.array(z.string()),
        subscriptions: z.array(z.string()).optional(),
        methodPermissions: permissionsByMethodSchema.optional(),
        subscriptionPermissions: permissionsByMethodSchema.optional(),
        providers: z.array(providerMetadataSchema),
        usageSources: z.array(usageSourceMetadataSchema).optional(),
        authenticationSources: z.array(pluginAuthenticationSourceMetadataSchema).optional(),
        hooks: hooksSchema.optional(),
        worktreeManager: worktreeManagerCapabilitiesSchema.nullable().optional(),
        tunnelProviders: z.array(tunnelProviderMetadataSchema).optional(),
        accessAuthenticators: z.array(z.string().min(1)).optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("tunnel.event"),
        exposureId: z.string().min(1),
        event: TunnelEventSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("tunnel.closed"),
        exposureId: z.string().min(1),
        error: z.string().optional(),
      })
      .strict(),
    z
      .object({ type: z.literal("result"), requestId: z.string().min(1), output: z.unknown() })
      .strict(),
    z
      .object({ type: z.literal("error"), requestId: z.string().min(1), error: z.string() })
      .strict(),
    z
      .object({
        type: z.literal("provider.installation.report"),
        requestId: z.string().min(1),
        report: ProviderUpdateReportSchema,
      })
      .strict(),
    z.object({ type: z.literal("fatal"), error: z.string() }).strict(),
    z
      .object({
        type: z.literal("subscription.event"),
        subscriptionId: z.string().min(1),
        event: z.unknown(),
      })
      .strict(),
    z
      .object({
        type: z.literal("subscription.closed"),
        subscriptionId: z.string().min(1),
        error: z.string().optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.connected"),
        connectionId: z.string().min(1),
        version: z.number().int().positive(),
        capabilities: z.array(z.string()),
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.connect_failed"),
        connectionId: z.string().min(1),
        error: z.string(),
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.accepted"),
        connectionId: z.string().min(1),
        acceptanceId: z.string().min(1),
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.rejected"),
        connectionId: z.string().min(1),
        acceptanceId: z.string().min(1),
        error: z.string(),
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.event"),
        connectionId: z.string().min(1),
        event: ProviderEventSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("provider.closed"),
        connectionId: z.string().min(1),
        error: z.string().optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal("notification.send"),
        requestId: z.string().min(1),
        input: z.unknown(),
      })
      .strict(),
    z.object({ type: z.literal("paseo_frame"), ...frameFields }).strict(),
    z
      .object({ type: z.literal("paseo_close"), callScopeId: z.string().min(1).optional() })
      .strict(),
  ],
);

type ObjectValidator = (obj: Record<string, unknown>) => boolean;
type ValueValidator = (value: unknown) => boolean;
type OptionalFieldSpec = readonly [string, ValueValidator];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

function ownKeyCount(obj: Record<string, unknown>): number {
  let count = 0;
  for (const _ in obj) count += 1;
  return count;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isArrayOf(value: unknown, predicate: ValueValidator): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!predicate(value[i])) return false;
  }
  return true;
}

function isStringArray(value: unknown): boolean {
  return isArrayOf(value, isString);
}

function isNonEmptyStringArray(value: unknown): boolean {
  return isArrayOf(value, isNonEmptyString);
}

function isPositiveIntArray(value: unknown): boolean {
  return isArrayOf(value, isPositiveInt);
}

function isStringRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key in value) {
    if (key === "__proto__" || typeof value[key] !== "string") return false;
  }
  return true;
}

function isAnyRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key in value) {
    if (key === "__proto__") return false;
  }
  return true;
}

function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "boolean") return true;
  if (type === "number") return Number.isFinite(value);
  if (type !== "object" || depth > 64) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!isJsonValue(value[i], depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(value).length !== 0) return false;
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (key === "__proto__" || !isJsonValue(record[key], depth + 1)) return false;
  }
  return true;
}

function isJsonObject(value: unknown): boolean {
  return isPlainObject(value) && isJsonValue(value);
}

function isNonEmptyStringTuple(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0 || !isNonEmptyString(value[0])) return false;
  for (let i = 1; i < value.length; i += 1) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

function checkOptFields(
  obj: Record<string, unknown>,
  baseCount: number,
  fields: readonly OptionalFieldSpec[],
): boolean {
  let expected = baseCount;
  for (let i = 0; i < fields.length; i += 1) {
    const [key, predicate] = fields[i];
    if (Object.hasOwn(obj, key)) {
      const value = obj[key];
      if (value !== undefined && !predicate(value)) return false;
      expected += 1;
    }
  }
  return ownKeyCount(obj) === expected;
}

function dispatchObject(
  value: unknown,
  key: string,
  table: Readonly<Record<string, ObjectValidator>>,
): boolean {
  if (!isPlainObject(value)) return false;
  const tag = value[key];
  if (typeof tag !== "string" || !Object.hasOwn(table, tag)) return false;
  return table[tag](value);
}

function isWorktreeManagerCapabilities(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.hasRemove === "boolean" &&
    typeof value.hasRestore === "boolean" &&
    ownKeyCount(value) === 2
  );
}

const TUNNEL_PROVIDER_METADATA_OPT: readonly OptionalFieldSpec[] = [
  ["description", isString],
  ["docsUrl", isString],
];

function isTunnelProviderMetadata(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    checkOptFields(value, 2, TUNNEL_PROVIDER_METADATA_OPT)
  );
}

const PROVIDER_INSTALLATION_METADATA_OPT: readonly OptionalFieldSpec[] = [
  ["installUrl", isString],
  ["updateUrl", isString],
  ["hasUpdate", isBoolean],
];

function isProviderInstallationMetadata(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.hasInspect === "boolean" &&
    typeof value.hasCheckForUpdates === "boolean" &&
    checkOptFields(value, 2, PROVIDER_INSTALLATION_METADATA_OPT)
  );
}

const PROVIDER_METADATA_OPT: readonly OptionalFieldSpec[] = [
  ["description", isString],
  ["iconPath", isString],
  ["docsUrl", isString],
  ["requiresConfiguration", isBoolean],
  ["catalogRefresh", (v) => v === "background" || v === "on_demand"],
  ["hasCatalogCacheKey", isBoolean],
  ["hasStatus", isBoolean],
  ["installation", isProviderInstallationMetadata],
  ["command", isNonEmptyStringTuple],
  ["launchWrap", isBoolean],
];

function isProviderMetadata(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    checkOptFields(value, 2, PROVIDER_METADATA_OPT)
  );
}

const USAGE_SOURCE_METADATA_OPT: readonly OptionalFieldSpec[] = [
  ["provider", isNonEmptyString],
  ["providers", isNonEmptyStringArray],
  ["icon", isString],
  ["refresh", (v) => v === "automatic" || v === "manual"],
  ["cacheTtlMs", isPositiveFiniteNumber],
];

function isUsageSourceMetadata(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.label) &&
    checkOptFields(value, 2, USAGE_SOURCE_METADATA_OPT)
  );
}

const OPT_DETAIL: readonly OptionalFieldSpec[] = [["detail", isString]];
const OPT_REASON: readonly OptionalFieldSpec[] = [["reason", isString]];
const OPT_RECOVERABLE: readonly OptionalFieldSpec[] = [["recoverable", isBoolean]];
const OPT_TUNNEL_READY: readonly OptionalFieldSpec[] = [
  ["stability", (v) => v === "ephemeral" || v === "stable"],
  ["detail", isString],
];

const TUNNEL_EVENT_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  connecting: (v) => checkOptFields(v, 1, OPT_DETAIL),
  ready: (v) => isNonEmptyString(v.url) && checkOptFields(v, 2, OPT_TUNNEL_READY),
  reconnecting: (v) => checkOptFields(v, 1, OPT_REASON),
  closed: (v) => checkOptFields(v, 1, OPT_REASON),
  error: (v) => isNonEmptyString(v.message) && checkOptFields(v, 2, OPT_RECOVERABLE),
};

function isStrictTunnelEvent(value: unknown): boolean {
  return dispatchObject(value, "type", TUNNEL_EVENT_VALIDATORS);
}

const TUNNEL_TARGET_OPT: readonly OptionalFieldSpec[] = [
  ["label", isString],
  ["slug", isString],
];

function isStrictTunnelTarget(value: unknown): boolean {
  if (!isPlainObject(value) || !isNonEmptyString(value.id) || !isNonEmptyString(value.host)) {
    return false;
  }
  const port = value.port;
  return (
    typeof port === "number" &&
    Number.isSafeInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    checkOptFields(value, 3, TUNNEL_TARGET_OPT)
  );
}

function isStrictProviderUpdateReport(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    (value.type === "stdout" || value.type === "stderr" || value.type === "message") &&
    typeof value.text === "string" &&
    ownKeyCount(value) === 2
  );
}

function isStrictProviderLaunch(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.command) &&
    isStringArray(value.args) &&
    isStringRecord(value.env) &&
    ownKeyCount(value) === 3
  );
}

function isProviderInstallationLaunch(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.command) &&
    isStringArray(value.args) &&
    isStringRecord(value.env) &&
    typeof value.resolved === "boolean" &&
    ownKeyCount(value) === 4
  );
}

const OPT_TITLE_NONEMPTY: readonly OptionalFieldSpec[] = [["title", isNonEmptyString]];

function isStrictProviderClientInfo(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.name) &&
    isNonEmptyString(value.version) &&
    checkOptFields(value, 2, OPT_TITLE_NONEMPTY)
  );
}

const OPT_LAUNCH: readonly OptionalFieldSpec[] = [["launch", isStrictProviderLaunch]];
const OPT_INSTALL_LAUNCH: readonly OptionalFieldSpec[] = [["launch", isProviderInstallationLaunch]];
const OPT_CHECK_UPDATES: readonly OptionalFieldSpec[] = [
  ["launch", isProviderInstallationLaunch],
  ["installedVersion", isString],
];
const OPT_USAGE_SESSION: readonly OptionalFieldSpec[] = [
  ["model", isString],
  ["launch", isStrictProviderLaunch],
  ["offline", isBoolean],
];

const USAGE_SCOPE_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  global: (v) => checkOptFields(v, 1, OPT_LAUNCH),
  session: (v) =>
    typeof v.provider === "string" &&
    isStringRecord(v.env) &&
    checkOptFields(v, 3, OPT_USAGE_SESSION),
};

function isStrictUsageScope(value: unknown): boolean {
  return dispatchObject(value, "kind", USAGE_SCOPE_VALIDATORS);
}

function isStrictPersistence(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonNegativeInt(value.version) &&
    Object.hasOwn(value, "data") &&
    isJsonValue(value.data) &&
    ownKeyCount(value) === 2
  );
}

const OPT_MCP_STDIO: readonly OptionalFieldSpec[] = [
  ["args", isStringArray],
  ["env", isStringRecord],
  ["alwaysLoad", isBoolean],
];
const OPT_MCP_HTTP: readonly OptionalFieldSpec[] = [
  ["headers", isStringRecord],
  ["alwaysLoad", isBoolean],
];

const MCP_SERVER_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  stdio: (v) => typeof v.command === "string" && checkOptFields(v, 2, OPT_MCP_STDIO),
  http: (v) => typeof v.url === "string" && checkOptFields(v, 2, OPT_MCP_HTTP),
  sse: (v) => typeof v.url === "string" && checkOptFields(v, 2, OPT_MCP_HTTP),
};

function isStrictMcpServer(value: unknown): boolean {
  return dispatchObject(value, "type", MCP_SERVER_VALIDATORS);
}

function isStrictMcpServerRecord(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key in value) {
    if (key === "__proto__" || !isStrictMcpServer(value[key])) return false;
  }
  return true;
}

function isStrictPreapprovedItem(item: unknown): boolean {
  return (
    isPlainObject(item) &&
    item.kind === "mcp" &&
    isNonEmptyString(item.server) &&
    isNonEmptyString(item.tool) &&
    ownKeyCount(item) === 3
  );
}

function isStrictToolPolicy(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    ownKeyCount(value) === 1 &&
    isArrayOf(value.preapproved, isStrictPreapprovedItem)
  );
}

const SESSION_CONFIG_OPT: readonly OptionalFieldSpec[] = [
  ["systemPrompt", isString],
  ["toolPolicy", isStrictToolPolicy],
  ["model", isString],
  ["mode", isString],
  ["thinkingOption", isString],
  ["providerOptions", isAnyRecord],
  ["title", isString],
  ["wrap", isNonEmptyStringTuple],
];

function isStrictSessionConfig(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.cwd === "string" &&
    isStringRecord(value.env) &&
    isStrictMcpServerRecord(value.mcpServers) &&
    isJsonObject(value.settings) &&
    typeof value.persist === "boolean" &&
    checkOptFields(value, 5, SESSION_CONFIG_OPT)
  );
}

const PROVIDER_CONTENT_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  // Match first union branch `{ type: "text", text: string }` when no extra keys.
  // Objects with extra keys (including `mimeType: "text/plain"`) fall back to Zod
  // so union-ordering and `.strip()` semantics remain identical.
  text: (v) => typeof v.text === "string" && ownKeyCount(v) === 2,
  image: (v) =>
    typeof v.data === "string" && typeof v.mimeType === "string" && ownKeyCount(v) === 3,
  uploaded_file: (v) =>
    typeof v.id === "string" &&
    typeof v.fileName === "string" &&
    typeof v.mimeType === "string" &&
    isNonNegativeInt(v.size) &&
    typeof v.path === "string" &&
    ownKeyCount(v) === 6,
};

function isStrictProviderContent(value: unknown): boolean {
  return dispatchObject(value, "type", PROVIDER_CONTENT_VALIDATORS);
}

const PROMPT_INPUT_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  message: (v) => isArrayOf(v.content, isStrictProviderContent) && ownKeyCount(v) === 2,
  command: (v) =>
    isNonEmptyString(v.name) && typeof v.arguments === "string" && ownKeyCount(v) === 3,
};

const PROMPT_OPT: readonly OptionalFieldSpec[] = [
  ["outputSchema", isJsonValue],
  ["clearPendingPermissions", isBoolean],
];

function isStrictPrompt(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.clientMessageId) &&
    (value.delivery === "auto" || value.delivery === "steer") &&
    dispatchObject(value.input, "type", PROMPT_INPUT_VALIDATORS) &&
    checkOptFields(value, 3, PROMPT_OPT)
  );
}

const PERMISSION_ALLOW_OPT: readonly OptionalFieldSpec[] = [
  ["selectedActionId", isString],
  ["updatedInput", isJsonObject],
  ["updatedPermissions", (v) => isArrayOf(v, isJsonObject)],
];
const PERMISSION_DENY_OPT: readonly OptionalFieldSpec[] = [
  ["selectedActionId", isString],
  ["message", isString],
  ["interrupt", isBoolean],
];

const PERMISSION_RESPONSE_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  allow: (v) => checkOptFields(v, 1, PERMISSION_ALLOW_OPT),
  deny: (v) => checkOptFields(v, 1, PERMISSION_DENY_OPT),
};

function isStrictPermissionResponse(value: unknown): boolean {
  return dispatchObject(value, "behavior", PERMISSION_RESPONSE_VALIDATORS);
}

const CONFIG_CHANGES_OPT: readonly OptionalFieldSpec[] = [
  ["model", isNullableString],
  ["mode", isNullableString],
  ["thinkingOption", isNullableString],
  ["providerOptions", isJsonObject],
  ["settings", isJsonObject],
];

function isStrictConfigChanges(value: unknown): boolean {
  return isPlainObject(value) && checkOptFields(value, 0, CONFIG_CHANGES_OPT);
}

const OPT_CWD: readonly OptionalFieldSpec[] = [["cwd", isString]];
const OPT_SESSIONS_QUERY: readonly OptionalFieldSpec[] = [
  ["query", isString],
  ["cwd", isString],
  ["limit", isPositiveInt],
];
const OPT_PERSISTENCE: readonly OptionalFieldSpec[] = [["persistence", isStrictPersistence]];

function isRequestAndSessionId(v: Record<string, unknown>): boolean {
  return isNonEmptyString(v.requestId) && isNonEmptyString(v.sessionId) && ownKeyCount(v) === 3;
}

function isRequestAndPersistence(v: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(v.requestId) && isStrictPersistence(v.persistence) && ownKeyCount(v) === 3
  );
}

const PROVIDER_INPUT_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  catalog: (v) => isNonEmptyString(v.requestId) && checkOptFields(v, 2, OPT_CWD),
  sessions: (v) => isNonEmptyString(v.requestId) && checkOptFields(v, 2, OPT_SESSIONS_QUERY),
  "session.open": (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.sessionId) &&
    isStrictSessionConfig(v.config) &&
    (v.history === "replay" || v.history === "skip") &&
    checkOptFields(v, 5, OPT_PERSISTENCE),
  "session.prompt": (v) =>
    isNonEmptyString(v.sessionId) && isStrictPrompt(v.prompt) && ownKeyCount(v) === 3,
  "session.interrupt": isRequestAndSessionId,
  "session.can_stop_runtime": isRequestAndSessionId,
  "session.close": isRequestAndSessionId,
  "session.permission": (v) =>
    isNonEmptyString(v.sessionId) &&
    isNonEmptyString(v.permissionId) &&
    isStrictPermissionResponse(v.response) &&
    ownKeyCount(v) === 4,
  "session.configure": (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.sessionId) &&
    isStrictConfigChanges(v.changes) &&
    ownKeyCount(v) === 4,
  "session.revert": (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.sessionId) &&
    Object.hasOwn(v, "token") &&
    isJsonValue(v.token) &&
    (v.scope === "conversation" || v.scope === "files" || v.scope === "both") &&
    ownKeyCount(v) === 5,
  "session.archive": isRequestAndPersistence,
  "session.unarchive": isRequestAndPersistence,
  "request.cancel": (v) => isNonEmptyString(v.requestId) && ownKeyCount(v) === 2,
};

function isStrictProviderInput(value: unknown): boolean {
  return dispatchObject(value, "type", PROVIDER_INPUT_VALIDATORS);
}

const PROVIDER_CONNECT_REQ_OPT: readonly OptionalFieldSpec[] = [
  ["launch", isStrictProviderLaunch],
  ["clientInfo", isStrictProviderClientInfo],
];
const CATALOG_KEY_OPT: readonly OptionalFieldSpec[] = [
  ["force", isBoolean],
  ["launch", isStrictProviderLaunch],
];
const INITIALIZE_OPT: readonly OptionalFieldSpec[] = [["settingsDirectory", isString]];

const CATALOG_KEY_SCOPE_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  global: (v) => checkOptFields(v, 1, CATALOG_KEY_OPT),
  workspace: (v) => typeof v.cwd === "string" && checkOptFields(v, 2, CATALOG_KEY_OPT),
};

const NOTIFICATION_RESULT_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  sent: (v) => isNonEmptyString(v.notificationId) && ownKeyCount(v) === 2,
  suppressed: (v) => v.reason === "focused" && ownKeyCount(v) === 2,
  deduplicated: (v) => ownKeyCount(v) === 1,
  rate_limited: (v) => ownKeyCount(v) === 1,
};

function isToolCallAgent(agent: unknown): boolean {
  return (
    isPlainObject(agent) &&
    typeof agent.id === "string" &&
    isNullableString(agent.workspaceId) &&
    isNullableString(agent.parentAgentId) &&
    typeof agent.provider === "string" &&
    typeof agent.cwd === "string" &&
    isNullableString(agent.title) &&
    typeof agent.background === "boolean" &&
    isAnyRecord(agent.metadata) &&
    ownKeyCount(agent) === 8
  );
}

function isStringRequestIdOnly(v: Record<string, unknown>): boolean {
  return typeof v.requestId === "string" && ownKeyCount(v) === 2;
}

function isNonEmptyRequestIdOnly(v: Record<string, unknown>): boolean {
  return isNonEmptyString(v.requestId) && ownKeyCount(v) === 2;
}

function isWorktreeMutation(v: Record<string, unknown>): boolean {
  return isNonEmptyString(v.requestId) && Object.hasOwn(v, "request") && ownKeyCount(v) === 3;
}

function isInstallLaunchRequest(v: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.providerId) &&
    isPlainObject(v.request) &&
    checkOptFields(v.request, 0, OPT_INSTALL_LAUNCH) &&
    ownKeyCount(v) === 4
  );
}

const REQUEST_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  shutdown: (v) => ownKeyCount(v) === 1,
  invoke: (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.method) &&
    Object.hasOwn(v, "input") &&
    ownKeyCount(v) === 4,
  subscribe: (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.subscriptionId) &&
    isNonEmptyString(v.method) &&
    Object.hasOwn(v, "input") &&
    ownKeyCount(v) === 5,
  "provider.close": (v) => isNonEmptyString(v.connectionId) && ownKeyCount(v) === 2,
  "provider.connect": (v) =>
    isNonEmptyString(v.providerId) &&
    isNonEmptyString(v.connectionId) &&
    isPlainObject(v.request) &&
    isPositiveIntArray(v.request.versions) &&
    isStringArray(v.request.capabilities) &&
    checkOptFields(v.request, 2, PROVIDER_CONNECT_REQ_OPT) &&
    ownKeyCount(v) === 4,
  unsubscribe: (v) => isNonEmptyString(v.subscriptionId) && ownKeyCount(v) === 2,
  hook: (v) =>
    typeof v.requestId === "string" &&
    typeof v.name === "string" &&
    Object.hasOwn(v, "input") &&
    ownKeyCount(v) === 4,
  "hook.cancel": isStringRequestIdOnly,
  "tool.cancel": isStringRequestIdOnly,
  "provider.installation.cancel": isStringRequestIdOnly,
  "tools.detach": (v) => typeof v.agentId === "string" && ownKeyCount(v) === 2,
  "tool.call": (v) =>
    typeof v.requestId === "string" &&
    typeof v.name === "string" &&
    Object.hasOwn(v, "input") &&
    isToolCallAgent(v.agent) &&
    ownKeyCount(v) === 5,
  "provider.status": (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.providerId) &&
    isPlainObject(v.request) &&
    checkOptFields(v.request, 0, OPT_LAUNCH) &&
    ownKeyCount(v) === 4,
  "provider.installation.inspect": isInstallLaunchRequest,
  "provider.installation.update": isInstallLaunchRequest,
  "provider.installation.check_updates": (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.providerId) &&
    isPlainObject(v.request) &&
    checkOptFields(v.request, 0, OPT_CHECK_UPDATES) &&
    ownKeyCount(v) === 4,
  initialize: (v) =>
    isNonEmptyString(v.pluginId) &&
    typeof v.bundle === "string" &&
    typeof v.appVersion === "string" &&
    typeof v.pluginDirectory === "string" &&
    isNonEmptyString(v.dataDir) &&
    isPlainObject(v.host) &&
    isNonEmptyString(v.host.id) &&
    isString(v.host.label) &&
    ownKeyCount(v.host) === 2 &&
    checkOptFields(v, 7, INITIALIZE_OPT),
  "provider.catalog_key": (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.providerId) &&
    dispatchObject(v.options, "scope", CATALOG_KEY_SCOPE_VALIDATORS) &&
    ownKeyCount(v) === 4,
  "worktree.create": isWorktreeMutation,
  "worktree.remove": isWorktreeMutation,
  "worktree.restore": isWorktreeMutation,
  "worktree.cancel": isNonEmptyRequestIdOnly,
  "tunnel.status.cancel": isNonEmptyRequestIdOnly,
  "tunnel.status": (v) =>
    isNonEmptyString(v.requestId) && isNonEmptyString(v.providerId) && ownKeyCount(v) === 3,
  "tunnel.open": (v) =>
    isNonEmptyString(v.exposureId) &&
    isNonEmptyString(v.providerId) &&
    isStrictTunnelTarget(v.target) &&
    ownKeyCount(v) === 4,
  "tunnel.close": (v) => isNonEmptyString(v.exposureId) && ownKeyCount(v) === 2,
  "usage.fetch": (v) =>
    typeof v.requestId === "string" &&
    typeof v.sourceId === "string" &&
    Object.hasOwn(v, "input") &&
    ownKeyCount(v) === 4,
  "usage.discover": (v) =>
    typeof v.requestId === "string" &&
    typeof v.sourceId === "string" &&
    isStrictUsageScope(v.scope) &&
    ownKeyCount(v) === 4,
  "notification.result": (v) =>
    isNonEmptyString(v.requestId) &&
    dispatchObject(v.result, "status", NOTIFICATION_RESULT_VALIDATORS) &&
    ownKeyCount(v) === 3,
  "notification.error": (v) =>
    isNonEmptyString(v.requestId) && typeof v.error === "string" && ownKeyCount(v) === 3,
};

function isPaseoFrame(raw: Record<string, unknown>): boolean {
  return (
    (typeof raw.data === "string" || raw.data instanceof Uint8Array) &&
    typeof raw.isBinary === "boolean" &&
    ownKeyCount(raw) === 3
  );
}

function isProviderSendRequest(raw: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(raw.connectionId) &&
    isNonEmptyString(raw.acceptanceId) &&
    isStrictProviderInput(raw.input) &&
    ownKeyCount(raw) === 4
  );
}

function tryParsePluginProcessRequest(raw: unknown): PluginProcessRequest | undefined {
  if (!isPlainObject(raw)) return undefined;
  const type = raw.type;
  switch (type) {
    case "paseo_frame":
      return isPaseoFrame(raw) ? (raw as unknown as PluginProcessRequest) : undefined;
    case "paseo_close":
      return ownKeyCount(raw) === 1 ? (raw as unknown as PluginProcessRequest) : undefined;
    case "provider.send":
      return isProviderSendRequest(raw) ? (raw as unknown as PluginProcessRequest) : undefined;
    default:
      return typeof type === "string" &&
        Object.hasOwn(REQUEST_VALIDATORS, type) &&
        REQUEST_VALIDATORS[type](raw)
        ? (raw as unknown as PluginProcessRequest)
        : undefined;
  }
}

const PROVIDER_ERROR_OPT: readonly OptionalFieldSpec[] = [
  ["code", isString],
  ["diagnostic", isString],
];

function isStrictProviderError(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.message === "string" &&
    checkOptFields(value, 1, PROVIDER_ERROR_OPT)
  );
}

const METRIC_OPT: readonly OptionalFieldSpec[] = [
  ["tone", (v) => v === "default" || v === "ok" || v === "warning" || v === "danger"],
];

function isStrictMetric(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.label === "string" &&
    typeof value.value === "string" &&
    checkOptFields(value, 2, METRIC_OPT)
  );
}

function isStrictMetricArray(value: unknown): boolean {
  return isArrayOf(value, isStrictMetric);
}

const USAGE_OPT: readonly OptionalFieldSpec[] = [
  ["inputTokens", isFiniteNumber],
  ["cachedInputTokens", isFiniteNumber],
  ["outputTokens", isFiniteNumber],
  ["totalCostUsd", isFiniteNumber],
  ["contextWindowMaxTokens", isFiniteNumber],
  ["contextWindowUsedTokens", isFiniteNumber],
];

function isStrictUsage(value: unknown): boolean {
  return isPlainObject(value) && checkOptFields(value, 0, USAGE_OPT);
}

function isStrictMcpToolIdentity(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.server === "string" &&
    typeof value.tool === "string" &&
    ownKeyCount(value) === 2
  );
}

const SHELL_DETAIL_OPT: readonly OptionalFieldSpec[] = [
  ["cwd", isString],
  ["output", isString],
  ["exitCode", (v) => v === null || isFiniteNumber(v)],
];
const READ_DETAIL_OPT: readonly OptionalFieldSpec[] = [
  ["content", isString],
  ["offset", isFiniteNumber],
  ["limit", isFiniteNumber],
];
const EDIT_DETAIL_OPT: readonly OptionalFieldSpec[] = [
  ["oldString", isString],
  ["newString", isString],
  ["unifiedDiff", isString],
];
const WRITE_DETAIL_OPT: readonly OptionalFieldSpec[] = [["content", isString]];

const TOOL_CALL_DETAIL_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  shell: (v) => typeof v.command === "string" && checkOptFields(v, 2, SHELL_DETAIL_OPT),
  read: (v) => typeof v.filePath === "string" && checkOptFields(v, 2, READ_DETAIL_OPT),
  edit: (v) => typeof v.filePath === "string" && checkOptFields(v, 2, EDIT_DETAIL_OPT),
  write: (v) => typeof v.filePath === "string" && checkOptFields(v, 2, WRITE_DETAIL_OPT),
  plan: (v) => typeof v.text === "string" && ownKeyCount(v) === 2,
  unknown: (v) =>
    Object.hasOwn(v, "input") &&
    isJsonValue(v.input) &&
    Object.hasOwn(v, "output") &&
    isJsonValue(v.output) &&
    ownKeyCount(v) === 3,
};

function isStrictToolCallDetail(value: unknown): boolean {
  return dispatchObject(value, "type", TOOL_CALL_DETAIL_VALIDATORS);
}

const TIMELINE_ASSISTANT_OPT: readonly OptionalFieldSpec[] = [
  ["revertToken", isJsonValue],
  ["messageId", isString],
];
const TIMELINE_USER_OPT: readonly OptionalFieldSpec[] = [
  ["revertToken", isJsonValue],
  ["messageId", isString],
  ["clientMessageId", isString],
];
const TIMELINE_REVERT_OPT: readonly OptionalFieldSpec[] = [["revertToken", isJsonValue]];
const TIMELINE_TOOL_CALL_OPT: readonly OptionalFieldSpec[] = [
  ["revertToken", isJsonValue],
  ["mcp", isStrictMcpToolIdentity],
  ["metadata", isJsonObject],
];
const TIMELINE_COMPACTION_OPT: readonly OptionalFieldSpec[] = [
  ["revertToken", isJsonValue],
  ["trigger", (v) => v === "auto" || v === "manual"],
  ["preTokens", isFiniteNumber],
];

function isValidToolCallStatusAndError(v: Record<string, unknown>): boolean {
  const status = v.status;
  if (status === "running" || status === "completed" || status === "canceled") {
    return v.error === null;
  }
  return status === "failed" && Object.hasOwn(v, "error") && isJsonValue(v.error);
}

const TIMELINE_ITEM_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  assistant_message: (v) =>
    typeof v.text === "string" && checkOptFields(v, 3, TIMELINE_ASSISTANT_OPT),
  user_message: (v) => typeof v.text === "string" && checkOptFields(v, 3, TIMELINE_USER_OPT),
  reasoning: (v) => typeof v.text === "string" && checkOptFields(v, 3, TIMELINE_REVERT_OPT),
  tool_call: (v) =>
    isNonEmptyString(v.callId) &&
    typeof v.name === "string" &&
    isStrictToolCallDetail(v.detail) &&
    isValidToolCallStatusAndError(v) &&
    checkOptFields(v, 7, TIMELINE_TOOL_CALL_OPT),
  error: (v) => typeof v.message === "string" && checkOptFields(v, 3, TIMELINE_REVERT_OPT),
  notification: (v) =>
    (v.level === "info" || v.level === "warning" || v.level === "error") &&
    typeof v.message === "string" &&
    checkOptFields(v, 4, TIMELINE_REVERT_OPT),
  compaction: (v) =>
    (v.status === "loading" || v.status === "completed") &&
    checkOptFields(v, 3, TIMELINE_COMPACTION_OPT),
  plugin: (v) =>
    isNonEmptyString(v.pluginId) &&
    typeof v.kind === "string" &&
    isFiniteNumber(v.version) &&
    Object.hasOwn(v, "data") &&
    isJsonValue(v.data) &&
    checkOptFields(v, 6, TIMELINE_REVERT_OPT),
};

function isStrictTimelineItem(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.id) &&
    typeof value.type === "string" &&
    Object.hasOwn(TIMELINE_ITEM_VALIDATORS, value.type) &&
    TIMELINE_ITEM_VALIDATORS[value.type](value)
  );
}

const OPT_TIMESTAMP: readonly OptionalFieldSpec[] = [["timestamp", isString]];
const OPT_TURN_ID: readonly OptionalFieldSpec[] = [["turnId", isNonEmptyString]];
const OPT_REQUEST_ID: readonly OptionalFieldSpec[] = [["requestId", isNonEmptyString]];
const OPT_PROVIDER_ERROR: readonly OptionalFieldSpec[] = [["error", isStrictProviderError]];
const SESSION_TURN_OPT: readonly OptionalFieldSpec[] = [
  ["error", isStrictProviderError],
  ["metrics", isStrictMetricArray],
];
const NOTICE_OPT: readonly OptionalFieldSpec[] = [
  ["description", isString],
  ["dismissed", isBoolean],
];
const SESSION_OPENED_OPT: readonly OptionalFieldSpec[] = [
  ["requestId", isNonEmptyString],
  ["parentSessionId", isNonEmptyString],
  ["toolCallId", isNonEmptyString],
  ["persistence", isStrictPersistence],
  ["title", isString],
  ["description", isString],
];

const PROMPT_RESULT_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  turn: (v) => isNonEmptyString(v.turnId) && ownKeyCount(v) === 2,
  steer: (v) => isNonEmptyString(v.turnId) && ownKeyCount(v) === 2,
  completed: (v) => ownKeyCount(v) === 1,
  failed: (v) => isStrictProviderError(v.error) && ownKeyCount(v) === 2,
};

function isStrictNotice(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isNonEmptyString(value.id) &&
    (value.severity === "info" || value.severity === "warning" || value.severity === "error") &&
    typeof value.title === "string" &&
    checkOptFields(value, 3, NOTICE_OPT)
  );
}

const PROVIDER_EVENT_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  "timeline.item": (v) =>
    isNonEmptyString(v.sessionId) &&
    isStrictTimelineItem(v.item) &&
    checkOptFields(v, 3, OPT_TIMESTAMP),
  "request.completed": (v) => isNonEmptyString(v.requestId) && ownKeyCount(v) === 2,
  "request.failed": (v) =>
    isNonEmptyString(v.requestId) && isStrictProviderError(v.error) && ownKeyCount(v) === 3,
  "session.turn": (v) =>
    isNonEmptyString(v.sessionId) &&
    isNonEmptyString(v.turnId) &&
    (v.state === "started" ||
      v.state === "completed" ||
      v.state === "failed" ||
      v.state === "canceled") &&
    checkOptFields(v, 4, SESSION_TURN_OPT),
  "session.usage": (v) =>
    isNonEmptyString(v.sessionId) && isStrictUsage(v.usage) && checkOptFields(v, 3, OPT_TURN_ID),
  "session.metrics": (v) =>
    isNonEmptyString(v.sessionId) && isStrictMetricArray(v.metrics) && ownKeyCount(v) === 3,
  "session.ready": (v) => isNonEmptyString(v.sessionId) && checkOptFields(v, 2, OPT_REQUEST_ID),
  "session.can_stop_runtime": (v) =>
    isNonEmptyString(v.requestId) &&
    isNonEmptyString(v.sessionId) &&
    typeof v.canStop === "boolean" &&
    ownKeyCount(v) === 4,
  "session.closed": (v) =>
    isNonEmptyString(v.sessionId) && checkOptFields(v, 2, OPT_PROVIDER_ERROR),
  "session.runtime_failed": (v) =>
    isNonEmptyString(v.sessionId) && isStrictProviderError(v.error) && ownKeyCount(v) === 3,
  "session.persistence": (v) =>
    isNonEmptyString(v.sessionId) && isStrictPersistence(v.persistence) && ownKeyCount(v) === 3,
  "session.prompt_result": (v) =>
    isNonEmptyString(v.sessionId) &&
    isNonEmptyString(v.clientMessageId) &&
    dispatchObject(v.result, "type", PROMPT_RESULT_VALIDATORS) &&
    ownKeyCount(v) === 4,
  "session.permission_resolved": (v) =>
    isNonEmptyString(v.sessionId) && isNonEmptyString(v.permissionId) && ownKeyCount(v) === 3,
  "session.notice": (v) =>
    isNonEmptyString(v.sessionId) && isStrictNotice(v.notice) && ownKeyCount(v) === 3,
  "session.opened": (v) =>
    isNonEmptyString(v.sessionId) &&
    isStringArray(v.capabilities) &&
    (v.restoration === "core" || v.restoration === "parent") &&
    typeof v.cwd === "string" &&
    checkOptFields(v, 5, SESSION_OPENED_OPT),
};

function isStrictProviderEvent(value: unknown): boolean {
  return dispatchObject(value, "type", PROVIDER_EVENT_VALIDATORS);
}

const OPT_ERROR_STRING: readonly OptionalFieldSpec[] = [["error", isString]];
const READY_OPT: readonly OptionalFieldSpec[] = [
  ["subscriptions", isStringArray],
  ["usageSources", (v) => isArrayOf(v, isUsageSourceMetadata)],
  ["hooks", isStringArray],
  ["worktreeManager", (v) => v === null || isWorktreeManagerCapabilities(v)],
  ["tunnelProviders", (v) => isArrayOf(v, isTunnelProviderMetadata)],
];

const MESSAGE_VALIDATORS: Readonly<Record<string, ObjectValidator>> = {
  "subscription.event": (v) =>
    isNonEmptyString(v.subscriptionId) && Object.hasOwn(v, "event") && ownKeyCount(v) === 3,
  result: (v) =>
    isNonEmptyString(v.requestId) && Object.hasOwn(v, "output") && ownKeyCount(v) === 3,
  error: (v) =>
    isNonEmptyString(v.requestId) && typeof v.error === "string" && ownKeyCount(v) === 3,
  "tunnel.event": (v) =>
    isNonEmptyString(v.exposureId) && isStrictTunnelEvent(v.event) && ownKeyCount(v) === 3,
  "tunnel.closed": (v) => isNonEmptyString(v.exposureId) && checkOptFields(v, 2, OPT_ERROR_STRING),
  "subscription.closed": (v) =>
    isNonEmptyString(v.subscriptionId) && checkOptFields(v, 2, OPT_ERROR_STRING),
  "provider.closed": (v) =>
    isNonEmptyString(v.connectionId) && checkOptFields(v, 2, OPT_ERROR_STRING),
  "provider.accepted": (v) =>
    isNonEmptyString(v.connectionId) && isNonEmptyString(v.acceptanceId) && ownKeyCount(v) === 3,
  "provider.rejected": (v) =>
    isNonEmptyString(v.connectionId) &&
    isNonEmptyString(v.acceptanceId) &&
    typeof v.error === "string" &&
    ownKeyCount(v) === 4,
  "provider.connected": (v) =>
    isNonEmptyString(v.connectionId) &&
    isPositiveInt(v.version) &&
    isStringArray(v.capabilities) &&
    ownKeyCount(v) === 4,
  "provider.connect_failed": (v) =>
    isNonEmptyString(v.connectionId) && typeof v.error === "string" && ownKeyCount(v) === 3,
  "provider.installation.report": (v) =>
    isNonEmptyString(v.requestId) && isStrictProviderUpdateReport(v.report) && ownKeyCount(v) === 3,
  "notification.send": (v) =>
    isNonEmptyString(v.requestId) && Object.hasOwn(v, "input") && ownKeyCount(v) === 3,
  fatal: (v) => typeof v.error === "string" && ownKeyCount(v) === 2,
  "settings.changed": (v) => typeof v.settingsId === "string" && ownKeyCount(v) === 2,
  "hooks.changed": (v) => isStringArray(v.hooks) && ownKeyCount(v) === 2,
  "worktree_manager.changed": (v) =>
    (v.worktreeManager === null || isWorktreeManagerCapabilities(v.worktreeManager)) &&
    ownKeyCount(v) === 2,
  "tunnel_providers.changed": (v) =>
    isArrayOf(v.tunnelProviders, isTunnelProviderMetadata) && ownKeyCount(v) === 2,
  ready: (v) =>
    isStringArray(v.methods) &&
    isArrayOf(v.providers, isProviderMetadata) &&
    checkOptFields(v, 3, READY_OPT),
};

function isProviderEventMessage(raw: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(raw.connectionId) && isStrictProviderEvent(raw.event) && ownKeyCount(raw) === 3
  );
}

function tryParsePluginProcessMessage(raw: unknown): PluginProcessMessage | undefined {
  if (!isPlainObject(raw)) return undefined;
  const type = raw.type;
  switch (type) {
    case "paseo_frame":
      return isPaseoFrame(raw) ? (raw as unknown as PluginProcessMessage) : undefined;
    case "paseo_close":
      return ownKeyCount(raw) === 1 ? (raw as unknown as PluginProcessMessage) : undefined;
    case "provider.event":
      return isProviderEventMessage(raw) ? (raw as unknown as PluginProcessMessage) : undefined;
    default:
      return typeof type === "string" &&
        Object.hasOwn(MESSAGE_VALIDATORS, type) &&
        MESSAGE_VALIDATORS[type](raw)
        ? (raw as unknown as PluginProcessMessage)
        : undefined;
  }
}

/**
 * Fast O(1) structural parser for `PluginProcessRequest`, preserving exact `.strict()`
 * unknown-key rejection and falling back to `PluginProcessRequestSchema.safeParse` for
 * stripping edge cases and exact `ZodError` diagnostics.
 */
export function parsePluginProcessRequest(
  raw: unknown,
): z.ZodSafeParseResult<PluginProcessRequest> {
  const fast = tryParsePluginProcessRequest(raw);
  if (fast !== undefined) return { success: true, data: fast };
  return PluginProcessRequestSchema.safeParse(raw);
}

/**
 * Fast O(1) structural parser for `PluginProcessMessage`, preserving exact `.strict()`
 * unknown-key rejection and falling back to `PluginProcessMessageSchema.safeParse` for
 * stripping edge cases and exact `ZodError` diagnostics.
 */
export function parsePluginProcessMessage(
  raw: unknown,
): z.ZodSafeParseResult<PluginProcessMessage> {
  const fast = tryParsePluginProcessMessage(raw);
  if (fast !== undefined) return { success: true, data: fast };
  return PluginProcessMessageSchema.safeParse(raw);
}
