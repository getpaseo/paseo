import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import type { Logger } from "pino";
import { normalizeAgentModelCatalog, type ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";

import type {
  AgentClient,
  AgentCreateConfigUnattendedInput,
  AgentMode,
  AgentModelDefinition,
  AgentPersistenceHandle,
  AgentProvider,
  AgentRuntimeInfo,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  FetchCatalogOptions,
  ProviderCatalog,
  ProviderInstanceIdentity,
  ProviderRefreshContext,
  ResolveAgentCreateConfigInput,
  ResolveAgentCreateConfigResult,
  ResolveAgentDefaultModeInput,
} from "./agent-sdk-types.js";
import {
  isDefaultAgentCreateConfigUnattended,
  resolveDefaultAgentCreateConfig,
} from "./create-agent-mode.js";
import { normalizeAgentModelDefinition } from "./agent-sdk-types.js";
import { runProviderRefreshActivity } from "./provider-refresh-deadline.js";
import {
  applyInstanceRuntime,
  createInProcessInstancePort,
  createInstanceRuntimeClient,
  type CreateProviderInstancePortInput,
  type ProviderInstanceOverride,
  type ProviderInstancePort,
  type ProviderInstanceRuntime,
  type ProviderInstanceStorage,
} from "./provider-instances/index.js";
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
import {
  convertLegacyOptions,
  MalformedLegacyOptionError,
  resolveAdapter,
} from "./option-controls.js";
import { mergeProviderOptions } from "./provider-options.js";
import { formatProviderDiagnostic } from "./providers/diagnostic-utils.js";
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

export interface ProviderPresentationConfig {
  label: string;
  description: string;
  order?: number;
}

export interface ProviderRuntimeConfig {
  definition: Omit<AgentProviderDefinition, "label" | "description">;
  runtimeSettings?: ProviderRuntimeSettings;
  profileModels: ProviderProfileModel[];
  additionalModels: ProviderProfileModel[];
  profileModelsAreAdditive: boolean;
  enabled: boolean;
  derivedFromProviderId: string | null;
  providerOptions?: ProviderOptions;
  configurationError?: string;
  /** The saved instance configuration; changing it relaunches the provider. */
  instance?: ProviderInstanceOverride;
}

export interface ProviderDefinition extends AgentProviderDefinition {
  /** Allows ownership checks even when the profile has no active client. */
  nativeSessionStoreKey?: AgentClient["nativeSessionStoreKey"];
  /** Presentation fields whose edits update snapshots without reloading runtime or catalogs. */
  presentation: ProviderPresentationConfig;
  /** Runtime inputs after overrides and inheritance; plugin registrations are owned separately. */
  configuration: ProviderRuntimeConfig | null;
  iconSvg?: string;
  enabled: boolean;
  /**
   * The id of another *registered* provider this one extends (e.g. a Z.AI
   * profile that extends "claude"). null for built-in providers, for generic
   * ACP providers (which only extend the literal "acp" sentinel), and for
   * unresolved extends targets in error state.
   */
  derivedFromProviderId: string | null;
  configurationError?: string;
  supportsLaunchWrap: boolean;
  /** Resolves how this instance launches and owns its secrets and files. */
  instancePort?: ProviderInstancePort;
  /**
   * The settings a launch of this provider uses: what the user configured plus what the instance
   * adds. Rejects when the instance cannot resolve (a missing secret), so no caller falls back to
   * the ambient environment. Clients and usage discovery launch from the same answer.
   */
  launchRuntimeSettings: () => Promise<ProviderRuntimeSettings | undefined>;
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
  supportsLaunchWrap: boolean;
  /** Present when instances of this provider are configurable (it declares instance hooks). */
  createInstancePort?: (input: CreateProviderInstancePortInput) => ProviderInstancePort;
  createClient: (
    logger: Logger,
    runtimeSettings?: ProviderRuntimeSettings,
    providerInstance?: ProviderInstanceIdentity,
  ) => AgentClient;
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
  /** A provider's name in the registry now in service; a rename does not rebuild its port. */
  providerLabel?: (id: string) => string | undefined;
  /** Instance hooks of built-in providers, by provider id. */
  builtinInstanceHooks?: Record<string, ProviderInstanceHooks>;
  /** Where instance directories and secrets live. Without it, instances are not configurable. */
  instanceStorage?: ProviderInstanceStorage;
}

interface ProviderClientFactoryOptions extends Pick<
  BuildProviderRegistryOptions,
  "workspaceGitService" | "managedProcesses" | "ompRuntime"
> {
  openCodeBridge?: OpenCodeBridge;
  providerInstance?: ProviderInstanceIdentity;
}

type ProviderClientFactory = (
  logger: Logger,
  runtimeSettings?: ProviderRuntimeSettings,
  options?: ProviderClientFactoryOptions,
) => AgentClient;

type ResolvedProviderDefinition = AgentProviderDefinition & { iconSvg?: string };

interface ResolvedProvider {
  definition: ResolvedProviderDefinition;
  order?: number;
  runtimeSettings?: ProviderRuntimeSettings;
  profileModels: ProviderProfileModel[];
  additionalModels: ProviderProfileModel[];
  profileModelsAreAdditive: boolean;
  enabled: boolean;
  derivedFromProviderId: string | null;
  providerOptions?: ProviderOptions;
  configurationError?: string;
  instance?: ProviderInstanceOverride;
  instancePort?: ProviderInstancePort;
  /** `settings` are the effective launch settings: configured ones plus what the instance added. */
  createBaseClient: (logger: Logger, settings: ProviderRuntimeSettings | undefined) => AgentClient;
  contract: ProviderContract;
}

interface ToolFreeLaunchInput {
  provider: string;
  runtimeSettings: ProviderRuntimeSettings | undefined;
  providerOptions: ProviderOptions | undefined;
}

interface ProviderContract {
  /** Sessions spawn their harness behind an `agent.open.before` wrap. */
  supportsLaunchWrap?: boolean;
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
    supportsLaunchWrap: true,
    toolFreeUnsupportedReason:
      "Claude Code applies managed policy changes, including hooks, during a session and does not let them be blocked, so Paseo cannot keep a prompt away from managed hooks",
  },

  codex: { supportsLaunchWrap: true },
  copilot: { supportsLaunchWrap: true },
  opencode: { supportsLaunchWrap: true },
  pi: { supportsLaunchWrap: true },
  omp: { supportsLaunchWrap: true },
};

const NO_LAUNCH_WRAP_CONTRACT: ProviderContract = {};

// A user-defined ACP provider is a local command, which starts behind the wrap.
const CUSTOM_ACP_PROVIDER_CONTRACT: ProviderContract = {
  supportsLaunchWrap: true,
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
      providerInstance: options?.providerInstance,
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
  definition: ResolvedProviderDefinition,
  override?: ProviderOverride,
): ResolvedProviderDefinition {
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
  baseDefinition: ResolvedProviderDefinition,
  override: ProviderOverride,
): ResolvedProviderDefinition {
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
  if (event.type === "model_changed") {
    return { ...event, provider, runtimeInfo: mapRuntimeInfo(provider, event.runtimeInfo) };
  }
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

/** Turns a configured model that no catalog row describes into a full definition. */
type ConfiguredModelResolver = (model: ProviderProfileModel) => AgentModelDefinition;

function configuredModelResolver(
  provider: AgentProvider,
  client: AgentClient,
  catalogModels: readonly AgentModelDefinition[],
): ConfiguredModelResolver {
  return (model) => {
    const mapped = mapModel(provider, model);
    const resolved = client.resolveConfiguredModel?.(mapped, catalogModels) ?? mapped;
    return normalizeAgentModelDefinition(resolved);
  };
}

/**
 * The fields a configured entry changes on a model already listed: the ones the user wrote. A label
 * equal to the ID is the placeholder "Add custom" saves, so it does not rename the model.
 */
function configuredOverrides(
  provider: AgentProvider,
  model: ProviderProfileModel,
): Partial<AgentModelDefinition> {
  const { label, ...overrides } = mapModel(provider, model);
  return label === model.id ? overrides : { ...overrides, label };
}

function mergeModels(
  provider: AgentProvider,
  client: AgentClient,
  profileModels: ProviderProfileModel[],
  additionalModels: ProviderProfileModel[],
  runtimeModels: AgentModelDefinition[],
  options?: { profileModelsAreAdditive?: boolean },
): AgentModelDefinition[] {
  const baseModels = runtimeModels.map((model) => mapModel(provider, model));
  const resolveModel = configuredModelResolver(provider, client, baseModels);
  if (profileModels.length > 0 && options?.profileModelsAreAdditive !== true) {
    return mergeModelAdditions(
      provider,
      profileModels.map(resolveModel),
      additionalModels,
      resolveModel,
    );
  }

  return mergeModelAdditions(
    provider,
    baseModels,
    [...profileModels, ...additionalModels],
    resolveModel,
  );
}

function mergeModelAdditions(
  provider: AgentProvider,
  baseModels: AgentModelDefinition[],
  modelAdditions: ProviderProfileModel[],
  resolveModel: ConfiguredModelResolver,
): AgentModelDefinition[] {
  if (modelAdditions.length === 0) {
    return baseModels;
  }

  const mergedModels = [...baseModels];
  let hasAdditionalDefault = false;

  for (const model of modelAdditions) {
    hasAdditionalDefault ||= model.isDefault === true;

    const existingIndex = mergedModels.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex === -1) {
      mergedModels.push(resolveModel(model));
      continue;
    }

    const existingModel = mergedModels[existingIndex]!;
    mergedModels[existingIndex] = {
      ...existingModel,
      ...configuredOverrides(provider, model),
      // Listing a hidden compatibility entry in configuration makes it selectable.
      ...(existingModel.isSelectable === false ? { isSelectable: true } : {}),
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
    subscribe: (callback, options) =>
      inner.subscribe(
        (event, delivery) => callback(mapStreamEvent(provider, event), delivery),
        options,
      ),
    async *streamHistory() {
      for await (const event of inner.streamHistory()) {
        yield mapStreamEvent(provider, event);
      }
    },
    get replayedSubagents() {
      const replayed = inner.replayedSubagents?.bind(inner);
      return replayed && (() => replayed().map(({ type, event }) => ({ type, provider, event })));
    },
    getRuntimeInfo: async () => mapRuntimeInfo(provider, await inner.getRuntimeInfo()),
    getAvailableModes: () => inner.getAvailableModes(),
    getCurrentMode: () => inner.getCurrentMode(),
    setMode: (modeId) => inner.setMode(modeId),
    getPendingPermissions: () => inner.getPendingPermissions(),
    respondToPermission: (requestId, response) => inner.respondToPermission(requestId, response),
    describePersistence: () => mapPersistenceHandle(provider, inner.describePersistence()),
    interrupt: () => inner.interrupt(),
    forceInterrupt: inner.forceInterrupt?.bind(inner),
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
    retire: inner.retire?.bind(inner),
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
  const listCommands = inner.listCommands?.bind(inner);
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
    nativeSessionStoreKey: inner.nativeSessionStoreKey?.bind(inner),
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
        models: mergeModels(provider, inner, profileModels, additionalModels, catalog.models, {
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
    resolveCapabilities: inner.resolveCapabilities
      ? (own) => inner.resolveCapabilities!(withDefaults(own))
      : undefined,
    listCommands: listCommands
      ? async (config) =>
          await listCommands({
            ...config,
            provider: inner.provider,
            providerOptions: withDefaults(config.providerOptions),
          })
      : undefined,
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
  const { profileModels, additionalModels } = resolved;
  const hasReplacementModels = profileModels.length > 0 && !resolved.profileModelsAreAdditive;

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
    const useStaticModes = hasReplacementModels && hasStaticModes;
    return {
      ...catalog,
      models: mergeModels(provider, modelClient, profileModels, additionalModels, catalog.models, {
        profileModelsAreAdditive: resolved.profileModelsAreAdditive,
      }),
      modes: decorateModes(useStaticModes ? resolved.definition.modes : catalog.modes),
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

  const { label, description, ...runtimeDefinition } = resolved.definition;
  const presentation: ProviderPresentationConfig = {
    label,
    description,
    ...(resolved.order !== undefined ? { order: resolved.order } : {}),
  };
  const configuration: ProviderRuntimeConfig = {
    definition: runtimeDefinition,
    runtimeSettings: resolved.runtimeSettings,
    profileModels: resolved.profileModels,
    additionalModels: resolved.additionalModels,
    profileModelsAreAdditive: resolved.profileModelsAreAdditive,
    enabled: resolved.enabled,
    derivedFromProviderId: resolved.derivedFromProviderId,
    providerOptions: resolved.providerOptions,
    ...(resolved.instance ? { instance: resolved.instance } : {}),
    ...(resolved.configurationError ? { configurationError: resolved.configurationError } : {}),
  };
  return {
    ...resolved.definition,
    ...(resolved.instancePort ? { instancePort: resolved.instancePort } : {}),
    nativeSessionStoreKey: modelClient.nativeSessionStoreKey,
    catalogRefresh:
      resolved.definition.catalogRefresh ?? modelClient.catalogRefresh ?? "background",
    presentation,
    configuration,
    enabled: resolved.enabled,
    derivedFromProviderId: resolved.derivedFromProviderId,
    ...(resolved.configurationError ? { configurationError: resolved.configurationError } : {}),
    supportsLaunchWrap: resolved.contract.supportsLaunchWrap === true,
    launchRuntimeSettings: async () =>
      launchSettings(resolved, await resolved.instancePort?.resolveRuntime()),
    supportsToolFree: isToolFreeLaunchable(provider, resolved),
    applyToolPolicy: (config, toolPolicy) => {
      if (toolPolicy?.toolFree) {
        return applyToolFreePolicy(provider, resolved, { ...config, toolPolicy });
      }
      return { ...config, toolPolicy };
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
  // What configuration declares per ID, by the same rules that build the catalog.
  const declare: ConfiguredModelResolver = (model) => mapModel(provider, model);
  const configuredModels = normalizeAgentModelCatalog(
    mergeModelAdditions(
      provider,
      resolved.profileModels.map(declare),
      resolved.additionalModels,
      declare,
    ),
  );
  const createBaseClient = (settings: ProviderRuntimeSettings | undefined): AgentClient => {
    const client = resolved.createBaseClient(logger, settings);
    client.declareConfiguredModels?.(configuredModels);
    return client;
  };
  const inner = resolved.instancePort
    ? createInstanceRuntimeClient({
        port: resolved.instancePort,
        createClient: (runtime) => createBaseClient(launchSettings(resolved, runtime)),
      })
    : createBaseClient(resolved.runtimeSettings);
  return wrapClientProvider(
    provider,
    inner,
    resolved.profileModels,
    resolved.additionalModels,
    resolved.profileModelsAreAdditive,
    resolved.providerOptions,
    resolved.contract.supportsLaunchWrap === true,
  );
}

/** What a launch uses: the configured settings, plus the instance's contribution once resolved. */
function launchSettings(
  resolved: ResolvedProvider,
  runtime: ProviderInstanceRuntime | undefined,
): ProviderRuntimeSettings | undefined {
  return runtime
    ? applyInstanceRuntime(resolved.runtimeSettings, runtime)
    : resolved.runtimeSettings;
}

function createConfigurationErrorClient(
  provider: AgentProvider,
  errorMessage: string,
): AgentClient {
  return {
    provider,
    capabilities: {
      supportsStreaming: false,
      supportsSessionPersistence: false,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    createSession: async () => {
      throw new Error(errorMessage);
    },
    resumeSession: async () => {
      throw new Error(errorMessage);
    },
    isAvailable: async () => false,
    checkAvailability: async () => ({ status: "error", message: errorMessage }),
    fetchCatalog: async () => {
      throw new Error(errorMessage);
    },
    getDiagnostic: async () => ({
      diagnostic: formatProviderDiagnostic(provider, [{ label: "Error", value: errorMessage }]),
    }),
  };
}

function registerBuiltinProviders(
  options: Pick<
    BuildProviderRegistryOptions,
    | "workspaceGitService"
    | "managedProcesses"
    | "ompRuntime"
    | "openCodeBridge"
    | "isDev"
    | "builtinInstanceHooks"
  >,
): Map<string, RegisteredProviderDefinition> {
  const registered = new Map<string, RegisteredProviderDefinition>();
  const definitions = options.isDev
    ? [...AGENT_PROVIDER_DEFINITIONS, ...DEV_AGENT_PROVIDER_DEFINITIONS]
    : AGENT_PROVIDER_DEFINITIONS;

  for (const definition of definitions) {
    const factory = PROVIDER_CLIENT_FACTORIES[definition.id];
    if (!factory) {
      throw new Error(`No provider client factory registered for '${definition.id}'`);
    }
    const hooks = options.builtinInstanceHooks?.[definition.id];
    registered.set(definition.id, {
      ...definition,
      supportsLaunchWrap: PROVIDER_CONTRACTS[definition.id]?.supportsLaunchWrap === true,
      ...(hooks
        ? { createInstancePort: (input) => createInProcessInstancePort({ ...input, hooks }) }
        : {}),
      createClient: (logger, runtimeSettings, providerInstance) =>
        factory(logger, runtimeSettings, {
          workspaceGitService: options.workspaceGitService,
          managedProcesses: options.managedProcesses,
          ompRuntime: options.ompRuntime,
          openCodeBridge: options.openCodeBridge,
          providerInstance,
        }),
    });
  }

  return registered;
}

function pickAgentProviderDefinition(
  definition: RegisteredProviderDefinition,
): ResolvedProviderDefinition {
  const {
    createClient: _createClient,
    createInstancePort: _createInstancePort,
    supportsLaunchWrap: _supportsLaunchWrap,
    requiresConfiguration: _requiresConfiguration,
    ...providerDefinition
  } = definition;
  return providerDefinition;
}

/**
 * The port for one configured instance. A provider that declares instance hooks always has one;
 * any other gets one only when the user configured an instance, so its files and secrets can be
 * cleaned up when the instance is deleted. An instance whose base provider is not registered (its
 * plugin is offline) always has one: the base may hold secrets for it, and deleting the instance
 * must still remove them.
 */
function resolveInstance(input: {
  id: string;
  baseProvider: string;
  base: RegisteredProviderDefinition | undefined;
  override: ProviderOverride | undefined;
  storage: ProviderInstanceStorage | undefined;
  /** The provider's name in this registry, used until `providerLabel` knows a newer one. */
  label: string;
  providerLabel: BuildProviderRegistryOptions["providerLabel"];
}): { instance: ProviderInstanceOverride; instancePort: ProviderInstancePort } | undefined {
  const { id, baseProvider, base, override, storage, providerLabel } = input;
  const configured = override?.instanceSettings !== undefined;
  if (!storage || (base && !base.createInstancePort && !configured)) return undefined;
  const instance: ProviderInstanceOverride = {
    ...(override?.instanceSettings ? { instanceSettings: override.instanceSettings } : {}),
    ...(override?.env ? { env: override.env } : {}),
  };
  const label = () => providerLabel?.(id) ?? input.label;
  const portInput = { id, baseProvider, label, override: instance, storage };
  return {
    instance,
    instancePort: base?.createInstancePort
      ? base.createInstancePort(portInput)
      : createInProcessInstancePort(portInput),
  };
}

function resolveRegisteredProvider(input: {
  definition: RegisteredProviderDefinition;
  runtimeSettings?: ProviderRuntimeSettings;
  override?: ProviderOverride;
  instanceStorage?: ProviderInstanceStorage;
  providerLabel?: BuildProviderRegistryOptions["providerLabel"];
}): ResolvedProvider {
  const { definition, override } = input;
  const resolvedDefinition = applyOverrideToDefinition(
    pickAgentProviderDefinition(definition),
    override,
  );
  const runtimeSettings = mergeRuntimeSettings(input.runtimeSettings, toRuntimeSettings(override));
  const instanceIdentity: ProviderInstanceIdentity = {
    id: definition.id,
    label: resolvedDefinition.label,
    extends: null,
  };
  return {
    definition: resolvedDefinition,
    order: override?.order,
    runtimeSettings,
    profileModels: override?.models ?? [],
    additionalModels: override?.additionalModels ?? [],
    profileModelsAreAdditive: false,
    enabled: override?.enabled ?? definition.enabledByDefault ?? true,
    derivedFromProviderId: null,
    providerOptions: configuredProviderOptions(override),
    ...resolveInstance({
      id: definition.id,
      baseProvider: definition.id,
      base: definition,
      override,
      storage: input.instanceStorage,
      label: resolvedDefinition.label,
      providerLabel: input.providerLabel,
    }),
    createBaseClient: (logger, settings) =>
      definition.createClient(logger, settings, instanceIdentity),
    contract: {
      ...PROVIDER_CONTRACTS[definition.id],
      supportsLaunchWrap: definition.supportsLaunchWrap,
    },
  };
}

function createCustomAcpClient(
  providerId: string,
  override: ProviderOverride,
  command: [string, ...string[]],
  logger: Logger,
): AgentClient {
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
}

function addDerivedProviders(
  registeredBases: ReadonlyMap<string, RegisteredProviderDefinition>,
  resolvedProviders: Map<string, ResolvedProvider>,
  providerOverrides: Record<string, ProviderOverride>,
  instanceStorage: ProviderInstanceStorage | undefined,
  providerLabel: BuildProviderRegistryOptions["providerLabel"],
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
        order: override.order,
        runtimeSettings: toRuntimeSettings(override),
        profileModels: override.models ?? [],
        additionalModels: override.additionalModels ?? [],
        profileModelsAreAdditive: false,
        enabled: override.enabled !== false,
        derivedFromProviderId: null,
        providerOptions: configuredProviderOptions(override),
        createBaseClient: (logger) => createCustomAcpClient(providerId, override, command, logger),
        contract: CUSTOM_ACP_PROVIDER_CONTRACT,
      });
      continue;
    }

    if (!override.label) {
      throw new Error(`Custom provider '${providerId}' requires a label`);
    }

    const baseProviderId = override.extends;
    const baseRegistered = registeredBases.get(baseProviderId);
    const baseResolved = resolvedProviders.get(baseProviderId);
    if (!baseRegistered || !baseResolved) {
      const errorMessage = `Custom provider '${providerId}' extends unknown provider '${baseProviderId}'`;
      resolvedProviders.set(providerId, {
        definition: {
          id: providerId,
          label: override.label,
          description: override.description ?? "",
          defaultModeId: null,
          modes: [],
        },
        order: override.order,
        runtimeSettings: toRuntimeSettings(override),
        profileModels: override.models ?? [],
        additionalModels: override.additionalModels ?? [],
        profileModelsAreAdditive: false,
        enabled: override.enabled !== false,
        derivedFromProviderId: null,
        providerOptions: configuredProviderOptions(override),
        configurationError: errorMessage,
        ...resolveInstance({
          id: providerId,
          baseProvider: baseProviderId,
          base: undefined,
          override,
          storage: instanceStorage,
          label: override.label,
          providerLabel,
        }),
        createBaseClient: () => createConfigurationErrorClient(providerId, errorMessage),
        contract: NO_LAUNCH_WRAP_CONTRACT,
      });
      continue;
    }

    const mergedRuntimeSettings = mergeRuntimeSettings(
      baseResolved.runtimeSettings,
      toRuntimeSettings(override),
    );
    const adapter = resolveAdapter({
      provider: baseProviderId,
      extendsOf: (id) => resolvedProviders.get(id)?.derivedFromProviderId,
    });
    const providerOptions = mergeProviderOptions(
      convertLayerOptions(adapter, baseResolved.providerOptions),
      convertLayerOptions(adapter, configuredProviderOptions(override)),
    );
    const instanceIdentity: ProviderInstanceIdentity = {
      id: providerId,
      label: override.label,
      extends: baseProviderId,
    };

    resolvedProviders.set(providerId, {
      definition: createDerivedDefinition(providerId, baseResolved.definition, override),
      order: override.order,
      runtimeSettings: mergedRuntimeSettings,
      profileModels: override.models ?? [],
      additionalModels: override.additionalModels ?? [],
      profileModelsAreAdditive: false,
      enabled: override.enabled !== false,
      derivedFromProviderId: baseProviderId,
      providerOptions,
      ...resolveInstance({
        id: providerId,
        baseProvider: baseProviderId,
        base: baseRegistered,
        override,
        storage: instanceStorage,
        label: override.label,
        providerLabel,
      }),
      createBaseClient: (logger, settings) =>
        baseRegistered.createClient(logger, settings, instanceIdentity),
      contract: baseResolved.contract,
    });
  }
}

function registerPluginProviders(input: {
  logger: Logger;
  registeredBases: Map<string, RegisteredProviderDefinition>;
  pluginProviders: Record<string, RegisteredProviderDefinition>;
  providerOverrides: Record<string, ProviderOverride>;
}): void {
  const { logger, registeredBases, pluginProviders, providerOverrides } = input;
  for (const [provider, definition] of Object.entries(pluginProviders)) {
    if (registeredBases.has(provider)) {
      throw new Error(`Plugin provider '${provider}' conflicts with a built-in provider`);
    }
    const override = providerOverrides[provider];
    if (definition.requiresConfiguration && !override) continue;

    if (override?.extends) {
      logger.warn({ provider }, "Plugin provider shadowed by configured provider");
      continue;
    }
    registeredBases.set(provider, definition);
  }
}

/**
 * The definition after an edit to presentation only. Nothing that launches changed, so the
 * clients already running keep the port and client factory they were built from: a rebuilt port
 * would take the instance over from the one those clients resolve through.
 */
export function applyPresentationEdit(
  before: ProviderDefinition,
  after: ProviderDefinition,
): ProviderDefinition {
  return {
    ...after,
    ...(before.instancePort ? { instancePort: before.instancePort } : {}),
    launchRuntimeSettings: before.launchRuntimeSettings,
    createClient: before.createClient,
  };
}

export function buildProviderRegistry(
  logger: Logger,
  options?: BuildProviderRegistryOptions,
): Record<AgentProvider, ProviderDefinition> {
  const runtimeSettings = options?.runtimeSettings;
  const providerOverrides = options?.providerOverrides ?? {};
  const registeredBases = registerBuiltinProviders({
    workspaceGitService: options?.workspaceGitService,
    managedProcesses: options?.managedProcesses,
    ompRuntime: options?.ompRuntime,
    openCodeBridge: options?.openCodeBridge,
    isDev: options?.isDev === true,
    builtinInstanceHooks: options?.builtinInstanceHooks,
  });

  registerPluginProviders({
    logger,
    registeredBases,
    pluginProviders: options?.pluginProviders ?? {},
    providerOverrides,
  });

  const resolvedProviders = new Map<string, ResolvedProvider>();
  for (const [provider, definition] of registeredBases) {
    resolvedProviders.set(
      provider,
      resolveRegisteredProvider({
        definition,
        override: providerOverrides[provider],
        runtimeSettings: runtimeSettings?.[provider],
        instanceStorage: options?.instanceStorage,
        providerLabel: options?.providerLabel,
      }),
    );
  }

  addDerivedProviders(
    registeredBases,
    resolvedProviders,
    providerOverrides,
    options?.instanceStorage,
    options?.providerLabel,
  );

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

/**
 * Converts one layer's deprecated option spellings before layers merge, so an explicit value on
 * a profile beats the base's current spelling of the same option. A malformed value stays as
 * written and fails the call that reads it.
 */
function convertLayerOptions(
  adapter: string,
  options: ProviderOptions | undefined,
): ProviderOptions | undefined {
  try {
    return convertLegacyOptions({ provider: adapter, options });
  } catch (error) {
    if (error instanceof MalformedLegacyOptionError) return options;
    throw error;
  }
}

function configuredProviderOptions(
  override: ProviderOverride | undefined,
): ProviderOptions | undefined {
  // COMPAT(providerParams): added in v0.10.0, remove after 2027-03-30 once configs use options.
  // options wins as a whole record when both spellings are supplied.
  return override?.options ?? override?.params;
}
