import type { Logger } from "pino";
import type { ProviderOptions, ToolPolicy } from "@getpaseo/protocol/agent-types";

import type {
  AgentClient,
  AgentCreateConfigUnattendedInput,
  AgentMode,
  AgentModelDefinition,
  AgentPersistenceHandle,
  AgentProvider,
  AgentRuntimeInfo,
  AgentSession,
  AgentStreamEvent,
  FetchCatalogOptions,
  ProviderRefreshContext,
  ProviderCatalog,
  ResolveAgentCreateConfigInput,
  ResolveAgentCreateConfigResult,
  ResolveAgentDefaultModeInput,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import {
  isDefaultAgentCreateConfigUnattended,
  resolveDefaultAgentCreateConfig,
} from "./create-agent-mode.js";
import { normalizeAgentModelDefinition } from "./agent-sdk-types.js";
import { runProviderRefreshActivity } from "./provider-refresh-deadline.js";
import type { WorkspaceGitService } from "../workspace-git-service.js";
import type { ManagedProcessRegistry } from "../managed-processes/managed-processes.js";
import type {
  AgentProviderRuntimeSettingsMap,
  ProviderOverride,
  ProviderProfileModel,
  ProviderRuntimeSettings,
} from "./provider-launch-config.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import { CodexAppServerAgentClient } from "./providers/codex-app-server-agent.js";
import { CopilotACPAgentClient } from "./providers/copilot-acp-agent.js";
import { CursorACPAgentClient } from "./providers/cursor-acp-agent.js";
import { GenericACPAgentClient } from "./providers/generic-acp-agent.js";
import { KimiACPAgentClient } from "./providers/kimi-acp-agent.js";
import { KiroACPAgentClient } from "./providers/kiro-acp-agent.js";
import { OpenCodeRuntimeClient } from "./providers/opencode/runtime-client.js";
import type { OpenCodeBridge } from "./providers/opencode/bridge.js";
import { OmpAgentClient } from "./providers/omp/agent.js";
import type { OmpRuntime } from "./providers/omp/runtime.js";
import { PiRpcAgentClient } from "./providers/pi/agent.js";
import { TraeACPAgentClient } from "./providers/trae-acp-agent.js";
import { MockLoadTestAgentClient } from "./providers/mock-load-test-agent.js";
import { MockSlowProviderClient } from "./providers/mock-slow-provider.js";
import { convertLegacyOptions } from "./option-controls.js";
import { ToolPolicyUnsupportedError, mergeProviderOptions } from "./provider-options.js";
import { ToolFreeAgentError, assertToolFreeRequest } from "./tool-free.js";
import {
  AGENT_PROVIDER_DEFINITIONS,
  BUILTIN_PROVIDER_IDS,
  DEV_AGENT_PROVIDER_DEFINITIONS,
  getAgentProviderDefinition,
  type AgentProviderDefinition,
} from "@getpaseo/protocol/provider-manifest";

function isNonEmptyStringArray(value: string[]): value is [string, ...string[]] {
  return value.length > 0;
}

export type { AgentProviderDefinition };

export { AGENT_PROVIDER_DEFINITIONS, getAgentProviderDefinition };

export interface ProviderDefinition extends AgentProviderDefinition {
  /** Effective inputs after overrides and inheritance; plugin registrations are owned separately. */
  configuration: Omit<ResolvedProvider, "createBaseClient" | "contract"> | null;
  iconSvg?: string;
  enabled: boolean;
  /**
   * The id of another *registered* provider this one extends (e.g. a Z.AI
   * profile that extends "claude"). null for built-in providers and for
   * generic ACP providers (which only extend the literal "acp" sentinel).
   */
  derivedFromProviderId: string | null;
  supportsExactMcpPreapproval: boolean;
  supportsLaunchWrap: boolean;
  /** True when this provider, as configured, enforces tool-free agents (`toolPolicy.toolFree`). */
  supportsToolFree: boolean;
  applyToolPolicy: (
    config: AgentSessionConfig,
    toolPolicy: ToolPolicy | undefined,
  ) => AgentSessionConfig;
  createClient: (logger: Logger) => AgentClient;
  resolveCreateConfig: (input: ResolveAgentCreateConfigInput) => ResolveAgentCreateConfigResult;
  isCreateConfigUnattended: (input: AgentCreateConfigUnattendedInput) => boolean;
  /**
   * Single catalog discovery call used by ProviderSnapshotManager. Should spawn
   * at most one provider runtime process and return both models and modes.
   */
  fetchCatalog: (
    options: FetchCatalogOptions,
    client?: AgentClient,
    context?: ProviderRefreshContext,
  ) => Promise<ProviderCatalog>;
  /**
   * Discovers the provider's raw catalog before applying static config overlays
   * (`models`, `additionalModels`, mode icons/colors). `discovered: false` indicates
   * the catalog came purely from static config without invoking the provider runtime.
   */
  fetchRawCatalog?: (
    options: FetchCatalogOptions,
    client?: AgentClient,
    context?: ProviderRefreshContext,
  ) => Promise<{ catalog: ProviderCatalog; discovered: boolean }>;
  /** Applies static provider config overlays (`models`, `additionalModels`, mode metadata). */
  applyCatalogConfig?: (catalog: ProviderCatalog) => ProviderCatalog;
}

/** Provider metadata and an unconfigured factory; the registry owns override application. */
export interface RegisteredProviderDefinition extends AgentProviderDefinition {
  requiresConfiguration?: boolean;
  iconSvg?: string;
  supportsExactMcpPreapproval: boolean;
  supportsLaunchWrap: boolean;
  createClient: (logger: Logger, runtimeSettings?: ProviderRuntimeSettings) => AgentClient;
}

export interface BuildProviderRegistryOptions {
  pluginProviders?: Record<string, RegisteredProviderDefinition>;
  runtimeSettings?: AgentProviderRuntimeSettingsMap;
  providerOverrides?: Record<string, ProviderOverride>;
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  managedProcesses?: ManagedProcessRegistry;
  isDev?: boolean;
  ompRuntime?: OmpRuntime;
  openCodeBridge?: OpenCodeBridge;
}

interface ProviderClientFactoryOptions extends Pick<
  BuildProviderRegistryOptions,
  "workspaceGitService" | "managedProcesses" | "ompRuntime"
> {
  openCodeBridge?: OpenCodeBridge;
  customProvider?: {
    id: string;
    label: string;
    extends: string;
  };
}

type ProviderClientFactory = (
  logger: Logger,
  runtimeSettings?: ProviderRuntimeSettings,
  options?: ProviderClientFactoryOptions,
) => AgentClient;

interface ResolvedProvider {
  definition: AgentProviderDefinition;
  runtimeSettings?: ProviderRuntimeSettings;
  profileModels: ProviderProfileModel[];
  additionalModels: ProviderProfileModel[];
  profileModelsAreAdditive: boolean;
  enabled: boolean;
  derivedFromProviderId: string | null;
  providerOptions?: ProviderOptions;
  createBaseClient: (logger: Logger) => AgentClient;
  contract: ProviderContract;
}

interface ToolFreeLaunchInput {
  provider: string;
  runtimeSettings: ProviderRuntimeSettings | undefined;
  providerOptions: ProviderOptions | undefined;
}

interface ProviderContract {
  supportsExactMcpPreapproval: boolean;
  /** Sessions spawn their harness behind an `agent.open.before` wrap. */
  supportsLaunchWrap?: boolean;
  applyToolPolicy?: (provider: string, toolPolicy: ToolPolicy) => ToolPolicy;
  /**
   * Present only for adapters that enforce tool-free agents before any tool can run. Throws when
   * the provider's launch configuration or the agent's effective options would defeat that.
   */
  assertToolFreeLaunchable?: (input: ToolFreeLaunchInput) => void;
  /** Why a provider that otherwise could cannot run tool-free agents, for the refusal. */
  toolFreeUnsupportedReason?: string;
}

// Every built-in provider that starts a local harness honors a wrap; the mock providers start none.
// Tool-free support is opt-in per adapter, and no built-in adapter opts in today. Claude's
// adapter proves an empty tool surface and an empty hook listing before each prompt (see
// providers/claude/tool-free.ts), but Claude Code applies managed policy changes, hooks included,
// while a session runs and ignores a hook's attempt to block them, so the check cannot keep a
// managed hook from seeing a prompt it already passed. Codex, OpenCode, ACP, Pi, OMP and plugin
// providers have no such check at all.
const PROVIDER_CONTRACTS: Record<string, ProviderContract> = {
  claude: {
    supportsExactMcpPreapproval: true,
    supportsLaunchWrap: true,
    toolFreeUnsupportedReason:
      "Claude Code applies managed policy changes, including hooks, during a session and does not let them be blocked, so Paseo cannot keep a prompt away from managed hooks",
  },
  codex: { supportsExactMcpPreapproval: true, supportsLaunchWrap: true },
  copilot: { supportsExactMcpPreapproval: false, supportsLaunchWrap: true },
  opencode: { supportsExactMcpPreapproval: true, supportsLaunchWrap: true },
  pi: { supportsExactMcpPreapproval: false, supportsLaunchWrap: true },
  omp: { supportsExactMcpPreapproval: false, supportsLaunchWrap: true },
};

const UNSUPPORTED_PROVIDER_CONTRACT: ProviderContract = {
  supportsExactMcpPreapproval: false,
};

// A user-defined ACP provider is a local command, which starts behind the wrap.
const CUSTOM_ACP_PROVIDER_CONTRACT: ProviderContract = {
  supportsExactMcpPreapproval: false,
  supportsLaunchWrap: true,
};

const HUB_E2E_PROVIDER_ID = "hub-e2e";
const HUB_E2E_MCP_SERVER = "hub";
const HUB_E2E_TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
// The cross-repository Hub harness owns this synthetic provider ID. It exercises the production
// registry path without extending exact-preapproval support to user-defined ACP providers.
const HUB_E2E_PROVIDER_CONTRACT: ProviderContract = {
  ...CUSTOM_ACP_PROVIDER_CONTRACT,
  supportsExactMcpPreapproval: true,
  applyToolPolicy: (provider, toolPolicy) => {
    for (const grant of toolPolicy.preapproved) {
      if (
        grant.kind !== "mcp" ||
        grant.server !== HUB_E2E_MCP_SERVER ||
        !HUB_E2E_TOOL_NAME.test(grant.tool)
      ) {
        throw new ToolPolicyUnsupportedError(
          provider,
          `Provider '${provider}' accepts only exact MCP tool grants for the injected '${HUB_E2E_MCP_SERVER}' server`,
        );
      }
    }
    return {
      preapproved: toolPolicy.preapproved.map((grant) => ({ ...grant })),
    };
  },
};

const PROVIDER_CLIENT_FACTORIES: Record<string, ProviderClientFactory> = {
  claude: (logger, runtimeSettings) =>
    new ClaudeAgentClient({
      logger,
      runtimeSettings,
    }),
  codex: (logger, runtimeSettings, options) =>
    new CodexAppServerAgentClient(logger, runtimeSettings, {
      workspaceGitService: options?.workspaceGitService,
      customProvider: options?.customProvider,
    }),
  copilot: (logger, runtimeSettings) =>
    new CopilotACPAgentClient({
      logger,
      runtimeSettings,
    }),
  cursor: (logger, runtimeSettings) =>
    new CursorACPAgentClient({
      logger,
      command: getCursorACPCommand(runtimeSettings),
      env: runtimeSettings?.env,
    }),
  opencode: (logger, runtimeSettings, options) =>
    new OpenCodeRuntimeClient(logger, runtimeSettings, {
      managedProcesses: options?.managedProcesses,
      bridge: options?.openCodeBridge,
    }),
  pi: (logger, runtimeSettings) =>
    new PiRpcAgentClient({
      logger,
      runtimeSettings,
    }),
  omp: (logger, runtimeSettings, options) =>
    new OmpAgentClient({
      logger,
      runtimeSettings,
      runtime: options?.ompRuntime,
    }),
  mock: (logger) => new MockLoadTestAgentClient(logger),
  "mock-slow": () => new MockSlowProviderClient(),
};

function getCursorACPCommand(
  runtimeSettings: ProviderRuntimeSettings | undefined,
): [string, ...string[]] {
  if (
    runtimeSettings?.command?.mode === "replace" &&
    isNonEmptyStringArray(runtimeSettings.command.argv)
  ) {
    return runtimeSettings.command.argv;
  }

  return ["cursor-agent", "acp"];
}

function getProviderClientFactory(provider: string): ProviderClientFactory {
  const factory = PROVIDER_CLIENT_FACTORIES[provider];
  if (!factory) {
    throw new Error(`No provider client factory registered for '${provider}'`);
  }
  return factory;
}

function toRuntimeSettings(override?: ProviderOverride): ProviderRuntimeSettings | undefined {
  if (!override?.command && !override?.env && !override?.disallowedTools) {
    return undefined;
  }

  return {
    command: override.command
      ? {
          mode: "replace",
          argv: override.command,
        }
      : undefined,
    env: override.env,
    disallowedTools: override.disallowedTools,
  };
}

function mergeRuntimeSettings(
  base: ProviderRuntimeSettings | undefined,
  override: ProviderRuntimeSettings | undefined,
): ProviderRuntimeSettings | undefined {
  if (!base && !override) {
    return undefined;
  }

  return {
    command: override?.command ?? base?.command,
    env:
      base?.env || override?.env
        ? {
            ...base?.env,
            ...override?.env,
          }
        : undefined,
    disallowedTools:
      base?.disallowedTools || override?.disallowedTools
        ? [...(base?.disallowedTools ?? []), ...(override?.disallowedTools ?? [])]
        : undefined,
  };
}

function applyOverrideToDefinition(
  definition: AgentProviderDefinition,
  override?: ProviderOverride,
): AgentProviderDefinition {
  if (!override) {
    return definition;
  }

  return {
    ...definition,
    label: override.label ?? definition.label,
    description: override.description ?? definition.description,
  };
}

function createDerivedDefinition(
  providerId: string,
  baseDefinition: AgentProviderDefinition,
  override: ProviderOverride,
): AgentProviderDefinition {
  if (!override.label) {
    throw new Error(`Custom provider '${providerId}' requires a label`);
  }

  return {
    ...baseDefinition,
    id: providerId,
    label: override.label,
    description: override.description ?? baseDefinition.description,
  };
}

function mapPersistenceHandle(
  provider: AgentProvider,
  handle: AgentPersistenceHandle | null,
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }

  return {
    ...handle,
    provider,
  };
}

function mapRuntimeInfo(provider: AgentProvider, runtimeInfo: AgentRuntimeInfo): AgentRuntimeInfo {
  return {
    ...runtimeInfo,
    provider,
  };
}

function mapStreamEvent(provider: AgentProvider, event: AgentStreamEvent): AgentStreamEvent {
  return {
    ...event,
    provider,
  };
}

function mapModel(
  provider: AgentProvider,
  model: AgentModelDefinition | ProviderProfileModel,
): AgentModelDefinition {
  return normalizeAgentModelDefinition({ ...model, provider });
}

function resolveConfiguredModels(
  provider: AgentProvider,
  client: AgentClient,
  models: ProviderProfileModel[],
): AgentModelDefinition[] {
  return models.map((model) => {
    const mapped = mapModel(provider, model);
    return client.resolveConfiguredModel?.(mapped) ?? mapped;
  });
}

function mergeModels(
  provider: AgentProvider,
  profileModels: ProviderProfileModel[],
  additionalModels: ProviderProfileModel[],
  runtimeModels: AgentModelDefinition[],
  options?: { profileModelsAreAdditive?: boolean },
): AgentModelDefinition[] {
  const baseModels = runtimeModels.map((model) => mapModel(provider, model));
  if (profileModels.length > 0 && options?.profileModelsAreAdditive !== true) {
    return mergeModelAdditions(
      provider,
      profileModels.map((model) => mapModel(provider, model)),
      additionalModels,
    );
  }

  return mergeModelAdditions(provider, baseModels, [...profileModels, ...additionalModels]);
}

function mergeModelAdditions(
  provider: AgentProvider,
  baseModels: AgentModelDefinition[],
  modelAdditions: Array<ProviderProfileModel | AgentModelDefinition>,
): AgentModelDefinition[] {
  if (modelAdditions.length === 0) {
    return baseModels;
  }

  const mergedModels = [...baseModels];
  let hasAdditionalDefault = false;

  for (const model of modelAdditions) {
    const additionalModel = mapModel(provider, model);
    hasAdditionalDefault ||= additionalModel.isDefault === true;

    const existingIndex = mergedModels.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex === -1) {
      mergedModels.push(additionalModel);
      continue;
    }

    const existingModel = mergedModels[existingIndex];
    const explicitlyEnablesCompatibilityModel =
      existingModel?.isSelectable === false && additionalModel.isSelectable === undefined;
    mergedModels[existingIndex] = {
      ...existingModel,
      ...additionalModel,
      ...(explicitlyEnablesCompatibilityModel ? { isSelectable: true } : {}),
    };
  }

  if (!hasAdditionalDefault) {
    return mergedModels;
  }

  const additionalDefaultIds = new Set(
    modelAdditions.filter((model) => model.isDefault === true).map((model) => model.id),
  );

  return mergedModels.map((model) =>
    additionalDefaultIds.has(model.id) ? model : Object.assign({}, model, { isDefault: false }),
  );
}

// Every session member must cross this boundary, including optional capabilities.
type ForwardedAgentSession = { [K in keyof Required<AgentSession>]: AgentSession[K] };

export function wrapSessionProvider(provider: AgentProvider, inner: AgentSession): AgentSession {
  return {
    provider,
    get id() {
      return inner.id;
    },
    get capabilities() {
      return inner.capabilities;
    },
    get initialTimeline() {
      return inner.initialTimeline;
    },
    get persistenceUpdatedOnResume() {
      return inner.persistenceUpdatedOnResume;
    },
    get controls() {
      return inner.controls;
    },
    get openOptionsPatch() {
      return inner.openOptionsPatch;
    },
    usageSession: inner.usageSession?.bind(inner),
    run: (prompt, options) => inner.run(prompt, options),
    startTurn: (prompt, options) => inner.startTurn(prompt, options),
    get steerActiveTurn() {
      return inner.steerActiveTurn?.bind(inner);
    },
    subscribe: (callback) => inner.subscribe((event) => callback(mapStreamEvent(provider, event))),
    async *streamHistory() {
      for await (const event of inner.streamHistory()) {
        yield mapStreamEvent(provider, event);
      }
    },
    getRuntimeInfo: async () => mapRuntimeInfo(provider, await inner.getRuntimeInfo()),
    getAvailableModes: () => inner.getAvailableModes(),
    getCurrentMode: () => inner.getCurrentMode(),
    setMode: (modeId) => inner.setMode(modeId),
    getPendingPermissions: () => inner.getPendingPermissions(),
    respondToPermission: (requestId, response) => inner.respondToPermission(requestId, response),
    describePersistence: () => mapPersistenceHandle(provider, inner.describePersistence()),
    interrupt: () => inner.interrupt(),
    stopBackgroundWork: inner.stopBackgroundWork?.bind(inner),
    close: () => inner.close(),
    canStopRuntime: inner.canStopRuntime?.bind(inner),
    hasPendingWakeup: inner.hasPendingWakeup?.bind(inner),
    listCommands: inner.listCommands?.bind(inner),
    setModel: inner.setModel?.bind(inner),
    setThinkingOption: inner.setThinkingOption?.bind(inner),
    applyOptions: inner.applyOptions?.bind(inner),
    revertConversation: inner.revertConversation?.bind(inner),
    revertFiles: inner.revertFiles?.bind(inner),
    revertBoth: inner.revertBoth?.bind(inner),
    tryHandleOutOfBand: inner.tryHandleOutOfBand?.bind(inner),
  } satisfies ForwardedAgentSession;
}

function bindClientDirectMethods(inner: AgentClient) {
  return {
    shutdown: inner.shutdown?.bind(inner),
    resolveCreateConfig: inner.resolveCreateConfig?.bind(inner),
    resolveConfiguredModel: inner.resolveConfiguredModel?.bind(inner),
    isCreateConfigUnattended: inner.isCreateConfigUnattended?.bind(inner),
    resolveUsageLaunch: inner.resolveUsageLaunch?.bind(inner),
    requireLaunchWrap: inner.requireLaunchWrap?.bind(inner),
    getCatalogCacheKey: inner.getCatalogCacheKey?.bind(inner),
    getCatalogBinaryFingerprint: inner.getCatalogBinaryFingerprint?.bind(inner),
    checkAvailability: inner.checkAvailability?.bind(inner),
    getDiagnostic: inner.getDiagnostic?.bind(inner),
  };
}

// Maps wrapped registry clients back to their unmerged provider discovery call so
// persistent catalog caches store only discovered entries and apply config overlays on load.
const rawCatalogFetchers = new WeakMap<AgentClient, AgentClient["fetchCatalog"]>();

function wrapClientProvider(
  provider: AgentProvider,
  inner: AgentClient,
  profileModels: ProviderProfileModel[],
  additionalModels: ProviderProfileModel[],
  profileModelsAreAdditive: boolean,
  configuredOptions: ProviderOptions | undefined,
  supportsLaunchWrap: boolean,
): AgentClient {
  const listImportableSessions = inner.listImportableSessions?.bind(inner);
  const importSession = inner.importSession?.bind(inner);
  const listControls = inner.listControls?.bind(inner);
  const archiveNativeSession = inner.archiveNativeSession?.bind(inner);
  const unarchiveNativeSession = inner.unarchiveNativeSession?.bind(inner);
  const configuredModelIds = [...profileModels, ...additionalModels].map((model) => model.id);
  // Converted where it is used, so a malformed configured default fails the call that reads it
  // rather than the registry that holds every provider.
  const configuredDefaults = () =>
    convertLegacyOptions({ provider: inner.provider, options: configuredOptions });
  const withDefaults = (own: ProviderOptions | undefined) =>
    mergeProviderOptions(configuredDefaults(), own);

  const wrapped: AgentClient = {
    ...bindClientDirectMethods(inner),
    provider,
    get capabilities() {
      return inner.capabilities;
    },
    catalogRefresh: inner.catalogRefresh,
    supportsLaunchWrap,
    createSession: async (config, launchContext, options) =>
      wrapSessionProvider(
        provider,
        await inner.createSession(
          {
            ...config,
            provider: inner.provider,
            providerOptions: withDefaults(config.providerOptions),
          },
          launchContext,
          { ...options, configuredModelIds },
        ),
      ),
    resumeSession: async (handle, overrides, launchContext, options) =>
      wrapSessionProvider(
        provider,
        await inner.resumeSession(
          {
            ...handle,
            provider: inner.provider,
          },
          {
            ...overrides,
            provider: inner.provider,
            providerOptions: withDefaults(overrides?.providerOptions),
          },
          launchContext,
          { ...options, configuredModelIds },
        ),
      ),
    fetchCatalog: async (options, context) => {
      const catalog = await inner.fetchCatalog(
        { ...options, providerOptions: configuredDefaults() },
        context,
      );
      return {
        ...catalog,
        models: mergeModels(provider, profileModels, additionalModels, catalog.models, {
          profileModelsAreAdditive,
        }),
        modes: catalog.modes,
      };
    },
    resolveDefaultModeId: inner.resolveDefaultModeId
      ? async ({ config, env, signal }: ResolveAgentDefaultModeInput) =>
          await inner.resolveDefaultModeId?.({
            config: {
              ...config,
              provider: inner.provider,
              providerOptions: withDefaults(config.providerOptions),
            },
            env,
            signal,
          })
      : undefined,
    effectiveOptions: (own) => withDefaults(own) ?? {},
    listControls: listControls
      ? async (config) =>
          await listControls({
            ...config,
            provider: inner.provider,
            providerOptions: withDefaults(config.providerOptions),
          })
      : undefined,
    listImportableSessions: listImportableSessions
      ? async (options) =>
          await listImportableSessions({ ...options, providerOptions: configuredDefaults() })
      : undefined,
    importSession: importSession
      ? async (input, context) => {
          const imported = await importSession(input, {
            ...context,
            config: {
              ...context.config,
              provider: inner.provider,
              providerOptions: withDefaults(context.config.providerOptions),
            },
            storedConfig: {
              ...context.storedConfig,
              provider: inner.provider,
            },
          });
          const persistence = mapPersistenceHandle(provider, imported.persistence);
          if (!persistence) {
            throw new Error(`Provider '${provider}' import did not return persistence`);
          }
          return {
            ...imported,
            session: wrapSessionProvider(provider, imported.session),
            config: {
              ...imported.config,
              provider,
              providerOptions: context.storedConfig.providerOptions,
            },
            persistence,
          };
        }
      : undefined,
    archiveNativeSession: archiveNativeSession
      ? async (handle) => await archiveNativeSession({ ...handle, provider: inner.provider })
      : undefined,
    unarchiveNativeSession: unarchiveNativeSession
      ? async (handle) => await unarchiveNativeSession({ ...handle, provider: inner.provider })
      : undefined,
    isAvailable: (signal, options) => inner.isAvailable(signal, options),
    installation: inner.installation,
  };
  rawCatalogFetchers.set(wrapped, (options, context) =>
    inner.fetchCatalog({ ...options, providerOptions: configuredDefaults() }, context),
  );
  return wrapped;
}

function createRegistryEntry(
  logger: Logger,
  provider: AgentProvider,
  resolved: ResolvedProvider,
): ProviderDefinition {
  const modelClient = createResolvedProviderClient(logger, provider, resolved);
  const profileModels = resolveConfiguredModels(provider, modelClient, resolved.profileModels);
  const additionalModels = resolveConfiguredModels(
    provider,
    modelClient,
    resolved.additionalModels,
  );
  const hasReplacementModels = profileModels.length > 0 && !resolved.profileModelsAreAdditive;
  const replacementModels = hasReplacementModels
    ? profileModels.map((model) => mapModel(provider, model))
    : [];

  const decorateModes = (modes: AgentMode[]): AgentMode[] =>
    modes.map((mode) => {
      if (
        mode.icon &&
        mode.colorTier &&
        mode.permissionTier !== undefined &&
        mode.isUnattended !== undefined
      ) {
        return mode;
      }
      const definitionMode = resolved.definition.modes.find((d) => d.id === mode.id);
      if (!definitionMode) return mode;
      return Object.assign({}, mode, {
        icon: mode.icon ?? definitionMode.icon,
        colorTier: mode.colorTier ?? definitionMode.colorTier,
        ...(mode.permissionTier !== undefined || definitionMode.permissionTier !== undefined
          ? { permissionTier: mode.permissionTier ?? definitionMode.permissionTier }
          : {}),
        ...(mode.isUnattended !== undefined || definitionMode.isUnattended !== undefined
          ? { isUnattended: mode.isUnattended ?? definitionMode.isUnattended }
          : {}),
      });
    });

  const hasStaticModes = resolved.definition.modes.length > 0;

  const applyCatalogConfig = (catalog: ProviderCatalog): ProviderCatalog => {
    if (hasReplacementModels) {
      return {
        ...catalog,
        models: mergeModelAdditions(provider, replacementModels, additionalModels),
        modes: decorateModes(hasStaticModes ? resolved.definition.modes : catalog.modes),
      };
    }
    return {
      ...catalog,
      models: mergeModels(provider, profileModels, additionalModels, catalog.models, {
        profileModelsAreAdditive: resolved.profileModelsAreAdditive,
      }),
      modes: decorateModes(catalog.modes),
    };
  };

  const fetchRawCatalog = async (
    options: FetchCatalogOptions,
    client?: AgentClient,
    context?: ProviderRefreshContext,
  ): Promise<{ catalog: ProviderCatalog; discovered: boolean }> => {
    const catalogClient = client ?? modelClient;
    if (hasReplacementModels && hasStaticModes) {
      const defaultModeId = await runProviderRefreshActivity(
        context,
        "default-mode",
        async () =>
          await catalogClient.resolveDefaultModeId?.({
            config: {
              provider,
              cwd: options.scope === "workspace" ? options.cwd : process.cwd(),
            },
            signal: context?.signal,
          }),
      );
      return {
        discovered: false,
        catalog: {
          models: [],
          modes: resolved.definition.modes,
          defaultModeId,
        },
      };
    }
    const rawFetch = rawCatalogFetchers.get(catalogClient);
    const catalog = rawFetch
      ? await rawFetch(options, context)
      : await catalogClient.fetchCatalog(options, context);
    return { discovered: true, catalog };
  };

  const { createBaseClient: _createBaseClient, contract: _contract, ...configuration } = resolved;
  return {
    ...resolved.definition,
    catalogRefresh:
      resolved.definition.catalogRefresh ?? modelClient.catalogRefresh ?? "background",
    configuration,
    enabled: resolved.enabled,
    derivedFromProviderId: resolved.derivedFromProviderId,
    supportsExactMcpPreapproval: resolved.contract.supportsExactMcpPreapproval,
    supportsLaunchWrap: resolved.contract.supportsLaunchWrap === true,
    supportsToolFree: isToolFreeLaunchable(provider, resolved),
    applyToolPolicy: (config, toolPolicy) => {
      if (toolPolicy?.toolFree) {
        return applyToolFreePolicy(provider, resolved, { ...config, toolPolicy });
      }
      if (toolPolicy && !resolved.contract.supportsExactMcpPreapproval) {
        throw new ToolPolicyUnsupportedError(provider);
      }
      return {
        ...config,
        toolPolicy: toolPolicy
          ? (resolved.contract.applyToolPolicy?.(provider, toolPolicy) ?? toolPolicy)
          : undefined,
      };
    },
    createClient: (providerLogger: Logger) =>
      createResolvedProviderClient(providerLogger, provider, resolved),
    resolveCreateConfig: modelClient.resolveCreateConfig ?? resolveDefaultAgentCreateConfig,
    isCreateConfigUnattended:
      modelClient.isCreateConfigUnattended ?? isDefaultAgentCreateConfigUnattended,
    applyCatalogConfig,
    fetchRawCatalog,
    fetchCatalog: async (
      options: FetchCatalogOptions,
      client?: AgentClient,
      context?: ProviderRefreshContext,
    ) => applyCatalogConfig((await fetchRawCatalog(options, client, context)).catalog),
  };
}

function isToolFreeLaunchable(provider: AgentProvider, resolved: ResolvedProvider): boolean {
  const assertLaunchable = resolved.contract.assertToolFreeLaunchable;
  if (!assertLaunchable) return false;
  try {
    assertLaunchable({
      provider,
      runtimeSettings: resolved.runtimeSettings,
      providerOptions: resolved.providerOptions,
    });
    return true;
  } catch {
    return false;
  }
}

function applyToolFreePolicy(
  provider: AgentProvider,
  resolved: ResolvedProvider,
  config: AgentSessionConfig,
): AgentSessionConfig {
  const assertLaunchable = resolved.contract.assertToolFreeLaunchable;
  if (!assertLaunchable) {
    const reason = resolved.contract.toolFreeUnsupportedReason;
    throw new ToolFreeAgentError(
      "provider_unsupported",
      `Provider '${provider}' cannot run tool-free agents${reason ? `: ${reason}` : ""}`,
      provider,
    );
  }
  assertToolFreeRequest(config);
  // The options the session will launch with are the config.json defaults plus the agent's own.
  assertLaunchable({
    provider,
    runtimeSettings: resolved.runtimeSettings,
    providerOptions: mergeProviderOptions(resolved.providerOptions, config.providerOptions),
  });
  return { ...config, toolPolicy: { preapproved: [], toolFree: true } };
}

function createResolvedProviderClient(
  logger: Logger,
  provider: AgentProvider,
  resolved: ResolvedProvider,
): AgentClient {
  const inner = resolved.createBaseClient(logger);
  const profileModels = resolveConfiguredModels(provider, inner, resolved.profileModels);
  const additionalModels = resolveConfiguredModels(provider, inner, resolved.additionalModels);
  return wrapClientProvider(
    provider,
    inner,
    profileModels,
    additionalModels,
    resolved.profileModelsAreAdditive,
    resolved.providerOptions,
    resolved.contract.supportsLaunchWrap === true,
  );
}

interface RegisteredProvider {
  definition: AgentProviderDefinition;
  createClient: ProviderClientFactory;
  contract: ProviderContract;
  runtimeSettings?: ProviderRuntimeSettings;
  override?: ProviderOverride;
}

function resolveRegisteredProvider(input: RegisteredProvider): ResolvedProvider {
  const { definition, override, contract } = input;
  const runtimeSettings = mergeRuntimeSettings(input.runtimeSettings, toRuntimeSettings(override));
  return {
    definition: applyOverrideToDefinition(definition, override),
    runtimeSettings,
    profileModels: override?.models ?? [],
    additionalModels: override?.additionalModels ?? [],
    profileModelsAreAdditive: false,
    enabled: override?.enabled ?? definition.enabledByDefault ?? true,
    derivedFromProviderId: null,
    providerOptions: configuredProviderOptions(override),
    createBaseClient: (logger) => input.createClient(logger, runtimeSettings),
    contract,
  };
}

function buildResolvedBuiltinProviders(
  providerOverrides: Record<string, ProviderOverride>,
  runtimeSettings: AgentProviderRuntimeSettingsMap | undefined,
  options: Pick<
    BuildProviderRegistryOptions,
    "workspaceGitService" | "managedProcesses" | "ompRuntime" | "openCodeBridge"
  >,
  isDev: boolean,
): Map<string, ResolvedProvider> {
  const resolvedProviders = new Map<string, ResolvedProvider>();

  const definitions = isDev
    ? [...AGENT_PROVIDER_DEFINITIONS, ...DEV_AGENT_PROVIDER_DEFINITIONS]
    : AGENT_PROVIDER_DEFINITIONS;

  for (const definition of definitions) {
    const override = providerOverrides[definition.id];
    const factory = getProviderClientFactory(definition.id);
    resolvedProviders.set(
      definition.id,
      resolveRegisteredProvider({
        definition,
        override,
        runtimeSettings: runtimeSettings?.[definition.id],
        createClient: (logger, settings) =>
          factory(logger, settings, {
            workspaceGitService: options.workspaceGitService,
            managedProcesses: options.managedProcesses,
            ompRuntime: options.ompRuntime,
            openCodeBridge: options.openCodeBridge,
          }),
        contract: PROVIDER_CONTRACTS[definition.id] ?? UNSUPPORTED_PROVIDER_CONTRACT,
      }),
    );
  }

  return resolvedProviders;
}

function addDerivedProviders(
  resolvedProviders: Map<string, ResolvedProvider>,
  providerOverrides: Record<string, ProviderOverride>,
  options: Pick<BuildProviderRegistryOptions, "managedProcesses" | "openCodeBridge">,
): void {
  for (const [providerId, override] of Object.entries(providerOverrides)) {
    if (resolvedProviders.has(providerId) || BUILTIN_PROVIDER_IDS.includes(providerId)) {
      continue;
    }

    if (!override.extends) {
      // Plugin overrides can precede registration (including disabled or removed plugins).
      continue;
    }

    if (override.extends === "acp") {
      if (!override.command || !isNonEmptyStringArray(override.command)) {
        throw new Error(`ACP provider '${providerId}' requires a command`);
      }
      // Capture command in const for closure - TypeScript can't track type refinement inside closures
      const command = override.command;

      resolvedProviders.set(providerId, {
        definition: createDerivedDefinition(
          providerId,
          {
            id: providerId,
            label: override.label ?? providerId,
            description: override.description ?? "Custom ACP provider",
            defaultModeId: null,
            modes: [],
          },
          override,
        ),
        runtimeSettings: toRuntimeSettings(override),
        profileModels: override.models ?? [],
        additionalModels: override.additionalModels ?? [],
        profileModelsAreAdditive: false,
        enabled: override.enabled !== false,
        derivedFromProviderId: null,
        providerOptions: configuredProviderOptions(override),
        createBaseClient: (logger) => {
          const acpOptions = {
            logger,
            command,
            env: override.env,
            providerId,
            label: override.label ?? providerId,
          };
          if (providerId === "cursor") {
            return new CursorACPAgentClient(acpOptions);
          }
          if (providerId === "kimi") {
            return new KimiACPAgentClient(acpOptions);
          }
          if (providerId === "kiro") {
            return new KiroACPAgentClient(acpOptions);
          }
          if (providerId === "traecli") {
            return new TraeACPAgentClient(acpOptions);
          }
          return new GenericACPAgentClient(acpOptions);
        },
        contract:
          providerId === HUB_E2E_PROVIDER_ID
            ? HUB_E2E_PROVIDER_CONTRACT
            : CUSTOM_ACP_PROVIDER_CONTRACT,
      });
      continue;
    }

    const baseProviderId = override.extends;
    const baseProvider = resolvedProviders.get(baseProviderId);
    if (!baseProvider) {
      throw new Error(
        `Custom provider '${providerId}' extends unknown provider '${baseProviderId}'`,
      );
    }

    const mergedRuntimeSettings = mergeRuntimeSettings(
      baseProvider.runtimeSettings,
      toRuntimeSettings(override),
    );
    const baseDefinition = baseProvider.definition;
    const baseFactory = getProviderClientFactory(baseProviderId);
    const providerOptions = configuredProviderOptions(override) ?? baseProvider.providerOptions;

    resolvedProviders.set(providerId, {
      definition: createDerivedDefinition(providerId, baseDefinition, override),
      runtimeSettings: mergedRuntimeSettings,
      profileModels: override.models ?? [],
      additionalModels: override.additionalModels ?? [],
      profileModelsAreAdditive: false,
      enabled: override.enabled !== false,
      derivedFromProviderId: baseProviderId,
      providerOptions,
      createBaseClient: (logger) =>
        baseFactory(logger, mergedRuntimeSettings, {
          managedProcesses: options.managedProcesses,
          openCodeBridge: options.openCodeBridge,
          customProvider: {
            id: providerId,
            label: override.label ?? providerId,
            extends: baseProviderId,
          },
        }),
      contract: baseProvider.contract,
    });
  }
}

export function buildProviderRegistry(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Record<AgentProvider, ProviderDefinition> {
  const runtimeSettings = options?.runtimeSettings;
  const providerOverrides = options?.providerOverrides ?? {};
  const resolvedProviders = buildResolvedBuiltinProviders(
    providerOverrides,
    runtimeSettings,
    {
      workspaceGitService: options?.workspaceGitService,
      managedProcesses: options?.managedProcesses,
      ompRuntime: options?.ompRuntime,
      openCodeBridge: options?.openCodeBridge,
    },
    options?.isDev === true,
  );
  for (const [provider, definition] of Object.entries(options?.pluginProviders ?? {})) {
    if (resolvedProviders.has(provider)) {
      throw new Error(`Plugin provider '${provider}' conflicts with a built-in provider`);
    }
    const override = providerOverrides[provider];
    if (definition.requiresConfiguration && !override) continue;

    if (override?.extends) {
      logger.warn({ provider }, "Plugin provider shadowed by configured provider");
      continue;
    }
    resolvedProviders.set(
      provider,
      resolveRegisteredProvider({
        definition,
        override,
        runtimeSettings: runtimeSettings?.[provider],
        createClient: definition.createClient,
        contract: {
          supportsExactMcpPreapproval: definition.supportsExactMcpPreapproval,
          supportsLaunchWrap: definition.supportsLaunchWrap,
        },
      }),
    );
  }
  addDerivedProviders(resolvedProviders, providerOverrides, {
    managedProcesses: options?.managedProcesses,
    openCodeBridge: options?.openCodeBridge,
  });

  return Object.fromEntries(
    [...resolvedProviders.entries()].map(([provider, resolved]) => [
      provider,
      createRegistryEntry(logger, provider, resolved),
    ]),
  ) as Record<AgentProvider, ProviderDefinition>;
}

export function getProviderIds(
  registry: Record<AgentProvider, ProviderDefinition>,
): AgentProvider[] {
  return Object.keys(registry);
}

// Deprecated: Use buildProviderRegistry instead
export const PROVIDER_REGISTRY: Record<AgentProvider, ProviderDefinition> =
  null as unknown as Record<AgentProvider, ProviderDefinition>;

export function createAllClients(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Record<AgentProvider, AgentClient> {
  return createClientsFromRegistry(buildProviderRegistry(logger, options), logger);
}

export function createClientsFromRegistry(
  registry: Record<AgentProvider, ProviderDefinition>,
  logger: Logger,
): Record<AgentProvider, AgentClient> {
  return Object.fromEntries(
    Object.entries(registry).map(([provider, definition]) => [
      provider,
      definition.createClient(logger),
    ]),
  ) as Record<AgentProvider, AgentClient>;
}

export async function shutdownProviders(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Promise<void> {
  const clients = createAllClients(logger, options);
  await shutdownAgentClients(Object.values(clients), logger);
}

export async function shutdownAgentClients(
  clients: Iterable<AgentClient>,
  logger: Logger,
): Promise<void> {
  await Promise.all(
    Array.from(clients).map(async (client) => {
      if (!client.shutdown) return;
      try {
        await client.shutdown();
      } catch (error) {
        logger.warn({ err: error, provider: client.provider }, "Provider client shutdown failed");
      }
    }),
  );
}

function configuredProviderOptions(
  override: ProviderOverride | undefined,
): ProviderOptions | undefined {
  // COMPAT(providerParams): added in v0.10.0, remove after 2027-03-30 once configs use options.
  // options wins as a whole record when both spellings are supplied.
  return override?.options ?? override?.params;
}
