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
  PluginForgeSerializedError,
  PluginForgeServerProviderDescriptor,
  PluginForgeServiceMethod,
  PluginPresence,
} from "@getpaseo/plugin/server";
import { PLUGIN_FORGE_SERVICE_METHODS } from "@getpaseo/plugin/server";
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
import { ForgeProviderDescriptorSchema } from "./forge-validation.js";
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
  | {
      type: "invoke_forge";
      requestId: string;
      providerId: string;
      method: PluginForgeServiceMethod | "probeHost";
      input: unknown;
    }
  | { type: "shutdown" }
  | { type: "presence.result"; requestId: string; presence: PluginPresence }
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
      forgeProviders?: PluginForgeServerProviderDescriptor[];
      accessAuthenticators?: string[];
    }
  | { type: "tunnel.event"; exposureId: string; event: TunnelEvent }
  | { type: "tunnel.closed"; exposureId: string; error?: string }
  | { type: "result"; requestId: string; output: unknown }
  | { type: "error"; requestId: string; error: string }
  | { type: "provider.installation.report"; requestId: string; report: ProviderUpdateReport }
  | { type: "forge_error"; requestId: string; error: PluginForgeSerializedError }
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
  | { type: "presence.request"; requestId: string }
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
const forgeSerializedErrorSchema = z
  .object({
    message: z.string(),
    name: z.string().optional(),
    kind: z.enum(["missing-cli", "auth-failure", "command-error"]).optional(),
    stderr: z.string().optional(),
    args: z.array(z.string()).optional(),
    cwd: z.string().optional(),
    exitCode: z.number().nullable().optional(),
    brand: z.string().optional(),
    binary: z.string().optional(),
  })
  .strict();
const presenceSchema = z
  .object({
    userPresent: z.boolean(),
    clients: z.array(
      z
        .object({
          deviceType: z.enum(["web", "mobile"]),
          appVisible: z.boolean(),
          focusedAgentId: z.string().nullable(),
          lastActivityAt: z.string().nullable(),
        })
        .strict(),
    ),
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
    z
      .object({
        type: z.literal("invoke_forge"),
        requestId: z.string().min(1),
        providerId: z.string().min(1),
        method: z.union([z.enum(PLUGIN_FORGE_SERVICE_METHODS), z.literal("probeHost")]),
        input: z.unknown(),
      })
      .strict(),
    z.object({ type: z.literal("shutdown") }).strict(),
    z
      .object({
        type: z.literal("presence.result"),
        requestId: z.string().min(1),
        presence: presenceSchema,
      })
      .strict(),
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
        forgeProviders: z.array(ForgeProviderDescriptorSchema).optional(),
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
    z
      .object({
        type: z.literal("forge_error"),
        requestId: z.string().min(1),
        error: forgeSerializedErrorSchema,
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
    z.object({ type: z.literal("presence.request"), requestId: z.string().min(1) }).strict(),
    z.object({ type: z.literal("paseo_frame"), ...frameFields }).strict(),
    z
      .object({ type: z.literal("paseo_close"), callScopeId: z.string().min(1).optional() })
      .strict(),
  ],
);
