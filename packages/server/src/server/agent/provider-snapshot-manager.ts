import { normalizeAgentModelCatalog, type ProviderOptions } from "@getpaseo/protocol/agent-types";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Logger } from "pino";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import pLimit, { type LimitFunction } from "p-limit";

import { invalidateExecutableCache } from "../../executable-resolution/executable-resolution.js";
import { expandTilde } from "../../utils/path.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import {
  checkClientAvailability,
  filterSelectableAgentModels,
  type AgentClient,
  type AgentCreateConfigParent,
  type AgentMode,
  type AgentModelDefinition,
  type AgentOptionControl,
  type AgentProvider,
  type AgentSessionConfig,
  type FetchCatalogOptions,
  type ProviderSnapshotEntry,
  type HostUsageProvider,
  type ProviderUsageEnvironment,
  type UsageProviders,
} from "./agent-sdk-types.js";
import {
  classifyModePrivilege,
  isDefaultAgentCreateConfigUnattended,
  mergeAgentModeMetadata,
  type AgentModePrivilege,
} from "./create-agent-mode.js";
import { ProviderCatalogCache } from "./provider-catalog-cache.js";
import {
  raceProviderRefreshAbort,
  runProviderRefreshWithDeadline,
} from "./provider-refresh-deadline.js";
import type { ManagedAgent } from "./agent-manager.js";

import type { WorkspaceGitService } from "../workspace-git-service.js";
import type { ManagedProcessRegistry } from "../managed-processes/managed-processes.js";
import type { OpenCodeBridge } from "./providers/opencode/bridge.js";
import {
  buildProviderUsageLaunch,
  createProviderEnv,
  type AgentProviderRuntimeSettingsMap,
  type ProviderOverride,
  type ProviderRuntimeSettings,
} from "./provider-launch-config.js";
import {
  applyPresentationEdit,
  buildProviderRegistry,
  shutdownAgentClients,
  type ProviderDefinition,
} from "./provider-registry.js";
import { providerOrder } from "./provider-order.js";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import type { ProviderInstanceSettingsSnapshot } from "@getpaseo/protocol/provider-config";
import { applyMutableProviderConfigToOverrides } from "../daemon-config-store.js";
import {
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
} from "./providers/diagnostic-utils.js";
import type { MutableDaemonConfig } from "../daemon-config-store.js";
import type { HubExecutionAgentValidationIssue } from "@getpaseo/protocol/messages";
import {
  type AgentConfigurationValidationInput,
  validateAgentConfigurationAgainstProvider,
} from "./agent-configuration-validator.js";
import { PluginAgentClientRegistry, type HostedProviderRegistration } from "./plugin-provider.js";
import { convertLegacyClaudeUltracode, resolveAdapter } from "./option-controls.js";
import {
  removeSavedInstance,
  type ProviderInstancePort,
  type ProviderInstanceStorage,
} from "./provider-instances/index.js";
import { FirstStatusHold } from "./first-status-hold.js";
import { LatestReading } from "./latest-reading.js";
import { ProviderInstallations } from "./provider-installation/provider-installations.js";
import {
  ProviderRefreshSchedule,
  systemProviderRefreshTimers,
  type ProviderRefreshTimers,
} from "./provider-refresh-schedule.js";
import { readConfiguredProviderIcon } from "./provider-icon.js";

type TargetUsageScope = Extract<UsageScope, { kind: "session" }>;
interface TargetUsageScopeCacheEntry {
  at: number;
  scope: Promise<TargetUsageScope>;
}

const DEFAULT_REFRESH_TIMEOUT_MS = 120_000;
const MAX_REFRESH_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_DIAGNOSTIC_TIMEOUT_MS = 120_000;
const USAGE_PROVIDER_ACTIVITY_TIMEOUT_MS = 5_000;
const USAGE_PROVIDER_ACTIVITY_TTL_MS = 300_000;
const CHANGE_COALESCE_MS = 25;
const PROVIDER_REFRESH_DEADLINE_ENV = "PASEO_PROVIDER_REFRESH_TIMEOUT_MS";
/** How long shutdown waits for aborted probes; a provider ignoring the abort must not hang it. */
const PROBE_SHUTDOWN_GRACE_MS = 10_000;
/**
 * How long a refresh waits on one workspace directory check. A stalled network or FUSE mount
 * keeps its target rather than holding up every other workspace's refresh.
 */
const WORKSPACE_DIRECTORY_CHECK_TIMEOUT_MS = 1_000;
export const GLOBAL_PROVIDER_SNAPSHOT_KEY = "paseo:global";

function validRefreshDeadline(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_REFRESH_TIMEOUT_MS
    ? value
    : undefined;
}

function providerRefreshDeadline(configured: number | undefined): number {
  const explicit = validRefreshDeadline(configured);
  if (explicit !== undefined) return explicit;
  return (
    validRefreshDeadline(Number(process.env[PROVIDER_REFRESH_DEADLINE_ENV])) ??
    DEFAULT_REFRESH_TIMEOUT_MS
  );
}

function resolveDiagnosticTimeoutMs(option: number | undefined, refreshTimeoutMs: number): number {
  if (typeof option === "number" && Number.isFinite(option) && option > 0) {
    return option;
  }
  return Math.max(refreshTimeoutMs, DEFAULT_DIAGNOSTIC_TIMEOUT_MS);
}

/** Whether these settings give a provider a command or env of its own. */
function hasOwnLaunchSettings(settings: ProviderRuntimeSettings | undefined): boolean {
  return Boolean(settings?.command) || Object.keys(settings?.env ?? {}).length > 0;
}

function omitProviderOverrides(
  overrides: Record<string, ProviderOverride> | undefined,
  providers: readonly string[],
): Record<string, ProviderOverride> | undefined {
  if (!overrides || providers.length === 0) return overrides;
  const nextOverrides = { ...overrides };
  for (const provider of providers) delete nextOverrides[provider];
  return Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined;
}

/** Published values are shared read-only; provider-owned data is detached at publication. */
export interface ProviderSnapshotRecord {
  readonly entry: ProviderSnapshotEntry;
  readonly contentHash: string;
}

export interface ProviderSnapshot {
  readonly cwd: string;
  readonly records: readonly ProviderSnapshotRecord[];
}

export interface ProviderSnapshotTransition {
  invalidatedProviders?: readonly AgentProvider[];
  readonly previous: ProviderSnapshot;
  readonly current: ProviderSnapshot;
}

type ProviderSnapshotChangeListener = (transition: ProviderSnapshotTransition) => void;

export interface ProviderSnapshotManagerOptions {
  logger: Logger;
  runtimeSettings?: AgentProviderRuntimeSettingsMap;
  providerOverrides?: Record<string, ProviderOverride>;
  workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  managedProcesses?: ManagedProcessRegistry;
  isDev?: boolean;
  extraClients?: Partial<Record<AgentProvider, AgentClient>>;
  refreshTimeoutMs?: number;
  diagnosticTimeoutMs?: number;
  statWorkspaceDirectory?: (cwd: string) => Promise<unknown>;
  openCodeBridge?: OpenCodeBridge;
  /** Where provider instances keep their directories and secrets; without it they cannot be configured. */
  instanceStorage?: ProviderInstanceStorage;
  /** Instance hooks of built-in providers, by provider id. */
  builtinInstanceHooks?: Record<string, ProviderInstanceHooks>;
  /** Optional path to persist non-background provider catalogs across daemon restarts. */
  catalogCachePath?: string;
  /** Refreshes enabled providers in the background; omitted, catalogues refresh only on request. */
  backgroundRefresh?: ProviderBackgroundRefreshOptions;
  readProviderIcon?: (iconPath: string) => Promise<string>;
}

export interface ProviderBackgroundRefreshOptions {
  intervalMs: number;
  timers?: ProviderRefreshTimers;
}

/**
 * Why a catalogue is probed although it may hold a result. A background refresh joins discovery
 * in flight and publishes only a changed catalogue; a failure keeps a ready one.
 */
type RefreshReason = "manual" | "background";

interface ProviderSnapshotRefreshOptions {
  cwd: string;
  providers?: AgentProvider[];
}

interface ProviderSnapshotWarmUpOptions {
  cwd?: string | null;
  providers?: AgentProvider[];
}

interface ProviderSnapshotReadOptions {
  cwd?: string | null;
  providers?: AgentProvider[];
  wait?: boolean;
  /**
   * `registration` leaves out the configured order and duplicate placement. For a caller that
   * takes the first provider that fits, so arranging the list never moves its choice.
   */
  order?: "registration";
}

interface ApplyMutableProviderConfigOptions {
  removeProviders?: readonly string[];
  replace?: boolean;
}

export interface PreparedMutableProviderConfig {
  agentManagerState: AgentManagerProviderState;
  commit(): void;
}

interface ProviderSnapshotProviderOptions {
  cwd?: string | null;
  provider: AgentProvider;
  wait?: boolean;
}

export interface ResolveProviderCreateConfigOptions {
  cwd?: string | null;
  provider: AgentProvider;
  requestedMode: string | undefined;
  providerOptions: ProviderOptions | undefined;
  parent: ManagedAgent | null;
  unattended: boolean;
}

export interface ResolvedProviderCreateConfig {
  modeId: string | undefined;
  providerOptions: ProviderOptions | undefined;
}

interface ResolveDefaultModelOptions {
  provider: AgentProvider;
  requestedModel?: string | null;
  cwd?: string;
}

export interface ProviderDiagnosticResult {
  provider: AgentProvider;
  diagnostic: string;
}

export interface AgentManagerProviderState {
  providerDefinitions: Partial<
    Record<
      AgentProvider,
      Pick<ProviderDefinition, "enabled" | "derivedFromProviderId" | "nativeSessionStoreKey">
    >
  >;
  clients: Partial<Record<AgentProvider, AgentClient>>;
  retiredProviders?: readonly AgentProvider[];
}

/** A manual refresh forces the provider and publishes failures; a background one never weakens it. */
function strongerRefresh(
  first: RefreshReason | undefined,
  second: RefreshReason | undefined,
): RefreshReason | undefined {
  return first === "manual" || second === "manual" ? "manual" : (first ?? second);
}

interface ProviderLoadOptions {
  snapshotCwd: string;
  providers: AgentProvider[];
  catalogScope: ProviderCatalogScope;
  refresh?: RefreshReason;
  retryError?: boolean;
}
interface CatalogBinding {
  key?: string;
  failure?: ProviderSnapshotRecord;
  /** Refresh intent survives reads that supersede an unfinished key lookup. */
  refresh?: RefreshReason;
  retryError?: boolean;
  promise: Promise<void>;
}

interface ProviderCatalog {
  result?: ProviderSnapshotRecord;
  /** Read before the last probe that settled, whether or not its result was kept. */
  binaryFingerprint?: string;
  stale?: RefreshReason;
  load?: Promise<void>;
}

/** What a probe learned about its result, beyond the snapshot entry. */
interface ProbeResult {
  incomplete: boolean;
  binaryFingerprint?: string;
  onPublished?: () => void;
}

/** `unchanged` is a result accepted without altering the published rows. */
type PublishOutcome = "published" | "unchanged" | "discarded";

interface RegistryGeneration {
  definitions: Record<AgentProvider, ProviderDefinition>;
  /** Every listing follows this; `definitions` keeps registration order. */
  order: readonly AgentProvider[];
  providerStates: ReadonlyMap<
    AgentProvider,
    { initial: ProviderSnapshotRecord; discoveryLimit: LimitFunction }
  >;
  /**
   * User-picked models per provider. Published over every record, so editing them never
   * invalidates a client or rediscovers a catalogue.
   */
  shownModels: ReadonlyMap<AgentProvider, readonly string[]>;
}

interface Target {
  bindings: Map<AgentProvider, CatalogBinding>;
  snapshot: ProviderSnapshot;
  /** Reads waiting on this target's probes; refreshes never forget a target while one waits. */
  readers: number;
  /** Set while `snapshot` is ahead of what subscribers were last told. */
  pending?: PendingChange;
}

interface PendingChange {
  notified: ProviderSnapshot;
  timer?: NodeJS.Timeout;
}

type ProviderCatalogScope = { scope: "global" } | { scope: "workspace"; cwd: string };

interface ProviderSnapshotTarget {
  snapshotCwd: string;
  catalogScope: ProviderCatalogScope;
}

export class ProviderSnapshotManager {
  private readonly configuredIcons = new Map<AgentProvider, { path: string; svg?: string }>();
  private readonly catalogs = new Map<string, Map<AgentProvider, ProviderCatalog>>();
  private readonly targets = new Map<string, Target>();
  private readonly statWorkspaceDirectory: (cwd: string) => Promise<unknown>;
  /** One directory check per cwd at a time, so a stalled mount can't pile up blocked stats. */
  private readonly directoryChecks = new Map<string, Promise<boolean>>();
  private readonly usageActivityCache = new Map<AgentProvider, { at: number; active: boolean }>();
  /** Bumped when a provider's account changes, so a probe that started earlier cannot cache its result. */
  private readonly usageActivityEpoch = new Map<AgentProvider, number>();
  private readonly events = new EventEmitter();
  private destroyed = false;
  /** Aborts provider work in flight when the manager stops. */
  private readonly stopped = new AbortController();
  private readonly runningProbes = new Set<Promise<void>>();
  private refreshTimeoutMs: number;
  private diagnosticTimeoutMs: number;
  private readonly logger: Logger;
  private readonly workspaceGitService?: Pick<WorkspaceGitService, "resolveRepoRoot">;
  private readonly managedProcesses?: ManagedProcessRegistry;
  private readonly openCodeBridge?: OpenCodeBridge;
  private readonly instanceStorage?: ProviderInstanceStorage;
  private readonly builtinInstanceHooks?: Record<string, ProviderInstanceHooks>;
  // Keyed by port, so a reconfigured instance never shows what was read from its predecessor.
  private readonly instanceSettings = new LatestReading<
    ProviderInstancePort,
    ProviderInstanceSettingsSnapshot
  >();
  private readonly signInCommands = new LatestReading<ProviderInstancePort, string>();
  private readonly firstStatusHold = new FirstStatusHold({
    reads: (providers) => this.signInCommandReads(providers),
    release: (providers) => this.notifySubscribers(this.targets.values(), providers),
  });
  private readonly isDev: boolean;
  private readonly extraClients: Partial<Record<AgentProvider, AgentClient>>;
  private runtimeSettings: AgentProviderRuntimeSettingsMap | undefined;
  private providerOverrides: Record<string, ProviderOverride> | undefined;
  private baseProviderOverrides: Record<string, ProviderOverride> | undefined;
  private generation: RegistryGeneration;
  private readonly targetUsageScopes = new Map<string, TargetUsageScopeCacheEntry>();
  private readonly shownModelRecords = new WeakMap<
    ProviderSnapshotRecord,
    ProviderSnapshotRecord
  >();
  private providerClients: Record<AgentProvider, AgentClient>;
  private readonly ownedClients = new Set<AgentClient>();
  private readonly pluginProviders: PluginAgentClientRegistry;
  /** Installation links and versions; separate from availability and discovery. */
  readonly installations: ProviderInstallations;
  private pluginProvidersSettled = false;
  private readonly catalogCache: ProviderCatalogCache | null;
  private readonly refreshSchedule: ProviderRefreshSchedule | null;
  private readonly readProviderIcon: (iconPath: string) => Promise<string>;

  constructor(options: ProviderSnapshotManagerOptions) {
    this.logger = options.logger;
    this.statWorkspaceDirectory = options.statWorkspaceDirectory ?? stat;
    this.catalogCache = options.catalogCachePath
      ? new ProviderCatalogCache(options.catalogCachePath, this.logger)
      : null;
    this.pluginProviders = new PluginAgentClientRegistry(
      options.logger.child({ module: "plugin-providers" }),
    );
    this.workspaceGitService = options.workspaceGitService;
    this.managedProcesses = options.managedProcesses;
    this.openCodeBridge = options.openCodeBridge;
    this.instanceStorage = options.instanceStorage;
    this.builtinInstanceHooks = options.builtinInstanceHooks;
    this.isDev = options.isDev === true;
    this.extraClients = options.extraClients ?? {};
    this.readProviderIcon = options.readProviderIcon ?? readConfiguredProviderIcon;
    this.runtimeSettings = options.runtimeSettings;
    this.providerOverrides = options.providerOverrides;
    this.baseProviderOverrides = options.providerOverrides;
    this.refreshTimeoutMs = providerRefreshDeadline(options.refreshTimeoutMs);
    this.diagnosticTimeoutMs = resolveDiagnosticTimeoutMs(
      options.diagnosticTimeoutMs,
      this.refreshTimeoutMs,
    );
    this.generation = this.createGeneration(
      this.buildRegistry(this.runtimeSettings, this.providerOverrides),
      this.providerOverrides,
    );
    this.providerClients = {
      ...this.extraClients,
    } as Record<AgentProvider, AgentClient>;
    for (const client of Object.values(this.providerClients)) this.ownedClients.add(client);
    this.installations = new ProviderInstallations({
      logger: options.logger.child({ module: "provider-installations" }),
      resolveClient: (provider) => {
        const definition = this.generation.definitions[provider];
        return definition ? this.ensureClient(provider, definition) : null;
      },
      refreshProvider: (provider) => this.refreshSettingsSnapshot({ providers: [provider] }),
    });
    this.refreshSchedule = options.backgroundRefresh
      ? new ProviderRefreshSchedule({
          intervalMs: options.backgroundRefresh.intervalMs,
          timers: options.backgroundRefresh.timers ?? systemProviderRefreshTimers,
          refresh: (provider) => this.refreshAllTargets([provider], "background"),
          logger: options.logger,
        })
      : null;
    this.refreshSchedule?.setProviders(this.getBackgroundRefreshProviderIds());
    this.refreshConfiguredIcons();
  }

  getSnapshot(cwd?: string): ProviderSnapshot {
    const target = resolveProviderSnapshotTarget(cwd);
    return this.getSnapshotForTarget(target);
  }

  async refreshSnapshotForCwd(options: ProviderSnapshotRefreshOptions): Promise<void> {
    invalidateExecutableCache();
    const snapshotCwd = resolveSnapshotCwd(options.cwd);
    const target = createWorkspaceSnapshotTarget(snapshotCwd);
    const providers = this.resolveRefreshProviders(options.providers);
    const providersToRefresh = providers ?? this.getProviderIds();
    await this.refreshProviders(target, providersToRefresh, "manual");
  }

  /** Invalidate credential-dependent discovery without renewing idle logins or replacing sessions. */
  invalidateProviders(providers: readonly AgentProvider[]): void {
    for (const provider of providers) {
      this.catalogCache?.deleteProvider(provider);
      // A cached usage scope holds the environment the old credentials produced.
      this.targetUsageScopes.delete(provider);
      this.usageActivityCache.delete(provider);
      this.usageActivityEpoch.set(provider, (this.usageActivityEpoch.get(provider) ?? 0) + 1);
      // The client stays, and its installation answers came from the old credentials.
      const client = this.providerClients[provider];
      if (client) this.installations.forget(client);
    }
    this.clearProviderSnapshots(providers);
  }

  /**
   * Invalidate every provider (built-in, plugin, or derived) linked to an authentication source.
   * Returns the providers whose credentials changed, as `invalidateCredentials` does.
   */
  invalidateAuthenticationSource(sourceId: string): readonly AgentProvider[] {
    const linked = Object.entries(this.generation.definitions).flatMap(([provider, definition]) =>
      definition.authentication?.sourceId === sourceId ? [provider] : [],
    );
    return linked.length > 0 ? this.invalidateCredentials(linked) : [];
  }

  /**
   * Invalidate providers whose credentials changed. Returns them plus the base providers derived
   * ones run on, which is what usage sources are keyed by.
   */
  private invalidateCredentials(providers: readonly AgentProvider[]): AgentProvider[] {
    this.invalidateProviders(providers);
    const bases = providers.flatMap(
      (provider) => this.generation.definitions[provider]?.derivedFromProviderId ?? [],
    );
    return [...new Set([...providers, ...bases])];
  }

  private hasErrorResult(provider: AgentProvider): boolean {
    return [...this.catalogs.values()].some(
      (catalogs) => catalogs.get(provider)?.result?.entry.status === "error",
    );
  }

  private clearProviderSnapshots(providers: readonly AgentProvider[]): void {
    for (const [key, catalogs] of this.catalogs) {
      for (const provider of providers) catalogs.delete(provider);
      if (catalogs.size === 0) this.catalogs.delete(key);
    }
    for (const target of this.targets.values()) {
      for (const provider of providers) target.bindings.delete(provider);
    }
    this.holdForSignInCommands(providers);
    this.publishTargets(this.targets.keys(), providers);
  }

  /** Start reading what the first status of these providers has to carry, and hold it until then. */
  private holdForSignInCommands(providers: readonly AgentProvider[]): void {
    // Without a target nothing has been published, so there is no command to keep on screen.
    if (this.destroyed || this.targets.size === 0) return;
    for (const provider of providers) {
      const definition = this.generation.definitions[provider];
      if (definition) void this.readSignInCommand(provider, definition);
    }
    this.firstStatusHold.hold(providers);
  }

  private signInCommandReads(providers: Iterable<AgentProvider>): Promise<void>[] {
    return [...providers].flatMap((provider) => {
      const port = this.generation.definitions[provider]?.instancePort;
      return (port && this.signInCommands.reading(port)) || [];
    });
  }

  async refreshSettingsSnapshot(
    options: Omit<ProviderSnapshotRefreshOptions, "cwd"> = {},
  ): Promise<void> {
    invalidateExecutableCache();
    const providers = this.resolveRefreshProviders(options.providers);
    await this.refreshAllTargets(providers ?? this.getProviderIds(), "manual");
  }

  private async refreshAllTargets(
    providers: AgentProvider[],
    reason: RefreshReason,
  ): Promise<void> {
    const target = createGlobalSnapshotTarget();
    const homeCwd = target.snapshotCwd;
    this.getOrCreateTarget(homeCwd);
    // Refresh the global target first so passive workspace warmUps in flight cannot steal a
    // premature stale marker on a shared provider key and spawn a duplicate probe.
    await this.refreshProviders(target, providers, reason);
    const refreshedGlobalKeys = new Map<AgentProvider, string | undefined>();
    const globalTarget = this.targets.get(homeCwd);
    for (const provider of providers) {
      refreshedGlobalKeys.set(provider, globalTarget?.bindings.get(provider)?.key);
    }
    for (const [catalogKey, catalogs] of this.catalogs) {
      for (const provider of providers) {
        if (refreshedGlobalKeys.get(provider) === catalogKey) continue;
        const catalog = catalogs.get(provider);
        if (!catalog || (reason === "background" && catalog.load)) continue;
        catalogs.set(provider, {
          result: catalog.result,
          stale: strongerRefresh(catalog.stale, reason),
        });
      }
    }
    // Refresh each known workspace target: provider keys hit the freshly populated global
    // catalogue above, while target-scoped providers discover again in their own context.
    const cwds = await this.pruneMissingWorkspaceTargets();
    await Promise.all(
      cwds.map((cwd) => this.warmUp(createWorkspaceSnapshotTarget(cwd), providers)),
    );
  }

  /**
   * Forgets workspace targets whose directory is gone (archived or deleted worktrees) and returns
   * the rest. Probing a missing cwd can only run into the provider's ready timeout, and those
   * probes share each provider's discovery limiter with the agents being created. A client that
   * asks about the cwd again registers it again. A missing target that a read is still waiting on
   * is left alone, neither forgotten nor probed again, so the read gets its own probe's result.
   */
  private async pruneMissingWorkspaceTargets(): Promise<string[]> {
    const cwds = [...this.targets.keys()].filter((cwd) => !isGlobalProviderSnapshotKey(cwd));
    const isMissing = await Promise.all(cwds.map((cwd) => this.directoryIsMissing(cwd)));
    const live: string[] = [];
    cwds.forEach((cwd, index) => {
      const target = this.targets.get(cwd);
      if (!target) return;
      if (!isMissing[index]) {
        live.push(cwd);
        return;
      }
      if (target.readers > 0) return;
      this.notifySubscribers([target]);
      this.targets.delete(cwd);
      this.catalogs.delete(targetCatalogKey(cwd));
    });
    return live;
  }

  private directoryIsMissing(cwd: string): Promise<boolean> {
    let check = this.directoryChecks.get(cwd);
    if (!check) {
      check = this.statWorkspaceDirectory(cwd).then(
        () => false,
        (error: NodeJS.ErrnoException) =>
          // Anything else (permissions, I/O) leaves the decision to the provider's own probe.
          error.code === "ENOENT" || error.code === "ENOTDIR",
      );
      this.directoryChecks.set(cwd, check);
      void check.finally(() => this.directoryChecks.delete(cwd));
    }
    // A check that doesn't answer in time counts as present, like other uncertain errors.
    return withTimeout(
      check,
      WORKSPACE_DIRECTORY_CHECK_TIMEOUT_MS,
      `Timed out checking workspace directory ${cwd}`,
    ).catch(() => false);
  }

  async warmUpSnapshotForCwd(options: ProviderSnapshotWarmUpOptions): Promise<void> {
    const target = resolveProviderSnapshotTarget(options.cwd);
    const snapshotCwd = target.snapshotCwd;
    const providers = this.resolveRefreshProviders(options.providers);
    if (options.providers && providers?.length === 0) {
      return;
    }

    const providersToWarm = this.resolveProvidersToWarm(snapshotCwd, providers);
    if (providersToWarm.length === 0) {
      return;
    }
    await this.warmUp(target, providersToWarm);
  }

  async refresh(options: ProviderSnapshotRefreshOptions): Promise<void> {
    await this.refreshSnapshotForCwd(options);
  }

  listRegisteredProviderIds(): AgentProvider[] {
    return this.getProviderIds();
  }

  hasProvider(provider: AgentProvider): boolean {
    return Object.prototype.hasOwnProperty.call(this.generation.definitions, provider);
  }

  supportsConfigRequiredProvider(provider: AgentProvider): boolean {
    return this.pluginProviders.definitions()[provider]?.requiresConfiguration === true;
  }

  getProviderLabel(provider: AgentProvider): string {
    return this.generation.definitions[provider]?.label ?? provider;
  }

  getAgentManagerProviderState(): AgentManagerProviderState {
    return this.createAgentManagerState(this.generation, this.providerClients);
  }

  /** The enabled providers of one configuration, for host usage discovery. */
  async listUsageProviders(): Promise<UsageProviders> {
    const { order, definitions } = this.generation;
    const described = await Promise.all(
      order.map((provider) => this.describeUsageProvider(provider, definitions[provider])),
    );
    return {
      environments: described.flatMap((entry) => entry.environment ?? []),
      hostProviders: described.flatMap((entry) => entry.hostProvider ?? []),
    };
  }

  // Built-in providers carry instance hooks even when nothing configures them, so one provider can
  // be configured and still launch with nothing of its own.
  private async describeUsageProvider(
    provider: AgentProvider,
    definition: ProviderDefinition | undefined,
  ): Promise<{
    environment?: ProviderUsageEnvironment | null;
    hostProvider?: HostUsageProvider | null;
  }> {
    if (!definition?.enabled) return {};
    const usage = await this.resolveUsageConfiguration(provider, definition).catch(
      (error: unknown) => {
        // An instance that cannot resolve must not be discovered under the ambient environment.
        this.logger.warn({ provider, err: error }, "Skipping provider for usage discovery");
        return null;
      },
    );
    if (!usage) return {};
    return {
      hostProvider: this.describeHostProvider(provider, definition, usage.runtimeSettings),
      environment: this.configuresLaunch(definition)
        ? await this.describeUsageEnvironment(provider, definition, usage)
        : null,
    };
  }

  /** A provider that launches with nothing of its own runs on the host's logins. */
  private describeHostProvider(
    provider: AgentProvider,
    definition: ProviderDefinition,
    settings: ProviderRuntimeSettings | undefined,
  ): HostUsageProvider | null {
    if (definition.instancePort?.hasConfiguredDirectory) return null;
    if (hasOwnLaunchSettings(settings)) return null;
    return {
      id: provider,
      label: definition.label,
      provider: definition.derivedFromProviderId ?? provider,
    };
  }

  /** Whether the user gave this provider its own env, command or instance settings. */
  private configuresLaunch(definition: ProviderDefinition): boolean {
    const { runtimeSettings, instance } = definition.configuration ?? {};
    return hasOwnLaunchSettings(runtimeSettings) || Boolean(instance);
  }

  /**
   * The settings and launch of one provider configuration, for usage lookups. The client is taken
   * with the definition, before any hook is awaited: a config change while a hook runs installs a
   * new generation, and the new client must not answer for the old settings.
   */
  private async resolveUsageConfiguration(provider: AgentProvider, definition: ProviderDefinition) {
    const client = this.ensureClient(provider, definition);
    const runtimeSettings = await definition.launchRuntimeSettings();
    return { client, runtimeSettings, resolveLaunch: () => client.resolveUsageLaunch?.() };
  }

  private async describeUsageEnvironment(
    provider: AgentProvider,
    definition: ProviderDefinition,
    usage: Awaited<ReturnType<ProviderSnapshotManager["resolveUsageConfiguration"]>>,
  ): Promise<ProviderUsageEnvironment | null> {
    const baseProvider = definition.derivedFromProviderId ?? provider;
    const { client, runtimeSettings } = usage;
    let resolvedLaunch: Awaited<ReturnType<typeof usage.resolveLaunch>>;
    try {
      resolvedLaunch = await usage.resolveLaunch();
    } catch (error) {
      this.logger.warn(
        { provider, err: error },
        "Failed to resolve provider launch for usage discovery",
      );
      // An instance whose configuration was replaced while it resolved has no launch to fall back to.
      if (definition.configuration?.instance) return null;
    }
    const env = resolvedLaunch?.env ?? createProviderEnv({ baseEnv: process.env, runtimeSettings });
    let launch: ProviderUsageEnvironment["launch"];
    if (resolvedLaunch) {
      launch = { command: resolvedLaunch.command, args: resolvedLaunch.args };
    } else if (!client.resolveUsageLaunch) {
      launch = buildProviderUsageLaunch(baseProvider, runtimeSettings, env);
    }
    const managedDirPath = definition.instancePort?.selectedManagedDirPath;
    return {
      id: provider,
      ...(managedDirPath ? { managedDirPath } : {}),
      provider: baseProvider,
      label: definition.label,
      env,
      configuredEnvKeys: Object.keys(runtimeSettings?.env ?? {}),
      ...(launch ? { launch } : {}),
    };
  }

  private createAgentManagerState(
    { definitions, order }: Pick<RegistryGeneration, "definitions" | "order">,
    providerClients: Record<AgentProvider, AgentClient>,
  ): AgentManagerProviderState {
    const providerDefinitions: AgentManagerProviderState["providerDefinitions"] = {};
    const clients: AgentManagerProviderState["clients"] = {};
    for (const provider of order) {
      const definition = definitions[provider]!;
      providerDefinitions[provider] = {
        enabled: definition.enabled,
        derivedFromProviderId: definition.derivedFromProviderId,
        nativeSessionStoreKey: definition.nativeSessionStoreKey,
      };
      if (definition.enabled) {
        clients[provider] = this.ensureClient(provider, definition, providerClients);
      }
    }
    for (const [provider, client] of Object.entries(this.extraClients)) {
      if (client) {
        clients[provider] = client;
      }
    }
    return { providerDefinitions, clients };
  }

  /** Called after built-in and configured plugin startup has completed, including disabled plugins. */
  settlePluginProviders(): void {
    if (this.pluginProvidersSettled) return;
    this.pluginProvidersSettled = true;
    this.warnUnknownProviderOverrides();
  }

  private warnUnknownProviderOverrides(): void {
    if (!this.pluginProvidersSettled) return;
    for (const [provider, override] of Object.entries(this.providerOverrides ?? {})) {
      if (!override.extends && !this.generation.definitions[provider]) {
        this.logger.warn({ provider }, "Provider override matches no registered provider");
      }
    }
  }

  replacePluginProviders(
    registrations: readonly HostedProviderRegistration[],
  ): AgentManagerProviderState {
    for (const registration of registrations) {
      if (BUILTIN_PROVIDER_IDS.includes(registration.id) || this.extraClients[registration.id]) {
        throw new Error(`Plugin provider '${registration.id}' conflicts with a built-in provider`);
      }
    }
    const previousPlugins = this.pluginProviders.definitions();
    const clients = { ...this.providerClients };
    // Materialize fallible installed clients before retiring any plugin runtime.
    this.createAgentManagerState(this.generation, clients);
    this.pluginProviders.replace(registrations);
    const plugins = this.pluginProviders.definitions();
    const pluginRegistrationChanged = (providerId: string | null | undefined): boolean =>
      Boolean(
        providerId &&
        previousPlugins[providerId] !== plugins[providerId] &&
        !this.providerOverrides?.[providerId]?.extends,
      );
    // The first registration after startup has no previous one, and its saved catalog is valid.
    const pluginRegistrationReplaced = (providerId: string | null | undefined): boolean =>
      Boolean(providerId && previousPlugins[providerId]) && pluginRegistrationChanged(providerId);
    const anyRegistrationChanged = (...ids: Array<string | null | undefined>) =>
      ids.some(pluginRegistrationChanged);
    const anyRegistrationReplaced = (...ids: Array<string | null | undefined>) =>
      ids.some(pluginRegistrationReplaced);
    const retiredProviders = Array.from(
      new Set([...Object.keys(previousPlugins), ...this.generation.order]),
    ).filter((provider) => {
      const baseId = this.generation.definitions[provider]?.derivedFromProviderId;
      return anyRegistrationChanged(provider, baseId);
    });
    const definitions = this.buildRegistry(this.runtimeSettings, this.providerOverrides);
    const changed = new Set<AgentProvider>();
    for (const provider of new Set([...this.generation.order, ...Object.keys(definitions)])) {
      const before = this.generation.definitions[provider];
      const after = definitions[provider];
      const registrationChanged = anyRegistrationChanged(
        provider,
        before?.derivedFromProviderId,
        after?.derivedFromProviderId,
      );
      if (
        registrationChanged ||
        !before ||
        !after ||
        !isDeepStrictEqual(before.configuration, after.configuration)
      ) {
        changed.add(provider);
        delete clients[provider];
        // A replaced plugin can serve different models under an unchanged cache key.
        if (
          anyRegistrationReplaced(
            provider,
            before?.derivedFromProviderId,
            after?.derivedFromProviderId,
          )
        ) {
          this.catalogCache?.deleteProvider(provider);
        }
      } else if (isDeepStrictEqual(before.presentation, after.presentation)) {
        definitions[provider] = before;
      } else {
        definitions[provider] = applyPresentationEdit(before, after);
      }
    }
    for (const client of Object.values(clients)) this.ownedClients.add(client);
    const generation = this.createGeneration(definitions, this.providerOverrides);
    const state = this.createAgentManagerState(generation, clients);
    this.installGeneration(generation, clients, changed);
    return { ...state, retiredProviders };
  }

  private ensureClient(
    provider: AgentProvider,
    definition: ProviderDefinition,
    clients = this.providerClients,
  ): AgentClient {
    const existing = clients[provider];
    if (existing) {
      return existing;
    }
    const client = definition.createClient(this.logger);
    clients[provider] = client;
    this.ownedClients.add(client);
    return client;
  }

  async resolveUsageLaunch(provider: string) {
    const definition = this.generation.definitions[provider];
    if (!definition?.enabled) return undefined;
    return this.ensureClient(provider, definition).resolveUsageLaunch?.();
  }

  /** The usage scope of one provider configuration: its env and launch come from the same definition. */
  private async buildTargetUsageScope(provider: AgentProvider, definition: ProviderDefinition) {
    const usage = await this.resolveUsageConfiguration(provider, definition);
    const env = createProviderEnv({ baseEnv: process.env, runtimeSettings: usage.runtimeSettings });
    const launch = await usage.resolveLaunch();
    return {
      kind: "session" as const,
      provider: definition.derivedFromProviderId ?? provider,
      env,
      ...(launch ? { launch } : {}),
    };
  }

  async resolveTargetUsageScope(target: { provider: string; model?: string }) {
    const definition = this.generation.definitions[target.provider];
    let cached = this.targetUsageScopes.get(target.provider);
    if (!cached || Date.now() - cached.at >= 60_000) {
      if (!definition?.enabled) return null;
      const scope = this.buildTargetUsageScope(target.provider, definition);
      cached = { at: Date.now(), scope };
      this.targetUsageScopes.set(target.provider, cached);
      void scope.catch(() => {
        if (this.targetUsageScopes.get(target.provider)?.scope === scope)
          this.targetUsageScopes.delete(target.provider);
      });
    }
    try {
      return { ...(await cached.scope), model: target.model };
    } catch (error) {
      if (definition?.configuration?.instance === undefined) throw error;
      this.logger.warn(
        { provider: target.provider, err: error },
        "Skipping provider instance scope",
      );
      return null;
    }
  }

  /**
   * Whether `provider` (or a custom provider derived from it) is enabled and installed on this
   * host. Used as a hint for whether discovered usage accounts start shown.
   */
  async isProviderActiveForUsage(
    provider: string,
    options: { forceRefresh?: boolean; timeoutMs?: number; ttlMs?: number } = {},
  ): Promise<boolean> {
    const matching = this.generation.order
      .map((id) => ({ id, definition: this.generation.definitions[id] }))
      .filter(
        (candidate): candidate is { id: AgentProvider; definition: ProviderDefinition } =>
          candidate.definition !== undefined &&
          candidate.definition.enabled &&
          (candidate.id === provider || candidate.definition.derivedFromProviderId === provider),
      );
    if (matching.length === 0) return false;

    const forceRefresh = options.forceRefresh === true;
    const ttlMs = options.ttlMs ?? USAGE_PROVIDER_ACTIVITY_TTL_MS;
    const timeoutMs = options.timeoutMs ?? USAGE_PROVIDER_ACTIVITY_TIMEOUT_MS;
    const now = Date.now();

    const unresolved: Array<{ id: AgentProvider; definition: ProviderDefinition }> = [];
    if (forceRefresh) {
      unresolved.push(...matching);
    } else {
      for (const candidate of matching) {
        const cached = this.usageActivityCache.get(candidate.id);
        if (cached && now - cached.at < ttlMs) {
          if (cached.active) return true;
          continue;
        }
        unresolved.push(candidate);
      }
      if (unresolved.length === 0) return false;
    }

    const results = await Promise.all(
      unresolved.map(({ id, definition }) => this.probeUsageActivity(id, definition, timeoutMs)),
    );
    return results.some(Boolean);
  }

  private async probeUsageActivity(
    provider: AgentProvider,
    definition: ProviderDefinition,
    timeoutMs: number,
  ): Promise<boolean> {
    const generation = this.generation;
    const epoch = this.usageActivityEpoch.get(provider) ?? 0;
    const controller = new AbortController();
    const timedOut = Symbol("usage-provider-activity-timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof timedOut>((finish) => {
      timer = setTimeout(() => {
        controller.abort();
        finish(timedOut);
      }, timeoutMs);
    });
    const probe = this.ensureClient(provider, definition)
      .isAvailable(controller.signal, { scope: "global", force: true })
      .then(
        (active) => ({ ok: true as const, active }),
        () => ({ ok: false as const, active: false }),
      );
    try {
      const outcome = await Promise.race([probe, deadline]);
      if (outcome === timedOut) {
        // Fail open without caching when a slow probe misses the deadline; a subsequent read
        // picks up the real status once the provider snapshot finishes loading.
        return true;
      }
      if (
        outcome.ok &&
        this.generation === generation &&
        (this.usageActivityEpoch.get(provider) ?? 0) === epoch
      ) {
        this.usageActivityCache.set(provider, { at: Date.now(), active: outcome.active });
      }
      return outcome.active;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async listProviders(input: ProviderSnapshotReadOptions = {}): Promise<ProviderSnapshotEntry[]> {
    return this.readProviders(input);
  }

  async getProvider(input: ProviderSnapshotProviderOptions): Promise<ProviderSnapshotEntry> {
    const [entry] = await this.readProviders(
      { ...input, providers: [input.provider] },
      { retryError: true },
    );
    if (!entry) {
      throw new Error(`Provider ${input.provider} is not configured`);
    }
    return entry;
  }

  private async readProviders(
    input: ProviderSnapshotReadOptions,
    { retryError = false }: { retryError?: boolean } = {},
  ): Promise<ProviderSnapshotEntry[]> {
    const target = resolveProviderSnapshotTarget(input.cwd);
    const providerFilter = input.providers ? new Set(input.providers) : null;
    let snapshot: ProviderSnapshot;
    if (input.wait) {
      const waited = this.getOrCreateTarget(target.snapshotCwd);
      waited.readers++;
      try {
        const providers = this.resolveRefreshProviders(input.providers);
        await this.warmUp(target, providers, {
          retryError: retryError && target.catalogScope.scope === "workspace",
        });
      } finally {
        waited.readers--;
      }
      snapshot = this.getOrCreateTarget(target.snapshotCwd).snapshot;
    } else {
      snapshot = this.getSnapshotForTarget(target, input.providers);
    }
    let entries = snapshot.records.map(({ entry }) => entry);
    if (input.order === "registration") {
      const registered = Object.keys(this.generation.definitions);
      entries = entries.toSorted(
        (left, right) => registered.indexOf(left.provider) - registered.indexOf(right.provider),
      );
    }
    return providerFilter ? entries.filter((entry) => providerFilter.has(entry.provider)) : entries;
  }

  async validateAgentConfiguration(
    input: AgentConfigurationValidationInput,
  ): Promise<HubExecutionAgentValidationIssue[]> {
    if (!this.hasProvider(input.provider)) {
      return [
        {
          path: ["provider"],
          message: `Provider '${input.provider}' is not configured`,
        },
      ];
    }

    const provider = await this.getProvider({
      provider: input.provider,
      cwd: input.cwd,
      wait: true,
    });
    if (!provider.enabled) {
      return [{ path: ["provider"], message: `Provider '${input.provider}' is disabled` }];
    }
    if (provider.status !== "ready") {
      return [
        {
          path: ["provider"],
          message:
            provider.status === "error" && provider.error
              ? provider.error
              : `Provider '${input.provider}' is not available`,
        },
      ];
    }

    return validateAgentConfigurationAgainstProvider({
      input: convertLegacyClaudeUltracode(
        input,
        resolveAdapter({
          provider: input.provider,
          extendsOf: (id) => this.generation.definitions[id]?.derivedFromProviderId,
        }),
      ),
      provider,
    });
  }

  async listModels(input: ProviderSnapshotProviderOptions): Promise<AgentModelDefinition[]> {
    const entry = await this.getReadyProvider(input);
    return filterSelectableAgentModels(entry.models);
  }

  async listModes(input: ProviderSnapshotProviderOptions): Promise<AgentMode[]> {
    const entry = await this.getReadyProvider(input);
    return entry.modes ?? [];
  }

  private getReadyModes(snapshotCwd: string, provider: AgentProvider): AgentMode[] | undefined {
    const entry = this.targets
      .get(snapshotCwd)
      ?.snapshot.records.find(({ entry: record }) => record.provider === provider)?.entry;
    if (entry?.status === "ready" && entry.modes !== undefined) {
      return entry.modes.map((mode) => Object.assign({}, mode));
    }
    return undefined;
  }

  /**
   * Reads ready in-memory snapshot modes without registering targets or starting probes.
   * Checks the workspace target first, then the global target, then static definition modes.
   */
  peek(cwd: string | null | undefined, provider: AgentProvider): { modes: AgentMode[] } {
    const target = resolveProviderSnapshotTarget(cwd);
    if (target.snapshotCwd !== GLOBAL_PROVIDER_SNAPSHOT_KEY) {
      const workspaceModes = this.getReadyModes(target.snapshotCwd, provider);
      if (workspaceModes) return { modes: workspaceModes };
    }
    const globalModes = this.getReadyModes(GLOBAL_PROVIDER_SNAPSHOT_KEY, provider);
    if (globalModes) return { modes: globalModes };
    const definitionModes = this.generation.definitions[provider]?.modes;
    return {
      modes: definitionModes ? definitionModes.map((mode) => Object.assign({}, mode)) : [],
    };
  }

  classifyMode(input: {
    provider: AgentProvider;
    cwd: string;
    modeId: string | null;
    providerOptions?: ProviderOptions;
    controls?: AgentOptionControl[];
    availableModes?: readonly AgentMode[];
    useDefaultModeFallback?: boolean;
  }): AgentModePrivilege {
    const definition = this.generation.definitions[input.provider];
    const snapshotTarget = resolveProviderSnapshotTarget(input.cwd);
    const snapshotModes = this.targets
      .get(snapshotTarget.snapshotCwd)
      ?.snapshot.records.find(({ entry }) => entry.provider === input.provider)?.entry.modes;
    const availableModes = mergeAgentModeMetadata(
      input.availableModes,
      mergeAgentModeMetadata(snapshotModes, definition?.modes),
    );
    const config: AgentSessionConfig = {
      provider: input.provider,
      cwd: input.cwd,
      ...(input.modeId ? { modeId: input.modeId } : {}),
      ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    };
    const isUnattended = definition
      ? definition.isCreateConfigUnattended({
          modeId: input.modeId,
          config,
          controls: input.controls,
          availableModes,
        })
      : isDefaultAgentCreateConfigUnattended({
          modeId: input.modeId,
          config,
          controls: input.controls,
          availableModes,
        });
    return classifyModePrivilege({
      provider: input.provider,
      modeId: input.modeId,
      isUnattended,
      availableModes,
      defaultModeId: input.useDefaultModeFallback ? definition?.defaultModeId : undefined,
    });
  }

  async resolveDefaultModel(input: ResolveDefaultModelOptions): Promise<string | undefined> {
    try {
      const trimmed = input.requestedModel?.trim();
      if (trimmed) {
        return trimmed;
      }
      const models = await this.listModels({
        provider: input.provider,
        cwd: input.cwd ? expandTilde(input.cwd) : undefined,
        wait: true,
      });
      const preferred = models.find((model) => model.isDefault) ?? models[0];
      return preferred?.id;
    } catch (error) {
      this.logger.warn({ err: error, provider: input.provider }, "Failed to resolve default model");
      return undefined;
    }
  }

  async resolveCreateConfig(
    input: ResolveProviderCreateConfigOptions,
  ): Promise<ResolvedProviderCreateConfig> {
    const entry = await this.getReadyProvider({
      cwd: input.cwd,
      provider: input.provider,
      wait: true,
    });
    const definition = this.requireProvider(input.provider);
    const parent = input.parent ? this.resolveParent(input.parent) : null;
    return definition.resolveCreateConfig({
      provider: input.provider,
      requestedMode: input.requestedMode,
      providerOptions: input.providerOptions,
      parent,
      unattended: input.unattended || parent?.isUnattended === true,
      availableModes: entry.modes ?? [],
    });
  }

  async getProviderDiagnostic(provider: AgentProvider): Promise<ProviderDiagnosticResult> {
    const definition = this.generation.definitions[provider];
    if (!definition) {
      return {
        provider,
        diagnostic: formatProviderDiagnostic(provider, [
          { label: "Error", value: `Provider ${provider} is not configured` },
        ]),
      };
    }

    const baseDiagnosticPromise = this.getBaseProviderDiagnostic(provider, definition);
    const snapshotEntryPromise = this.refreshDiagnosticSnapshotEntry(provider);
    const [baseDiagnostic, entry] = await Promise.all([
      baseDiagnosticPromise,
      snapshotEntryPromise,
    ]);

    const modelCount = entry.status === "ready" ? String(entry.models?.length ?? 0) : "—";
    const status = formatProviderStatus(entry);
    const diagnostic = `${baseDiagnostic}\n  Models: ${modelCount}\n  Status: ${status}`;
    return { provider, diagnostic };
  }

  applyMutableProviderConfig(
    mutableProviders: MutableDaemonConfig["providers"] | undefined,
    options: ApplyMutableProviderConfigOptions = {},
  ): AgentManagerProviderState {
    const prepared = this.prepareMutableProviderConfig(mutableProviders, options);
    prepared.commit();
    return prepared.agentManagerState;
  }

  prepareMutableProviderConfig(
    mutableProviders: MutableDaemonConfig["providers"] | undefined,
    options: ApplyMutableProviderConfigOptions = {},
  ): PreparedMutableProviderConfig {
    const baseProviderOverrides = options.replace
      ? undefined
      : omitProviderOverrides(this.baseProviderOverrides, options.removeProviders ?? []);
    const runtimeSettings = options.replace ? undefined : this.runtimeSettings;
    const providerOverrides = applyMutableProviderConfigToOverrides(
      baseProviderOverrides,
      mutableProviders,
    );
    const definitions = this.buildRegistry(runtimeSettings, providerOverrides);
    const changed = new Set<AgentProvider>();
    const clients = { ...this.providerClients };
    const retired = new Set(options.removeProviders ?? []);
    for (const provider of new Set([...this.generation.order, ...Object.keys(definitions)])) {
      const before = this.generation.definitions[provider];
      const after = definitions[provider];
      if (!before || !after || !isDeepStrictEqual(before.configuration, after.configuration)) {
        changed.add(provider);
        delete clients[provider];
        // The saved base provider changing makes the ID a new instance of another provider.
        if (
          this.providerOverrides?.[provider]?.extends !== providerOverrides?.[provider]?.extends
        ) {
          retired.add(provider);
        }
      } else if (isDeepStrictEqual(before.presentation, after.presentation)) {
        definitions[provider] = before;
      } else {
        definitions[provider] = applyPresentationEdit(before, after);
        // An error can name the provider, so it has to be checked again under the new name.
        if (before.label !== after.label && this.hasErrorResult(provider)) {
          changed.add(provider);
        }
      }
    }
    Object.assign(clients, this.extraClients);
    const generation = this.createGeneration(definitions, providerOverrides);
    const agentManagerState = this.createAgentManagerState(generation, clients);
    // A port the new generation keeps serving is not retired, even if its ID was named.
    const deleted = [...retired].flatMap((provider) => {
      const port = this.generation.definitions[provider]?.instancePort;
      if (!port) return this.savedInstanceCleanup(provider);
      return definitions[provider]?.instancePort !== port ? [() => port.cleanup()] : [];
    });
    return {
      agentManagerState,
      commit: () => {
        this.baseProviderOverrides = baseProviderOverrides;
        this.runtimeSettings = runtimeSettings;
        this.providerOverrides = providerOverrides;
        // Retire first: installing the generation can already use a replacement under the same ID.
        for (const cleanup of deleted) this.cleanUpDeletedInstance(cleanup);
        this.installGeneration(generation, clients, changed);
      },
    };
  }

  /** A provider with no port right now, such as an offline plugin's own ID, may still have saved state. */
  private savedInstanceCleanup(provider: AgentProvider): Array<() => Promise<void>> {
    const storage = this.instanceStorage;
    if (!storage) return [];
    const baseProvider = this.providerOverrides?.[provider]?.extends ?? provider;
    return [() => removeSavedInstance({ id: provider, baseProvider, storage })];
  }

  /** A deleted instance takes its directory, secrets and provider-owned state with it. */
  private cleanUpDeletedInstance(cleanup: () => Promise<void>): void {
    cleanup().catch((error: unknown) => {
      this.logger.warn({ err: error }, "Failed to clean up a deleted provider instance");
    });
  }

  /**
   * Store or clear secrets of a provider instance, then re-check the provider with them. Returns
   * which secret fields now have a value, never the values. The snapshot shows the change by then.
   */
  async setInstanceSecrets(
    provider: AgentProvider,
    updates: Readonly<Record<string, string | null>>,
  ): Promise<Record<string, boolean>> {
    const port = this.generation.definitions[provider]?.instancePort;
    if (!port) {
      throw new Error(`Provider "${provider}" has no configurable instance settings`);
    }
    const secretStatus = await port.setSecrets(updates);
    this.instanceSettings.expire(port);
    this.signInCommands.expire(port);
    const definition = this.generation.definitions[provider];
    let described: Promise<unknown> | undefined;
    if (definition) {
      this.events.emit("instance-secrets-changed", this.invalidateCredentials([provider]));
      described = Promise.all([
        this.readInstanceSettings(provider, definition),
        this.readSignInCommand(provider, definition),
      ]);
    }
    // The refresh shares the reads under way rather than asking the provider again.
    this.refreshSettingsSnapshot({ providers: [provider] }).catch((error: unknown) => {
      this.logger.warn({ err: error, provider }, "Failed to refresh provider after secret change");
    });
    await described;
    this.notifySubscribers(this.targets.values());
    return secretStatus;
  }

  /** Hear which providers a secret change made stale. Returns the unsubscribe. */
  onInstanceSecretsChanged(listener: (providers: readonly AgentProvider[]) => void): () => void {
    this.events.on("instance-secrets-changed", listener);
    return () => this.events.off("instance-secrets-changed", listener);
  }

  private installGeneration(
    generation: RegistryGeneration,
    clients: Record<AgentProvider, AgentClient>,
    changed: ReadonlySet<AgentProvider>,
  ): void {
    this.targetUsageScopes.clear();
    // A replaced client releases what it holds once no session runs on it.
    for (const [provider, client] of Object.entries(this.providerClients)) {
      if (clients[provider] !== client) client.retire?.();
    }
    for (const provider of changed) {
      this.generation.providerStates.get(provider)?.discoveryLimit.clearQueue();
      this.usageActivityCache.delete(provider);
      const before = this.generation.definitions[provider];
      const after = generation.definitions[provider];
      // Clear persisted disk cache when a provider is removed. Config changes that affect
      // discovery (command/args/env/providerOptions) already alter the persisted cache key,
      // while static model overlays (`models`/`additionalModels`) are applied live on hydration.
      if (before && !after) {
        this.catalogCache?.deleteProvider(provider);
      }
      this.carryInstanceSettings(before, after);
    }
    this.generation = generation;
    this.providerClients = clients;
    this.refreshConfiguredIcons();
    this.warnUnknownProviderOverrides();
    this.clearProviderSnapshots([...changed]);
    this.refreshSchedule?.setProviders(this.getBackgroundRefreshProviderIds());
    this.refreshSchedule?.recordRefresh([...changed]);
    const providers = [...changed].filter((provider) => generation.definitions[provider]);
    if (providers.length === 0) return;
    for (const cwd of this.targets.keys()) {
      void this.warmUp(
        resolveProviderSnapshotTarget(cwd === GLOBAL_PROVIDER_SNAPSHOT_KEY ? undefined : cwd),
        providers,
      );
    }
  }

  /**
   * A rebuilt port has read nothing yet, and a client drops its form, with whatever is typed in it,
   * when the settings vanish. Publish them from the start.
   */
  private carryInstanceSettings(before?: ProviderDefinition, after?: ProviderDefinition): void {
    if (!before?.instancePort || !after?.instancePort) return;
    // Moved to another provider, the ID is a new instance with none of the old one's secrets.
    if (before.derivedFromProviderId !== after.derivedFromProviderId) return;
    const previous = this.instanceSettings.get(before.instancePort);
    if (!previous) return;
    this.instanceSettings.seed(after.instancePort, after.instancePort.inheritSettings(previous));
  }

  setRefreshTimeoutMs(refreshTimeoutMs: number | undefined): void {
    this.refreshTimeoutMs = providerRefreshDeadline(refreshTimeoutMs);
    this.diagnosticTimeoutMs = resolveDiagnosticTimeoutMs(undefined, this.refreshTimeoutMs);
  }

  on(event: "change", listener: ProviderSnapshotChangeListener): this {
    this.events.on(event, listener);
    return this;
  }

  off(event: "change", listener: ProviderSnapshotChangeListener): this {
    this.events.off(event, listener);
    return this;
  }

  async shutdown(): Promise<void> {
    this.stop();
    // A running probe stops at its next activity boundary and cleans up what it started, so no
    // provider starts work after its client shuts down.
    await withTimeout(
      Promise.allSettled(this.runningProbes),
      PROBE_SHUTDOWN_GRACE_MS,
      "Provider probes did not stop before shutdown",
    ).catch((error) =>
      this.logger.warn({ err: error }, "Shutting down providers with probes running"),
    );
    // Materialize a client per enabled provider so provider-owned resources
    // (background processes, sockets, etc.) get a chance to release even when
    // a given provider hasn't been touched yet during this daemon's lifetime.
    this.getAgentManagerProviderState();
    await Promise.all([
      shutdownAgentClients(this.ownedClients, this.logger),
      this.catalogCache?.flush(),
    ]);
  }

  destroy(): void {
    this.stop();
    this.catalogs.clear();
    this.targets.clear();
    this.events.removeAllListeners();
  }

  private stop(): void {
    this.destroyed = true;
    this.refreshSchedule?.dispose();
    for (const target of this.targets.values()) {
      clearTimeout(target.pending?.timer);
      target.pending = undefined;
    }
    this.firstStatusHold.drop();
    this.installations.close();
    for (const state of this.generation.providerStates.values()) state.discoveryLimit.clearQueue();
    this.stopped.abort(new Error("Provider snapshot manager stopped"));
  }

  private buildRegistry(
    runtimeSettings: AgentProviderRuntimeSettingsMap | undefined,
    providerOverrides: Record<string, ProviderOverride> | undefined,
  ): Record<AgentProvider, ProviderDefinition> {
    const registry = buildProviderRegistry(this.logger, {
      runtimeSettings,
      providerOverrides,
      pluginProviders: this.pluginProviders.definitions(),
      workspaceGitService: this.workspaceGitService,
      managedProcesses: this.managedProcesses,
      openCodeBridge: this.openCodeBridge,
      instanceStorage: this.instanceStorage,
      builtinInstanceHooks: this.builtinInstanceHooks,
      providerLabel: (id) => this.generation?.definitions[id]?.label,
      isDev: this.isDev,
    });

    for (const [provider, client] of Object.entries(this.extraClients) as Array<
      [AgentProvider, AgentClient]
    >) {
      const definition = registry[provider];
      if (!definition) continue;
      registry[provider] = {
        ...definition,
        catalogRefresh: client.catalogRefresh ?? definition.catalogRefresh,
        createClient: () => client,
        resolveCreateConfig:
          client.resolveCreateConfig?.bind(client) ?? definition.resolveCreateConfig,
        isCreateConfigUnattended:
          client.isCreateConfigUnattended?.bind(client) ?? definition.isCreateConfigUnattended,
        fetchCatalog: (options, _client, context) => client.fetchCatalog(options, context),
        fetchRawCatalog: undefined,
        applyCatalogConfig: undefined,
      };
    }

    return registry;
  }

  private resolveParent(parent: ManagedAgent): AgentCreateConfigParent {
    const definition = this.requireProvider(parent.provider);
    return {
      provider: parent.provider,
      modeId: parent.currentModeId,
      isUnattended: definition.isCreateConfigUnattended({
        modeId: parent.currentModeId,
        // Provider defaults from `config.json` apply to the parent too, so classify on the
        // effective options while the stored overrides stay as they are.
        config: {
          ...parent.config,
          providerOptions: parent.effectiveOptions ?? parent.config.providerOptions,
        },
        controls: parent.controls,
        availableModes: mergeAgentModeMetadata(parent.availableModes, definition.modes),
      }),
    };
  }

  private getSnapshotForTarget(
    target: ProviderSnapshotTarget,
    providers?: AgentProvider[],
  ): ProviderSnapshot {
    const providersToWarm = this.resolveProvidersToWarm(target.snapshotCwd, providers);
    if (providersToWarm.length > 0) {
      void this.warmUp(target, providersToWarm);
    }
    const snapshotTarget = this.getOrCreateTarget(target.snapshotCwd);
    // A reader never holds state subscribers were not told of, so a later revert reaches them.
    this.notifySubscribers([snapshotTarget]);
    return snapshotTarget.snapshot;
  }

  private async getReadyProvider(
    input: ProviderSnapshotProviderOptions,
  ): Promise<ProviderSnapshotEntry> {
    const entry = await this.getProvider(input);
    if (!entry.enabled) {
      throw new Error(`Provider '${entry.provider}' is disabled`);
    }
    if (entry.status === "ready") {
      return entry;
    }
    if (entry.status === "error") {
      throw new Error(entry.error ?? `Failed to load provider '${entry.provider}'`);
    }
    throw new Error(`Provider '${entry.provider}' is not available`);
  }

  private requireProvider(provider: AgentProvider): ProviderDefinition {
    const definition = this.generation.definitions[provider];
    if (!definition) {
      throw new Error(`Provider ${provider} is not configured`);
    }
    return definition;
  }

  private async refreshDiagnosticSnapshotEntry(
    provider: AgentProvider,
  ): Promise<ProviderSnapshotEntry> {
    try {
      const target = createGlobalSnapshotTarget();
      await this.refreshProviders(target, [provider], "manual");
      return await this.getProvider({ provider, wait: false });
    } catch (error) {
      return {
        ...this.generation.providerStates.get(provider)!.initial.entry,
        status: "error",
        error: toErrorMessage(error),
      };
    }
  }

  private async getBaseProviderDiagnostic(
    provider: AgentProvider,
    definition: ProviderDefinition,
  ): Promise<string> {
    try {
      const client = this.ensureClient(provider, definition);
      if (client.getDiagnostic) {
        return (
          await withTimeout(
            client.getDiagnostic({
              // The report and the Installation row show one answer for the version.
              inspectInstallation: async () =>
                (await this.installations.inspect(provider, { refresh: true }))?.inspection,
            }),
            this.diagnosticTimeoutMs,
            `Timed out collecting ${definition.label ?? provider} diagnostic after ${
              this.diagnosticTimeoutMs
            }ms`,
          )
        ).diagnostic;
      }
      return formatProviderDiagnostic(definition.label ?? provider, [
        { label: "Diagnostic", value: "No diagnostic available" },
      ]);
    } catch (error) {
      return formatProviderDiagnosticError(definition.label ?? provider, error);
    }
  }

  private createGeneration(
    definitions: Record<AgentProvider, ProviderDefinition>,
    overrides: Record<string, ProviderOverride> | undefined,
  ): RegistryGeneration {
    const order = providerOrder(definitions);
    const providerStates = new Map<
      AgentProvider,
      { initial: ProviderSnapshotRecord; discoveryLimit: LimitFunction }
    >();
    for (const provider of order) {
      const definition = definitions[provider]!;
      const previous = this.generation?.providerStates.get(provider);
      if (this.generation?.definitions[provider] === definition) {
        providerStates.set(provider, previous!);
        continue;
      }
      const custom =
        this.pluginProviders.has(provider) ||
        (!BUILTIN_PROVIDER_IDS.includes(provider) && !!overrides?.[provider]?.extends);
      providerStates.set(provider, {
        discoveryLimit: previous?.discoveryLimit ?? pLimit({ concurrency: 4, rejectOnClear: true }),
        initial: identifyEntry({
          provider,
          status: initialProviderStatus(definition),
          enabled: definition.enabled,
          ...(definition.enabled && definition.configurationError
            ? { error: definition.configurationError }
            : {}),
          source: custom ? "custom" : "builtin",
          ...(definition.derivedFromProviderId
            ? { extends: definition.derivedFromProviderId }
            : {}),
          label: definition.label,
          description: definition.description,
          iconSvg: definition.iconSvg,
          docsUrl: definition.docsUrl,
          authentication: definition.authentication,
          defaultModeId: definition.defaultModeId ?? null,
          ...(definition.supportsLaunchWrap ? { launchWrap: true } : {}),
        }),
      });
    }
    return { definitions, order, providerStates, shownModels: collectShownModels(overrides) };
  }

  /** The record a snapshot publishes: the provider's result with current presentation and shown models. */
  private publishedRecord(record: ProviderSnapshotRecord): ProviderSnapshotRecord {
    const shownModels = this.generation.shownModels.get(record.entry.provider);
    const definition = this.generation.definitions[record.entry.provider];
    const label = definition?.label ?? record.entry.label;
    const description = definition?.description ?? record.entry.description;
    const port = definition?.instancePort;
    const instanceSettings = port ? this.instanceSettings.get(port) : undefined;
    // A disabled provider offers nothing to run.
    const signInCommand = port && definition?.enabled ? this.signInCommands.get(port) : undefined;
    const matchesPublished = (entry: ProviderSnapshotEntry) =>
      isDeepStrictEqual(entry.instanceSettings, instanceSettings) &&
      entry.signInCommand === signInCommand &&
      isDeepStrictEqual(entry.shownModels, shownModels) &&
      entry.label === label &&
      entry.description === description;
    if (matchesPublished(record.entry)) return record;
    const cached = this.shownModelRecords.get(record);
    if (cached && matchesPublished(cached.entry)) return cached;
    const {
      shownModels: _shownModels,
      instanceSettings: _instanceSettings,
      signInCommand: _signInCommand,
      ...entry
    } = record.entry;
    const published = identifyEntry({
      ...entry,
      ...(label !== undefined ? { label } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(shownModels ? { shownModels: [...shownModels] } : {}),
      ...(instanceSettings ? { instanceSettings } : {}),
      ...(signInCommand ? { signInCommand } : {}),
    });
    this.shownModelRecords.set(record, published);
    return published;
  }

  private async warmUp(
    target: ProviderSnapshotTarget,
    providers?: AgentProvider[],
    options: { retryError?: boolean } = {},
  ): Promise<void> {
    const providersToRefresh = providers ?? this.getProviderIds();

    await this.loadProviders({
      snapshotCwd: target.snapshotCwd,
      catalogScope: target.catalogScope,
      providers: providersToRefresh,
      retryError: options.retryError,
    });
    // Whoever awaited this load can rely on subscribers knowing what it settled.
    const loaded = this.targets.get(target.snapshotCwd);
    if (loaded) this.notifySubscribers([loaded]);
  }

  private async refreshProviders(
    target: ProviderSnapshotTarget,
    providers: AgentProvider[],
    reason: RefreshReason,
  ): Promise<void> {
    this.refreshSchedule?.recordRefresh(providers);
    await this.loadProviders({
      snapshotCwd: target.snapshotCwd,
      catalogScope: target.catalogScope,
      providers,
      refresh: reason,
    });
    // A shared catalogue also changes targets other than the refreshed one.
    this.notifySubscribers(this.targets.values());
  }

  private resolveProvidersToWarm(cwd: string, providers?: AgentProvider[]): AgentProvider[] {
    this.getOrCreateTarget(cwd);
    // Identity is provider-owned and may change without a daemon config reload.
    return providers ?? this.getProviderIds();
  }

  private async loadProviders(options: ProviderLoadOptions): Promise<void> {
    await Promise.allSettled(
      options.providers.map((provider) => this.loadProvider({ ...options, provider })),
    );
  }

  private loadProvider(options: ProviderLoadOptions & { provider: AgentProvider }): Promise<void> {
    if (this.destroyed || !this.generation.definitions[options.provider]) return Promise.resolve();
    const { bindings } = this.getOrCreateTarget(options.snapshotCwd);
    const previous = bindings.get(options.provider);
    const binding: CatalogBinding = {
      key: previous?.key,
      failure: previous?.failure,
      refresh: strongerRefresh(options.refresh, previous?.refresh),
      retryError: options.retryError || previous?.retryError,
      promise: Promise.resolve(),
    };
    bindings.set(options.provider, binding);
    // Beside the catalogue, not ahead of it: a slow hook never holds up discovery.
    const signIn = this.readSignInCommand(
      options.provider,
      this.generation.definitions[options.provider]!,
    );
    const resolved = this.resolveCatalog(
      { ...options, refresh: binding.refresh, retryError: binding.retryError },
      binding,
    );
    binding.promise = Promise.all([signIn, resolved]).then(() => undefined);
    return binding.promise;
  }

  private async resolveCatalog(
    options: ProviderLoadOptions & { provider: AgentProvider },
    binding: CatalogBinding,
  ): Promise<void> {
    const { provider, snapshotCwd, refresh } = options;
    const definition = this.generation.definitions[provider]!;
    this.getOrCreateTarget(snapshotCwd);
    // Ahead of the catalogue, and for disabled providers too, so every outcome carries the settings
    // and a client can ask for what is missing.
    await this.readInstanceSettings(provider, definition);
    if (!definition.enabled) return;
    const initial = this.generation.providerStates.get(provider)!.initial.entry;
    const currentBinding = () => this.targets.get(snapshotCwd)?.bindings.get(provider);
    const client = this.ensureClient(provider, definition);
    // Only a requested refresh asks the provider to bypass its own caches or rotate servers.
    const catalogOptions = createFetchCatalogOptions(options.catalogScope, refresh === "manual");
    let key: string;
    try {
      key = await this.resolveCatalogKey(client, catalogOptions, snapshotCwd);
    } catch (error) {
      if (currentBinding() !== binding) return currentBinding()?.promise;
      binding.refresh = undefined;
      binding.retryError = undefined;
      binding.key = undefined;
      binding.failure = identifyEntry({
        ...initial,
        status: "error",
        error: toErrorMessage(error),
      });
      this.publishTargets([snapshotCwd]);
      return;
    }
    // Only the latest key resolution for this target may bind it to a catalogue.
    if (currentBinding() !== binding) return currentBinding()?.promise;
    binding.refresh = undefined;
    binding.retryError = undefined;
    binding.key = key;
    binding.failure = undefined;
    const catalog = this.getOrCreateCatalog(key, provider);
    this.publishTargets([snapshotCwd]);
    if (refresh !== "manual" && catalog.load) return catalog.load;
    const retryError = options.retryError && catalog.result?.entry.status === "error";
    let effectiveRefresh = strongerRefresh(refresh, catalog.stale);
    if (!refresh && catalog.result && !catalog.stale && !retryError) {
      if (!client.getCatalogBinaryFingerprint) return;
      const outdated = await this.isOutdated(catalog, client, catalogOptions);
      // Another read may have superseded this one or started the refresh meanwhile.
      if (currentBinding() !== binding) return currentBinding()?.promise;
      if (catalog.load) return catalog.load;
      if (!outdated) return;
      effectiveRefresh = "background";
    }
    const background = effectiveRefresh === "background";
    catalog.stale = undefined;

    const current = catalog;
    const isCurrent = (): boolean =>
      !this.destroyed && this.catalogs.get(key)?.get(provider) === current && current.load === load;
    const load = this.generation.providerStates
      .get(provider)!
      .discoveryLimit(() => {
        if (!isCurrent()) return;
        return this.trackProbe(
          this.refreshProvider({
            cacheKey: key,
            refresh: effectiveRefresh,
            catalogOptions,
            provider,
            definition,
            initial,
            client,
            publish: (entry, { incomplete, binaryFingerprint, onPublished }) => {
              if (!isCurrent()) return "discarded";
              // Recorded for failures too: they wait for another change or the scheduled refresh.
              current.binaryFingerprint = binaryFingerprint;
              const result = identifyEntry(structuredClone(entry));
              const boundTargets = [...this.targets].flatMap(([cwd, target]) =>
                target.bindings.get(provider)?.key === key ? [cwd] : [],
              );
              const isGlobal =
                catalogOptions.scope === "global" ||
                boundTargets.includes(resolveProviderSnapshotTarget().snapshotCwd);
              const outcome = decidePublication({
                background,
                previous: current.result,
                next: result,
                incomplete,
              });
              // The provider adopts every accepted result, before observers hear of it.
              if (outcome !== "discarded") onPublished?.();
              if (outcome !== "published") {
                if (outcome === "discarded") {
                  this.logger.warn(
                    {
                      provider,
                      target: catalogOptions,
                      status: entry.status,
                      incomplete,
                      error: entry.error,
                    },
                    "Background provider refresh failed; keeping the last catalogue",
                  );
                }
                if (
                  isGlobal &&
                  (entry.status === "ready" ||
                    (entry.status === "unavailable" && current.result?.entry.status !== "ready"))
                ) {
                  this.usageActivityCache.set(provider, {
                    at: Date.now(),
                    active: entry.status === "ready",
                  });
                }
                return outcome;
              }
              current.result = result;
              if (isGlobal && (entry.status === "ready" || entry.status === "unavailable")) {
                this.usageActivityCache.set(provider, {
                  at: Date.now(),
                  active: entry.status === "ready",
                });
              }
              this.publishTargets(boundTargets);
              return "published";
            },
          }),
        );
      })
      .finally(() => {
        if (current.load === load) current.load = undefined;
      });
    current.load = load;
    return load;
  }

  private async resolveCatalogKey(
    client: AgentClient,
    catalogOptions: FetchCatalogOptions,
    snapshotCwd: string,
  ): Promise<string> {
    const sharedKey = client.getCatalogCacheKey
      ? await withTimeout(
          client.getCatalogCacheKey(catalogOptions),
          this.refreshTimeoutMs,
          `Timed out resolving ${client.provider} catalogue key`,
        )
      : await Promise.resolve(undefined);
    return sharedKey === undefined
      ? targetCatalogKey(snapshotCwd)
      : JSON.stringify(["provider", sharedKey]);
  }

  private getOrCreateCatalog(key: string, provider: AgentProvider): ProviderCatalog {
    let catalogs = this.catalogs.get(key);
    if (!catalogs) {
      catalogs = new Map();
      this.catalogs.set(key, catalogs);
    }
    let catalog = catalogs.get(provider);
    if (!catalog) {
      catalog = {};
      catalogs.set(provider, catalog);
    }
    return catalog;
  }

  /** Whether the files a warm catalogue was discovered from have changed since its last probe. */
  private async isOutdated(
    catalog: ProviderCatalog,
    client: AgentClient,
    catalogOptions: FetchCatalogOptions,
  ): Promise<boolean> {
    const fingerprint = await withTimeout(
      readBinaryFingerprint(client, catalogOptions),
      this.refreshTimeoutMs,
      `Timed out reading ${client.provider} catalogue fingerprint`,
    ).catch(() => undefined);
    return isFingerprintOutdated(catalog.binaryFingerprint, fingerprint);
  }

  private trackProbe(probe: Promise<void>): Promise<void> {
    this.runningProbes.add(probe);
    const forget = () => this.runningProbes.delete(probe);
    probe.then(forget, forget);
    return probe;
  }

  private readInstanceSettings(
    provider: AgentProvider,
    definition: ProviderDefinition,
  ): Promise<void> {
    const port = definition.instancePort;
    if (!port) return Promise.resolve();
    const load = async () => {
      try {
        return await port.describeSettings();
      } catch (error) {
        this.logger.warn({ err: error, provider }, "Failed to describe provider instance settings");
        return undefined;
      }
    };
    return this.instanceSettings.read(port, load, () => this.publishTargets(this.targets.keys()));
  }

  /** Omitted when the instance cannot resolve, such as while a required secret is missing. */
  private readSignInCommand(
    provider: AgentProvider,
    definition: ProviderDefinition,
  ): Promise<void> {
    const port = definition.instancePort;
    if (!port || !definition.enabled) return Promise.resolve();
    const load = async () => {
      try {
        return await withTimeout(
          port.signInCommand(),
          this.refreshTimeoutMs,
          `Timed out resolving the ${provider} sign-in command`,
        );
      } catch (error) {
        this.logger.warn({ err: error, provider }, "Failed to resolve provider sign-in command");
        return undefined;
      }
    };
    // Resolving for the command runs provider hooks, which shutdown waits for like a probe.
    return this.trackProbe(
      this.signInCommands.read(port, load, () => this.publishTargets(this.targets.keys())),
    );
  }

  private async refreshProvider(options: {
    cacheKey: string;
    refresh?: RefreshReason;
    catalogOptions: FetchCatalogOptions;
    provider: AgentProvider;
    definition: ProviderDefinition;
    initial: ProviderSnapshotEntry;
    client: AgentClient;
    publish: (entry: ProviderSnapshotEntry, result: ProbeResult) => PublishOutcome;
  }): Promise<void> {
    const {
      cacheKey,
      refresh,
      catalogOptions,
      provider,
      definition,
      initial: base,
      client,
      publish,
    } = options;
    let binaryFingerprint: string | undefined;
    const setEntry = (entry: ProviderSnapshotEntry, result: ProbeResult) =>
      publish(entry, { ...result, binaryFingerprint });
    const refreshMode = definition.catalogRefresh ?? "background";
    const persistedCacheKey = buildPersistedCatalogKey(
      cacheKey,
      definition.configuration?.providerOptions,
    );
    const applyCatalogConfig = definition.applyCatalogConfig ?? ((catalog) => catalog);

    try {
      const outcome = await runProviderRefreshWithDeadline({
        label: definition.label,
        timeoutMs: this.refreshTimeoutMs,
        signal: this.stopped.signal,
        operation: async (context) => {
          // Read before probing, so an edit made during the probe still counts as a change.
          if (client.getCatalogBinaryFingerprint) {
            binaryFingerprint = await context.runActivity("binary-fingerprint", () =>
              raceProviderRefreshAbort(
                context.signal,
                readBinaryFingerprint(client, catalogOptions),
              ),
            );
          }

          const availability = await context.runActivity("availability", () =>
            raceProviderRefreshAbort(
              context.signal,
              checkClientAvailability(client, context.signal, catalogOptions),
            ),
          );
          if (availability.status === "unavailable") {
            return { kind: "unavailable" as const };
          }
          if (availability.status === "error") {
            return { kind: "error" as const, message: availability.message };
          }

          if (!refresh && refreshMode === "on_demand" && this.catalogCache) {
            const persisted = await this.catalogCache.get(provider, persistedCacheKey);
            if (persisted) {
              if (!isFingerprintOutdated(persisted.binaryFingerprint, binaryFingerprint)) {
                return { kind: "hydrated" as const, persisted };
              }
            }
          }

          const rawResult = definition.fetchRawCatalog
            ? await definition.fetchRawCatalog(catalogOptions, client, context)
            : {
                catalog: await definition.fetchCatalog(catalogOptions, client, context),
                discovered: true,
              };
          return {
            kind: "fetched" as const,
            rawCatalog: rawResult.catalog,
            discovered: rawResult.discovered,
          };
        },
      });
      if (outcome.kind === "unavailable") {
        setEntry({ ...base, status: "unavailable", enabled: true }, { incomplete: false });
        return;
      }
      if (outcome.kind === "error") {
        setEntry(
          { ...base, status: "error", enabled: true, error: outcome.message },
          { incomplete: false },
        );
        return;
      }
      if (outcome.kind === "hydrated") {
        const { persisted } = outcome;
        const hydratedCatalog = applyCatalogConfig(persisted.catalog);
        setEntry(
          {
            ...base,
            defaultModeId:
              hydratedCatalog.defaultModeId === undefined
                ? base.defaultModeId
                : hydratedCatalog.defaultModeId,
            status: "ready",
            enabled: true,
            models: normalizeAgentModelCatalog(hydratedCatalog.models),
            modes: hydratedCatalog.modes,
            fetchedAt: persisted.fetchedAt,
          },
          { incomplete: false },
        );
        return;
      }

      const { rawCatalog, discovered } = outcome;
      const configuredCatalog = applyCatalogConfig(rawCatalog);
      const models = normalizeAgentModelCatalog(configuredCatalog.models);
      if (models.length !== configuredCatalog.models.length) {
        this.logger.warn(
          { provider, discardedRows: configuredCatalog.models.length - models.length },
          "Provider catalog contains repeated model IDs; retaining the first definition",
        );
      }
      const fetchedAt = new Date().toISOString();
      const publication = setEntry(
        {
          ...base,
          defaultModeId:
            configuredCatalog.defaultModeId === undefined
              ? base.defaultModeId
              : configuredCatalog.defaultModeId,
          status: "ready",
          enabled: true,
          models,
          modes: configuredCatalog.modes,
          fetchedAt,
        },
        {
          incomplete: configuredCatalog.incomplete === true,
          onPublished: rawCatalog.onPublished,
        },
      );
      // A catalog from a retired generation must not become the saved one. An unchanged one is
      // saved again, so the fingerprint on disk matches the files it was last read from.
      if (
        publication !== "discarded" &&
        this.catalogCache &&
        discovered &&
        rawCatalog.incomplete !== true &&
        refreshMode === "on_demand"
      ) {
        this.catalogCache.set(provider, persistedCacheKey, {
          fetchedAt,
          ...(binaryFingerprint ? { binaryFingerprint } : {}),
          catalog: {
            models: normalizeAgentModelCatalog(rawCatalog.models),
            modes: rawCatalog.modes,
            ...(rawCatalog.defaultModeId !== undefined
              ? { defaultModeId: rawCatalog.defaultModeId }
              : {}),
          },
        });
      }
    } catch (error) {
      const emitted = setEntry(
        { ...base, status: "error", enabled: true, error: toErrorMessage(error) },
        { incomplete: false },
      );
      if (emitted === "published") {
        this.logger.warn(
          { err: error, provider, target: catalogOptions },
          "Failed to refresh provider snapshot",
        );
      }
    }
  }

  private refreshConfiguredIcons(): void {
    for (const [provider, icon] of this.configuredIcons) {
      if (
        !this.generation.definitions[provider] ||
        !this.providerOverrides?.[provider]?.icon ||
        !icon.svg
      ) {
        this.configuredIcons.delete(provider);
      }
    }
    for (const provider of this.generation.order) {
      const iconPath = this.providerOverrides?.[provider]?.icon;
      if (!iconPath || this.configuredIcons.get(provider)?.path === iconPath) continue;
      const current: { path: string; svg?: string } = { path: iconPath };
      this.configuredIcons.set(provider, current);
      void this.readProviderIcon(iconPath).then(
        (svg) => {
          if (this.destroyed || this.configuredIcons.get(provider) !== current) return;
          current.svg = svg;
          this.publishTargets(this.targets.keys());
          return undefined;
        },
        (error: unknown) => {
          if (this.destroyed || this.configuredIcons.get(provider) !== current) return;
          this.configuredIcons.delete(provider);
          this.logger.warn(
            { provider, icon: iconPath, err: error },
            "Ignoring invalid provider icon",
          );
        },
      );
    }
  }

  private withConfiguredIcon(
    provider: AgentProvider,
    record: ProviderSnapshotRecord,
  ): ProviderSnapshotRecord {
    const svg = this.configuredIcons.get(provider)?.svg;
    if (!svg || record.entry.iconSvg === svg) return record;
    return identifyEntry({ ...record.entry, iconSvg: svg });
  }

  /**
   * Snapshots update at once, so reads are never behind; subscribers hear of them per window, after
   * any first-status hold.
   */
  private publishTargets(
    cwds: Iterable<string>,
    invalidatedProviders?: readonly AgentProvider[],
  ): void {
    if (this.destroyed) return;
    const invalidated: Target[] = [];
    for (const cwd of cwds) {
      const target = this.targets.get(cwd)!;
      const records = this.generation.order.map((provider) => {
        const binding = target.bindings.get(provider);
        const result = binding?.key
          ? this.catalogs.get(binding.key)?.get(provider)?.result
          : undefined;
        return this.withConfiguredIcon(
          provider,
          this.publishedRecord(
            binding?.failure ?? result ?? this.generation.providerStates.get(provider)!.initial,
          ),
        );
      });
      if (!invalidatedProviders?.length && sameSnapshotRecords(target.snapshot.records, records))
        continue;
      const pending = (target.pending ??= { notified: target.snapshot });
      target.snapshot = { cwd, records };
      // An empty list is still a config change, which is published at once.
      if (invalidatedProviders) {
        invalidated.push(target);
      } else {
        pending.timer ??= setTimeout(
          () => this.notifySubscribers([target]),
          CHANGE_COALESCE_MS,
        ).unref();
      }
    }
    // Never delayed: subscribers reload what an invalidation dropped.
    this.notifySubscribers(invalidated, invalidatedProviders);
  }

  private notifySubscribers(
    targets: Iterable<Target>,
    invalidatedProviders?: readonly AgentProvider[],
  ): void {
    if (this.firstStatusHold.holding) return;
    const transitions: ProviderSnapshotTransition[] = [];
    for (const target of targets) {
      const { pending, snapshot: current } = target;
      if (!pending) continue;
      clearTimeout(pending.timer);
      target.pending = undefined;
      const reverted = sameSnapshotRecords(pending.notified.records, current.records);
      if (reverted && !invalidatedProviders?.length) continue;
      transitions.push({ previous: pending.notified, current, invalidatedProviders });
    }
    for (const transition of transitions) {
      for (const listener of this.events.listeners("change")) {
        try {
          listener(transition);
        } catch (error) {
          this.logger.error(
            { err: error, cwd: transition.current.cwd },
            "Provider snapshot subscriber failed",
          );
        }
      }
    }
  }

  private getOrCreateTarget(cwd: string): Target {
    let target = this.targets.get(cwd);
    if (!target) {
      target = {
        bindings: new Map(),
        readers: 0,
        snapshot: {
          cwd,
          records: this.generation.order.map((provider) =>
            this.withConfiguredIcon(
              provider,
              this.publishedRecord(this.generation.providerStates.get(provider)!.initial),
            ),
          ),
        },
      };
      this.targets.set(cwd, target);
    }
    return target;
  }

  private getProviderIds(): AgentProvider[] {
    return [...this.generation.order];
  }

  private getBackgroundRefreshProviderIds(): AgentProvider[] {
    return this.generation.order.filter((provider) => {
      const definition = this.generation.definitions[provider]!;
      return definition.enabled && (definition.catalogRefresh ?? "background") === "background";
    });
  }

  private resolveRefreshProviders(providers?: AgentProvider[]): AgentProvider[] | undefined {
    if (!providers || providers.length === 0) {
      return undefined;
    }

    const providerIds = new Set(this.getProviderIds());
    return Array.from(new Set(providers)).filter((provider) => providerIds.has(provider));
  }
}

export function resolveSnapshotCwd(cwd?: string | null): string {
  const trimmed = cwd?.trim();
  if (!trimmed) {
    return homedir();
  }
  let expanded =
    trimmed === "~" || trimmed.startsWith("~/") ? `${homedir()}${trimmed.slice(1)}` : trimmed;
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(expanded)) {
    expanded = `${expanded}\\`;
  }
  let resolved = resolve(expanded);
  if (process.platform === "win32" && /^[A-Za-z]:$/.test(resolved)) {
    resolved = `${resolved}\\`;
  }
  return resolved;
}

/** Catalogue key for a provider without a shared cache key; pruning evicts by the same key. */
function targetCatalogKey(cwd: string): string {
  return JSON.stringify(["target", cwd]);
}

function resolveProviderSnapshotTarget(cwd?: string | null): ProviderSnapshotTarget {
  const trimmed = cwd?.trim();
  if (!trimmed) {
    return createGlobalSnapshotTarget();
  }
  return createWorkspaceSnapshotTarget(resolveSnapshotCwd(trimmed));
}

function createGlobalSnapshotTarget(): ProviderSnapshotTarget {
  return {
    snapshotCwd: GLOBAL_PROVIDER_SNAPSHOT_KEY,
    catalogScope: { scope: "global" },
  };
}

function createWorkspaceSnapshotTarget(cwd: string): ProviderSnapshotTarget {
  const snapshotCwd = resolveSnapshotCwd(cwd);
  return {
    snapshotCwd,
    catalogScope: { scope: "workspace", cwd: snapshotCwd },
  };
}

function buildPersistedCatalogKey(
  cacheKey: string,
  providerOptions: ProviderOptions | undefined,
): string {
  if (!providerOptions || Object.keys(providerOptions).length === 0) {
    return cacheKey;
  }
  return JSON.stringify([cacheKey, canonicalizeForCacheKey(providerOptions)]);
}

function canonicalizeForCacheKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForCacheKey(item));
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeForCacheKey(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * What a current probe does to the catalogue. A requested refresh always publishes; a background
 * one discards a result worse than the ready catalogue and leaves equal rows alone.
 */
function decidePublication(input: {
  background: boolean;
  previous: ProviderSnapshotRecord | undefined;
  next: ProviderSnapshotRecord;
  incomplete: boolean;
}): PublishOutcome {
  const { background, previous, next, incomplete } = input;
  if (!background || !previous) return "published";
  const worse = previous.entry.status === "ready" && (next.entry.status !== "ready" || incomplete);
  if (worse) return "discarded";
  return previous.contentHash === next.contentHash ? "unchanged" : "published";
}

/**
 * Whether rows recorded under one token may not match the files as they read now. Rows recorded
 * without a token are unverified once one can be read; an unreadable token proves nothing.
 */
function isFingerprintOutdated(recorded: string | undefined, current: string | undefined): boolean {
  return current !== undefined && current !== recorded;
}

/** A provider that cannot read its fingerprint keeps the catalogue until the next refresh. */
async function readBinaryFingerprint(
  client: AgentClient,
  options: FetchCatalogOptions,
): Promise<string | undefined> {
  try {
    return await client.getCatalogBinaryFingerprint?.(options);
  } catch {
    return undefined;
  }
}

function createFetchCatalogOptions(
  scope: ProviderCatalogScope,
  force: boolean,
): FetchCatalogOptions {
  return scope.scope === "global"
    ? { scope: "global", force }
    : { scope: "workspace", cwd: scope.cwd, force };
}

export function isGlobalProviderSnapshotKey(cwd: string): boolean {
  return cwd === GLOBAL_PROVIDER_SNAPSHOT_KEY;
}

function collectShownModels(
  overrides: Record<string, ProviderOverride> | undefined,
): Map<AgentProvider, readonly string[]> {
  const shownModels = new Map<AgentProvider, readonly string[]>();
  for (const [provider, override] of Object.entries(overrides ?? {})) {
    const unique = [...new Set(override.shownModels ?? [])];
    if (unique.length > 0) shownModels.set(provider, unique);
  }
  return shownModels;
}

function initialProviderStatus(definition: ProviderDefinition): ProviderSnapshotEntry["status"] {
  if (!definition.enabled) return "unavailable";
  if (definition.configurationError) return "error";
  return "loading";
}

function identifyEntry(entry: ProviderSnapshotEntry): ProviderSnapshotRecord {
  const { fetchedAt: _fetchedAt, ...content } = entry;
  const contentHash = createHash("sha256")
    .update(JSON.stringify(["paseo.provider-result/1", content]))
    .digest("base64url");
  return { entry, contentHash };
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  return "Unknown error";
}

function formatProviderStatus(entry: ProviderSnapshotEntry): string {
  if (entry.status === "ready") return "Ready";
  if (entry.status === "error") return `Error: ${entry.error ?? "Unknown error"}`;
  if (entry.status === "unavailable") return "Unavailable";
  return "Loading";
}

export function sameSnapshotRecords(
  previous: readonly ProviderSnapshotRecord[],
  current: readonly ProviderSnapshotRecord[],
): boolean {
  return (
    previous.length === current.length &&
    previous.every((before, index) => {
      const after = current[index]!;
      return (
        before === after ||
        (before.entry.provider === after.entry.provider &&
          before.contentHash === after.contentHash &&
          before.entry.fetchedAt === after.entry.fetchedAt)
      );
    })
  );
}
