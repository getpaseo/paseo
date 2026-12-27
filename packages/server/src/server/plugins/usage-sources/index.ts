import { createHash } from "node:crypto";
import type {
  AgentUsageSession,
  HostUsageProvider,
  UsageProviders,
} from "../../agent/agent-sdk-types.js";
import {
  toneFromUsedPct,
  type UsageBalance,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { Logger } from "pino";
import {
  UsageReportSchema,
  type ProviderInstanceRef,
  type ProviderUsage,
  type UsageReportEntry,
  type UsageProblem,
  type UsageReport,
} from "@getpaseo/protocol/messages";
import { selectProviderUsageEnv } from "./provider-env.js";

/** A session scope for a source that may not receive the provider's launch command. */
export function withoutLaunch({
  launch: _launch,
  ...scope
}: Extract<UsageScope, { kind: "session" }>): Extract<UsageScope, { kind: "session" }> {
  return scope;
}

/**
 * How long one login's fetch may take. `agy` gets 30 seconds, because its first run after an
 * install unpacks about 1 GB. Clients give the whole list 60 seconds.
 */
export const USAGE_FETCH_DEADLINE_MS = 35_000;

type RefreshPolicy = "automatic" | "manual";

export interface UsageSource {
  id: string;
  label: string;
  icon?: string;
  /** Provider whose resolved launch this source owns and may receive during discovery. */
  provider?: string;
  /** Provider IDs associated with this source, used for default visibility and scoped host discovery. */
  providers?: readonly string[];
  /** Non-secret locator environment variable names forwarded during configured-provider discovery. */
  locatorEnvKeys?: readonly string[];
  /**
   * "manual" fetches only on an explicit refresh; absent means "automatic". An account's own
   * `refresh` overrides it.
   */
  refresh?: RefreshPolicy;
  /** Per-source cache TTL for automatic fetches, in milliseconds; absent uses the registry default. */
  cacheTtlMs?: number;
  discover(scope: UsageScope): Promise<unknown>;
  fetch(input: unknown): Promise<unknown>;
}

interface Login {
  input: unknown;
  harness: string;
  provider?: string;
}

interface KnownReport {
  source: UsageSource;
  logins: [Login, ...Login[]];
  label?: string;
  /** The account's own choice, when a scope that found it made one. */
  refresh?: RefreshPolicy;
  /** The providers running on this account, as host discovery last saw them. */
  providerInstances?: ProviderInstanceRef[];
}

interface AgentScopeReports {
  sessionIdentity: string;
  reports: Map<string, KnownReport>;
}

interface TargetScope {
  at: number;
  usedAt: number;
  reports: Map<string, KnownReport>;
  listeners: Set<(discoveredReports?: ReadonlyMap<string, UsageReport>) => void>;
}

export interface AgentUsageLookup {
  hasAgent(id: string): boolean;
  usageSession(id: string): AgentUsageSession | null;
  /** The configured providers, for scoped host discovery and for naming who runs on a login. */
  usageProviders?(): Promise<UsageProviders>;
  resolveLaunch?(
    provider: string,
  ): Promise<import("@getpaseo/plugin/server/provider").ProviderLaunch | undefined>;
  /** Whether the provider (or a custom provider derived from it) is installed and enabled. */
  isProviderActive?(provider: string, options?: { forceRefresh?: boolean }): Promise<boolean>;
}

const DiscoveredAccountSchema = z.object({
  key: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  label: z.string().optional(),
  harness: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  input: z.json(),
  refresh: z.enum(["automatic", "manual"]).optional(),
  report: UsageReportSchema.optional(),
});

type DiscoveredAccount = z.infer<typeof DiscoveredAccountSchema>;

const DiscoveredAccountsSchema = z.array(DiscoveredAccountSchema);
const DISCOVERY_CACHE_MAX = 256;

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : stableJsonStringify(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableJsonStringify(entryValue)}`)
    .join(",")}}`;
}

interface DiscoverOptions {
  scope: UsageScope;
  forceRefresh?: boolean;
  /** Names logins discovered in this scope; defaults to the account's harness or source label. */
  harness?: string;
  /** This scope's last result; a source whose discovery fails keeps its accounts from it. */
  previous?: ReadonlyMap<string, KnownReport>;
  /** Request-scoped collector for reports already returned by discovery; never persisted. */
  discoveredReports?: Map<string, UsageReport>;
  onSource?: (
    source: UsageSource,
    reports: Map<string, KnownReport>,
    discoveredReports: ReadonlyMap<string, UsageReport>,
  ) => void;
}

type SessionScope = Extract<UsageScope, { kind: "session" }>;

// A scope the host lists on its own: its global logins, or one configured provider's.
type HostScope =
  | Extract<UsageScope, { kind: "global" }>
  | (SessionScope & { instance: NonNullable<SessionScope["instance"]> });

interface HostDiscoverOptions extends DiscoverOptions {
  scope: HostScope;
}

interface PresentReportOptions {
  entry: UsageReportEntry;
  known: KnownReport;
  refresh: RefreshPolicy;
}

interface MergeReportsOptions {
  into: Map<string, KnownReport>;
  reports: Iterable<[string, KnownReport]>;
}

/** Usage an agent's provider saw while working, in a usage source's canonical shapes. */
export interface UsageObservation {
  sourceId: string;
  windows: UsageWindow[];
  balances?: UsageBalance[];
  planLabel?: string;
}

// A failed fetch is retried sooner than a successful one is refreshed, doubling up to the TTL.
// A failure with `retryAt` is not retried before then.
const ERROR_RETRY_MS = 30_000;
// A scheduled vendor backoff (retryAt) with a cached snapshot stays calm for this long before
// promoting to a user-visible error.
const TRANSIENT_BACKOFF_GRACE_MS = 30 * 60_000;

interface CachedReport {
  at: number;
  /** When an automatic refresh is due. A manual account's report answers past it. */
  staleAt: number;
  entry: UsageReportEntry;
}

interface BackoffState {
  startedAt: number;
  retryAt: number;
  outcome: Pick<UsageReportEntry, "report" | "loginErrors">;
}

export interface ListUsageReportsOptions {
  forceRefresh?: boolean;
  reportIds?: string[];
  agentId?: string;
  onReport?: (report: UsageReportEntry) => void;
}

export type TargetUsageReport =
  | { id: string; status: "pending"; sourceId: string; sourceLabel: string; account?: string }
  | { id: string; status: "ready"; entry: UsageReportEntry; stale: boolean };

/**
 * Groups discovered logins by account and caches their usage for five minutes (failures for
 * less, or until the `retryAt` the source gave). Usage an agent observes while working is merged
 * into the cached report of its account and announced to subscribers; it never fetches. An account
 * that refreshes manually is fetched only by `forceRefresh`, and its result answers every other
 * request until the next one.
 */
export class UsageSourceRegistry {
  private readonly sources = new Map<string, UsageSource>();
  private readonly known = new Map<string, KnownReport>();
  private defaults = new Map<string, KnownReport>();
  private defaultsByScope = new Map<string, Map<string, KnownReport>>();
  private readonly byAgent = new Map<string, AgentScopeReports>();
  private readonly discoveryReportedSources = new Set<string>();
  private readonly byTarget = new Map<string, TargetScope>();
  private readonly targetDiscovery = new Map<string, Promise<Map<string, KnownReport>>>();
  private readonly discoveryCache = new Map<
    string,
    { expiresAtMs: number; epoch: number; accounts: DiscoveredAccount[] }
  >();
  private readonly discoveryInFlight = new Map<
    string,
    { epoch: number; keyEpoch: number; forced: boolean; promise: Promise<DiscoveredAccount[]> }
  >();
  private readonly discoveryEpochBySource = new Map<string, number>();
  private readonly discoveryKeyEpoch = new Map<string, number>();
  /** Bumped per source when its cached reports are invalidated, so older in-flight fetches cannot write back. */
  private readonly cacheEpochBySource = new Map<string, number>();
  private readonly cache = new Map<string, CachedReport>();
  /**
   * How each account said it refreshes, over all host scopes. Only those scopes carry a provider
   * instance's settings, so agents and launch targets on the same account read the answer here.
   */
  private readonly hostRefresh = new Map<string, RefreshPolicy>();
  /** The discovery epoch each source's `hostRefresh` was read under; older ones are out of date. */
  private readonly hostRefreshEpoch = new Map<string, number>();
  private hostRefreshDiscovery: Promise<void> | undefined;
  private readonly successful = new Map<string, NonNullable<UsageReportEntry["lastSuccessful"]>>();
  private readonly pending = new Map<string, Promise<UsageReportEntry>>();
  private readonly failures = new Map<string, number>();
  private readonly backoff = new Map<string, BackoffState>();
  private readonly backoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<(entry: UsageReportEntry) => void>();
  // Agents whose account was resolved only to place an observation. Kept apart from `byAgent`,
  // which also decides the host list, so working does not add an agent's account to it.
  private readonly observedAgents = new Map<
    string,
    Map<string, { sessionKey: string; reports: Promise<Map<string, KnownReport>> }>
  >();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 300_000,
    private readonly logger: Pick<Logger, "warn"> = { warn: console.warn },
    private readonly agents: AgentUsageLookup = { hasAgent: () => false, usageSession: () => null },
    private readonly deadlineMs = USAGE_FETCH_DEADLINE_MS,
    private readonly discoveryTtlMs = 0,
  ) {}

  register(source: UsageSource): void {
    if (this.sources.has(source.id)) throw new Error(`Duplicate usage source: ${source.id}`);
    this.sources.set(source.id, source);
    this.byTarget.clear();
    this.targetDiscovery.clear();
  }

  unregister(id: string): void {
    const prefix = `${id}:`;
    this.sources.delete(id);
    this.discoveryReportedSources.delete(id);
    this.invalidateDiscovery(id);
    deletePrefixed(this.defaults, prefix);
    for (const reports of this.defaultsByScope.values()) deletePrefixed(reports, prefix);
    for (const agent of this.byAgent.values()) deletePrefixed(agent.reports, prefix);
    deletePrefixed(this.known, prefix);
    deletePrefixed(this.cache, prefix);
    deletePrefixed(this.successful, prefix);
    deletePrefixed(this.pending, prefix);
    deletePrefixed(this.failures, prefix);
    deletePrefixed(this.backoff, prefix);
    this.clearPrefixedBackoffTimers(prefix);
    deletePrefixed(this.hostRefresh, prefix);
    this.hostRefreshEpoch.delete(id);
    this.observedAgents.clear();
    this.byTarget.clear();
    this.targetDiscovery.clear();
  }

  /**
   * Invalidates cached discovery results and prevents stale in-flight probes from populating cache.
   */
  invalidateDiscovery(sourceId?: string): void {
    if (sourceId !== undefined) {
      this.discoveryEpochBySource.set(
        sourceId,
        (this.discoveryEpochBySource.get(sourceId) ?? 0) + 1,
      );
      const keyPrefix = `${sourceId}\0`;
      for (const key of this.discoveryCache.keys()) {
        if (key.startsWith(keyPrefix)) {
          this.discoveryCache.delete(key);
        }
      }
      for (const key of this.discoveryInFlight.keys()) {
        if (key.startsWith(keyPrefix)) {
          this.discoveryInFlight.delete(key);
        }
      }
      for (const key of this.discoveryKeyEpoch.keys()) {
        if (key.startsWith(keyPrefix)) {
          this.discoveryKeyEpoch.delete(key);
        }
      }
      return;
    }

    const sourceIds = new Set<string>([
      ...this.sources.keys(),
      ...this.discoveryEpochBySource.keys(),
    ]);
    for (const id of sourceIds) {
      this.discoveryEpochBySource.set(id, (this.discoveryEpochBySource.get(id) ?? 0) + 1);
    }
    this.discoveryCache.clear();
    this.discoveryInFlight.clear();
    this.discoveryKeyEpoch.clear();
  }

  private discoveryEpoch(sourceId: string): number {
    return this.discoveryEpochBySource.get(sourceId) ?? 0;
  }

  /** An account's own choice beats its source's. When scopes disagree, automatic wins. */
  private refreshPolicy(id: string, known: KnownReport): RefreshPolicy {
    return (
      combineRefresh(this.hostRefresh.get(id), known.refresh) ?? known.source.refresh ?? "automatic"
    );
  }

  private setHostRefresh(
    source: UsageSource,
    epoch: number,
    accounts: ReadonlyMap<string, KnownReport>,
  ): void {
    // A listing that started before a settings change must not undo what a later one read.
    if (epoch < (this.hostRefreshEpoch.get(source.id) ?? 0)) return;
    this.hostRefreshEpoch.set(source.id, epoch);
    deletePrefixed(this.hostRefresh, `${source.id}:`);
    for (const [id, known] of accounts) {
      if (known.refresh) this.hostRefresh.set(id, known.refresh);
      if (this.refreshPolicy(id, known) === "manual") this.endDeferredRefresh(id);
    }
  }

  /** A manual account has no scheduled retry to wait for, so its last result stands on its own. */
  private endDeferredRefresh(id: string): void {
    for (const [cacheKey, cached] of this.cache) {
      if (cached.entry.id !== id || cached.entry.report.status !== "available") continue;
      const { refreshDeferred, ...entry } = cached.entry;
      if (!refreshDeferred) continue;
      this.backoff.delete(cacheKey);
      this.clearBackoffTimer(cacheKey);
      this.cache.set(cacheKey, {
        ...cached,
        entry: { ...entry, fetchedAt: entry.successfulAt ?? entry.fetchedAt },
      });
    }
  }

  /**
   * Reads the host scopes of manual sources whose `hostRefresh` is missing or out of date, so an
   * agent or launch target follows its account's choice before anyone lists the host.
   */
  private async ensureHostRefresh(): Promise<void> {
    const isOutdated = (source: UsageSource) =>
      source.refresh === "manual" &&
      this.hostRefreshEpoch.get(source.id) !== this.discoveryEpoch(source.id);
    const outdated = [...this.sources.values()].filter(isOutdated);
    if (outdated.length === 0) return;
    this.hostRefreshDiscovery ??= this.discoverHostRefresh(outdated)
      .catch((err) => this.logger.warn({ err }, "Usage refresh discovery failed"))
      .finally(() => {
        this.hostRefreshDiscovery = undefined;
      });
    await this.hostRefreshDiscovery;
  }

  private async discoverHostRefresh(sources: readonly UsageSource[]): Promise<void> {
    const epochs = new Map(sources.map(({ id }) => [id, this.discoveryEpoch(id)]));
    const { scopesBySource } = await this.resolveHostScopes(sources);
    await Promise.all(
      sources.map(async (source) => {
        const discovered = await Promise.all(
          [...scopesBySource.get(source.id)!].map(([key, scope]) =>
            this.discoverSource(source, { ...scope, previous: this.defaultsByScope.get(key) }),
          ),
        );
        if (this.sources.get(source.id) !== source) return;
        const accounts = new Map<string, KnownReport>();
        for (const reports of discovered) mergeReports({ into: accounts, reports });
        this.setHostRefresh(source, epochs.get(source.id)!, accounts);
      }),
    );
  }

  private isFresh(cached: CachedReport, policy: RefreshPolicy): boolean {
    if (policy === "manual") return true;
    return cached.entry.report.status !== "not_fetched" && this.now() < cached.staleAt;
  }

  // Account identity groups cards; the ordered login set identifies a fetch result. A manual
  // result belongs to the account: the user refreshed that card, and agents that join or leave the
  // account change its logins without making the result stale. An account of a manual source keeps
  // that key while it refreshes automatically, so its last result survives the change.
  private resultKey(id: string, known: KnownReport): string {
    if (known.source.refresh === "manual" || this.refreshPolicy(id, known) === "manual") return id;
    return cacheIdentity(id, known);
  }

  private cacheEpoch(sourceId: string): number {
    return this.cacheEpochBySource.get(sourceId) ?? 0;
  }

  /**
   * Drops cached reports, backoff and in-flight results for usage sources tied to any of the given
   * providers (for example after their account changed). Other sources keep their last results,
   * including manual ones that only refresh on request.
   */
  invalidateProviders(providers: readonly string[]): void {
    const affected = [...this.sources.values()].filter(
      (source) =>
        (source.provider !== undefined && providers.includes(source.provider)) ||
        (source.providers?.some((provider) => providers.includes(provider)) ?? false),
    );
    if (affected.length === 0) return;
    for (const source of affected) {
      const prefix = `${source.id}:`;
      this.cacheEpochBySource.set(source.id, this.cacheEpoch(source.id) + 1);
      this.invalidateDiscovery(source.id);
      deletePrefixed(this.cache, prefix);
      deletePrefixed(this.successful, prefix);
      deletePrefixed(this.pending, prefix);
      deletePrefixed(this.failures, prefix);
      deletePrefixed(this.backoff, prefix);
      this.clearPrefixedBackoffTimers(prefix);
      // The old account's locators and fetch inputs must not serve a targeted refresh; the next
      // listing rediscovers them.
      deletePrefixed(this.defaults, prefix);
      for (const reports of this.defaultsByScope.values()) deletePrefixed(reports, prefix);
      for (const agent of this.byAgent.values()) deletePrefixed(agent.reports, prefix);
      deletePrefixed(this.known, prefix);
      for (const bySource of this.observedAgents.values()) bySource.delete(source.id);
      for (const target of this.byTarget.values()) {
        deletePrefixed(target.reports, prefix);
        target.at = Number.NEGATIVE_INFINITY;
      }
    }
    this.targetDiscovery.clear();
  }

  /** Called with each report the registry updates on its own, outside any list request. */
  subscribe(listener: (entry: UsageReportEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Merges usage an agent observed into the cached reports of the account it runs under, and
   * announces each one changed. Windows the observation does not name (per-model weekly limits)
   * keep their fetched values, and the cache keeps its fetch time, so the next refresh still
   * fetches them. An observation carries data only: it never fetches, so an agent's work never
   * spends the vendor's rate limit. With no successful report to merge into, it changes nothing.
   * With no app listening, only reports a client already listed take the observation.
   */
  async observeUsage(agentId: string, observation: UsageObservation): Promise<void> {
    if (!observationHasData(observation) || !this.hasMergeableCache(observation.sourceId)) return;
    const reports =
      this.listeners.size > 0 || this.byTarget.size > 0
        ? await this.observedReports(agentId, observation.sourceId)
        : (this.byAgent.get(agentId)?.reports ?? new Map<string, KnownReport>());
    for (const [id, report] of reports) {
      if (
        report.source.id === observation.sourceId &&
        this.sources.get(report.source.id) === report.source
      )
        this.mergeObservation(id, observation);
    }
  }

  private hasMergeableCache(sourceId: string): boolean {
    for (const [cacheKey, cached] of this.cache) {
      if (cached.entry.sourceId !== sourceId) continue;
      if (
        cached.entry.report.status === "available" ||
        (cached.entry.report.status === "error" &&
          (cached.entry.lastSuccessful !== undefined || this.successful.has(cacheKey)))
      ) {
        return true;
      }
    }
    return false;
  }

  private async observedReports(
    agentId: string,
    sourceId: string,
  ): Promise<Map<string, KnownReport>> {
    const listed = this.byAgent.get(agentId)?.reports;
    if (listed) return listed;
    const session = this.agents.usageSession(agentId);
    if (!session) {
      this.observedAgents.delete(agentId);
      return new Map();
    }
    let bySource = this.observedAgents.get(agentId);
    const observed = bySource?.get(sourceId);
    if (observed?.sessionKey === session.sessionKey) return observed.reports;
    const source = this.sources.get(sourceId);
    if (!source) return new Map();
    const reports = this.discoverSource(source, {
      scope: {
        kind: "session",
        provider: session.provider,
        model: session.model,
        env: session.env,
        launch: session.launch,
        offline: true,
      },
    });
    const entry = { sessionKey: session.sessionKey, reports };
    if (!bySource) {
      bySource = new Map();
      this.observedAgents.set(agentId, bySource);
    }
    bySource.set(sourceId, entry);
    try {
      const resolved = await reports;
      // Retry empty offline discovery results (e.g. rotated token before next online discovery)
      // instead of caching the miss for the rest of the agent session.
      if (resolved.size === 0 && bySource.get(sourceId) === entry) {
        bySource.delete(sourceId);
      }
      return resolved;
    } catch (error) {
      if (bySource.get(sourceId) === entry) bySource.delete(sourceId);
      throw error;
    }
  }

  private mergeObservation(id: string, observation: UsageObservation): void {
    const now = this.now();
    for (const [cacheKey, rawCached] of this.cache) {
      if (rawCached.entry.id !== id) continue;
      const cached = this.promoteCachedIfGraceElapsed(cacheKey, rawCached, now);
      const { entry } = cached;
      if (entry.report.status === "available") {
        const report = mergeObservedReport(entry.report, observation);
        if (!report) continue;
        const at = new Date(now).toISOString();
        const next: UsageReportEntry = { ...entry, fetchedAt: at, successfulAt: at, report };
        this.cache.set(cacheKey, { ...cached, entry: next });
        this.successful.set(cacheKey, { fetchedAt: at, report });
        this.announce(next);
      } else if (entry.report.status === "error") {
        const prior = entry.lastSuccessful ?? this.successful.get(cacheKey);
        if (!prior) continue;
        const report = mergeObservedReport(prior.report, observation);
        if (!report) continue;
        const at = new Date(now).toISOString();
        const lastSuccessful = { fetchedAt: at, report };
        const next: UsageReportEntry = { ...entry, fetchedAt: at, lastSuccessful };
        this.cache.set(cacheKey, { ...cached, entry: next });
        this.successful.set(cacheKey, lastSuccessful);
        if (!this.hasHealthyCacheForId(id, cacheKey)) this.announce(next);
      }
    }
  }

  private hasHealthyCacheForId(id: string, excludeCacheKey: string): boolean {
    for (const [key, cached] of this.cache) {
      if (key === excludeCacheKey || cached.entry.id !== id) continue;
      if (cached.entry.report.status === "available" && !cached.entry.refreshDeferred) {
        return true;
      }
    }
    return false;
  }

  private promoteCachedIfGraceElapsed(
    cacheKey: string,
    cached: CachedReport,
    now: number,
  ): CachedReport {
    if (this.pending.has(cacheKey)) return cached;
    if (cached.entry.report.status !== "available" || !cached.entry.refreshDeferred) return cached;
    const activeBackoff = this.backoff.get(cacheKey);
    if (!activeBackoff || now < activeBackoff.startedAt + TRANSIENT_BACKOFF_GRACE_MS) return cached;
    this.clearBackoffTimer(cacheKey);
    const { refreshDeferred: _deferred, successfulAt: _successfulAt, ...base } = cached.entry;
    const promoted: UsageReportEntry = {
      ...base,
      fetchedAt: new Date(now).toISOString(),
      ...activeBackoff.outcome,
      lastSuccessful: this.successful.get(cacheKey),
    };
    const nextCached = { at: now, staleAt: activeBackoff.retryAt, entry: promoted };
    this.cache.set(cacheKey, nextCached);
    return nextCached;
  }

  private clearBackoffTimer(cacheKey: string): void {
    const timer = this.backoffTimers.get(cacheKey);
    if (!timer) return;
    clearTimeout(timer);
    this.backoffTimers.delete(cacheKey);
  }

  private clearPrefixedBackoffTimers(prefix: string): void {
    for (const key of this.backoffTimers.keys()) {
      if (key.startsWith(prefix)) this.clearBackoffTimer(key);
    }
  }

  private syncBackoffTimer(cacheKey: string, entry: UsageReportEntry): void {
    this.clearBackoffTimer(cacheKey);
    if (entry.report.status !== "available" || !entry.refreshDeferred) return;
    const activeBackoff = this.backoff.get(cacheKey);
    if (!activeBackoff) return;
    const graceExpiresAt = activeBackoff.startedAt + TRANSIENT_BACKOFF_GRACE_MS;
    const delay = Math.max(0, graceExpiresAt - this.now());
    const timer = setTimeout(() => {
      this.backoffTimers.delete(cacheKey);
      if (this.pending.has(cacheKey)) return;
      const cached = this.cache.get(cacheKey);
      if (!cached) return;
      const now = this.now();
      const updated = this.promoteCachedIfGraceElapsed(cacheKey, cached, now);
      if (updated !== cached && !this.hasHealthyCacheForId(updated.entry.id, cacheKey)) {
        this.announce(updated.entry);
      }
    }, delay);
    timer.unref?.();
    this.backoffTimers.set(cacheKey, timer);
  }

  // Names stay out of the cache: a rename must not wait for the next fetch.
  private attribute(entry: UsageReportEntry): UsageReportEntry {
    const providerInstances = this.defaults.get(entry.id)?.providerInstances;
    return providerInstances ? { ...entry, providerInstances } : entry;
  }

  private present(entry: UsageReportEntry, known: KnownReport): UsageReportEntry {
    return this.attribute(
      presentReport({ entry, known, refresh: this.refreshPolicy(entry.id, known) }),
    );
  }

  private announce(entry: UsageReportEntry): void {
    const attributed = this.attribute(entry);
    for (const listener of this.listeners) {
      try {
        listener(attributed);
      } catch (error) {
        this.logger.warn({ err: error }, "Usage report listener failed");
      }
    }
  }

  async listReports(options: ListUsageReportsOptions = {}): Promise<UsageReportEntry[]> {
    if (options.agentId !== undefined && options.reportIds !== undefined)
      throw new Error("agentId and reportIds cannot be combined");
    this.pruneAgents();
    const checkProvider =
      options.agentId === undefined
        ? this.createProviderActivityChecker(options.forceRefresh)
        : undefined;
    if (options.reportIds !== undefined) {
      const reports = new Map(this.known);
      for (const target of this.byTarget.values()) {
        for (const [id, report] of target.reports) {
          if (!reports.has(id)) reports.set(id, report);
        }
      }
      return this.fetchReportEntries(
        [...new Set(options.reportIds)],
        reports,
        options,
        checkProvider,
      );
    }
    if (options.agentId !== undefined) {
      if (!this.agents.hasAgent(options.agentId))
        throw new Error(`Unknown agent: ${options.agentId}`);
      return this.listAgentReports(options.agentId, options);
    }
    return this.listHostReports(options, checkProvider);
  }

  private fetchReportEntries(
    ids: readonly string[],
    reports: ReadonlyMap<string, KnownReport>,
    options: ListUsageReportsOptions,
    checkProvider: ((provider: string) => Promise<boolean>) | undefined,
    discoveredReports?: ReadonlyMap<string, UsageReport>,
  ): Promise<UsageReportEntry[]> {
    return Promise.all(
      ids.flatMap((id) => {
        const known = reports.get(id);
        if (!known) return [];
        // Resolve each report's provider hint alongside its fetch so a slow provider probe
        // never blocks unrelated reports from fetching or streaming.
        return [
          Promise.all([
            this.fetchId(id, known, options.forceRefresh, discoveredReports),
            this.resolveDefaultEnabled(known, checkProvider),
          ]).then(([entry, defaultEnabled]) => {
            const presented = this.present(entry, known);
            const stamped =
              defaultEnabled === false ? { ...presented, defaultEnabled: false } : presented;
            options.onReport?.(stamped);
            return stamped;
          }),
        ];
      }),
    );
  }

  private async listAgentReports(
    agentId: string,
    options: ListUsageReportsOptions,
  ): Promise<UsageReportEntry[]> {
    const session = this.agents.usageSession(agentId);
    if (!session) {
      this.byAgent.delete(agentId);
      this.mergeKnown();
      return [];
    }
    await this.ensureHostRefresh();
    const existing = this.byAgent.get(agentId);
    const previous =
      existing?.sessionIdentity === agentSessionIdentity(session) ? existing.reports : undefined;
    const sources = [...this.sources.values()];
    const perSource = await Promise.all(
      sources.map(async (source) => {
        const discoveredReports = new Map<string, UsageReport>();
        const reports = await this.discoverSource(source, {
          scope: {
            kind: "session",
            provider: session.provider,
            model: session.model,
            env: session.env,
            launch: session.launch,
          },
          forceRefresh: options.forceRefresh,
          previous,
          discoveredReports,
        });
        if (this.sources.get(source.id) !== source || !this.sessionMatches(agentId, session)) {
          return [];
        }
        this.writeAgentSourceReports(agentId, session, source.id, reports);
        this.mergeSourceKnown(source.id);
        return this.fetchReportEntries(
          [...reports.keys()],
          reports,
          options,
          undefined,
          discoveredReports,
        );
      }),
    );
    if (!this.sessionMatches(agentId, session)) {
      this.clearStaleAgentSession(agentId, session);
      this.mergeKnown();
      return [];
    }
    this.mergeKnown();
    return perSource.flat();
  }

  private async listHostReports(
    options: ListUsageReportsOptions,
    checkProvider: ((provider: string) => Promise<boolean>) | undefined,
  ): Promise<UsageReportEntry[]> {
    const sources = [...this.sources.values()];
    const epochs = new Map(sources.map(({ id }) => [id, this.discoveryEpoch(id)]));
    const { activeScopeKeys, scopesBySource, hostProviders } =
      await this.resolveHostScopes(sources);
    const previousScopes = new Map(this.defaultsByScope);
    const activeAgents: Array<{
      agentId: string;
      session: AgentUsageSession;
      previous: Map<string, KnownReport> | undefined;
    }> = [];
    for (const agentId of this.byAgent.keys()) {
      const session = this.agents.usageSession(agentId);
      if (!session) {
        this.byAgent.delete(agentId);
        continue;
      }
      const existing = this.byAgent.get(agentId);
      const previous =
        existing?.sessionIdentity === agentSessionIdentity(session) ? existing.reports : undefined;
      activeAgents.push({ agentId, session, previous });
    }

    // Start discovery in scope order (preserving dispatch ordering across sources) while
    // settling and streaming each source independently so a slow or hung CLI source
    // never delays already-discovered reports from other sources.
    const scopeTasksBySource = new Map<
      string,
      Array<Promise<{ key: string; scope: HostScope; reports: Map<string, KnownReport> }>>
    >();
    const agentTasksBySource = new Map<
      string,
      Array<
        Promise<{
          agentId: string;
          session: AgentUsageSession;
          reports: Map<string, KnownReport>;
        }>
      >
    >();
    const discoveredBySource = new Map<string, Map<string, UsageReport>>();
    for (const source of sources) {
      scopeTasksBySource.set(source.id, []);
      agentTasksBySource.set(source.id, []);
      discoveredBySource.set(source.id, new Map());
    }
    for (const source of sources) {
      const discoveredReports = discoveredBySource.get(source.id)!;
      const sourceScopes = scopesBySource.get(source.id)!;
      for (const [key, entry] of sourceScopes) {
        scopeTasksBySource.get(source.id)!.push(
          this.discoverSource(source, {
            ...entry,
            forceRefresh: options.forceRefresh,
            previous: previousScopes.get(key),
            discoveredReports,
          }).then((reports) => ({ key, scope: entry.scope, reports })),
        );
      }
    }
    for (const { agentId, session, previous } of activeAgents) {
      for (const source of sources) {
        const discoveredReports = discoveredBySource.get(source.id)!;
        agentTasksBySource.get(source.id)!.push(
          this.discoverSource(source, {
            scope: {
              kind: "session",
              provider: session.provider,
              model: session.model,
              env: session.env,
              launch: session.launch,
            },
            forceRefresh: options.forceRefresh,
            previous,
            discoveredReports,
          }).then((reports) => ({ agentId, session, reports })),
        );
      }
    }

    const perSource = await Promise.all(
      sources.map(async (source) => {
        const discoveredReports = discoveredBySource.get(source.id)!;
        const sourceScopeKeys = scopesBySource.get(source.id)!;
        const [scopeResults, agentResults] = await Promise.all([
          Promise.all(scopeTasksBySource.get(source.id)!),
          Promise.all(agentTasksBySource.get(source.id)!),
        ]);
        if (this.sources.get(source.id) !== source) return [];

        const prefix = `${source.id}:`;
        const sourceDefaults = new Map<string, KnownReport>();
        for (const { key, scope, reports: discovered } of scopeResults) {
          const reports = nameProviders({ reports: discovered, scope, hostProviders });
          let stored = this.defaultsByScope.get(key);
          if (!stored) {
            stored = new Map();
            this.defaultsByScope.set(key, stored);
          }
          replacePrefixed(stored, prefix, reports);
          mergeReports({ into: sourceDefaults, reports });
        }
        for (const [key, stored] of this.defaultsByScope) {
          if (!sourceScopeKeys.has(key)) deletePrefixed(stored, prefix);
        }
        replacePrefixed(this.defaults, prefix, sourceDefaults);
        this.setHostRefresh(source, epochs.get(source.id)!, sourceDefaults);

        for (const { agentId, session, reports } of agentResults) {
          if (!this.sessionMatches(agentId, session)) continue;
          this.writeAgentSourceReports(agentId, session, source.id, reports);
        }

        const sourceKnown = this.mergeSourceKnown(source.id);
        return this.fetchReportEntries(
          [...sourceKnown.keys()],
          sourceKnown,
          options,
          checkProvider,
          discoveredReports,
        );
      }),
    );

    for (const key of previousScopes.keys()) {
      if (!activeScopeKeys.has(key)) this.defaultsByScope.delete(key);
    }
    const defaults = new Map<string, KnownReport>();
    for (const key of activeScopeKeys) {
      const scoped = this.defaultsByScope.get(key);
      if (scoped) mergeReports({ into: defaults, reports: scoped });
    }
    this.defaults = defaults;
    for (const { agentId, session } of activeAgents) {
      if (!this.sessionMatches(agentId, session)) {
        this.clearStaleAgentSession(agentId, session);
      }
    }
    this.mergeKnown();
    return perSource.flat();
  }

  /** Resolve launch scopes without adding their accounts to the host usage list. */
  async resolveTargetReports(
    scopes: readonly (
      | Extract<UsageScope, { kind: "session" }>
      | null
      | Promise<Extract<UsageScope, { kind: "session" }> | null>
    )[],
    { maxWaitMs }: { maxWaitMs: number },
  ): Promise<TargetUsageReport[][]> {
    const result: TargetUsageReport[][] = scopes.map(() => []);
    const tasks = new Map<string, Promise<TargetUsageReport[]>>();
    const keys: (string | undefined)[] = scopes.map(() => undefined);
    const latest = new Map<string, TargetUsageReport[]>();
    const work = scopes.map(async (input, index) => {
      const scope = await input;
      if (!scope) return;
      const key = canonicalJson(scope);
      keys[index] = key;
      let task = tasks.get(key);
      if (!task) {
        task = this.resolveScopeReports(key, scope, (reports) => {
          latest.set(key, reports);
          for (const [i, candidate] of keys.entries()) {
            if (candidate === key) result[i] = reports;
          }
        });
        tasks.set(key, task);
      }
      result[index] = latest.get(key) ?? [];
      result[index] = await task;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = Promise.all(work).then(() => {
      this.pruneTargets(new Set(keys.filter((key) => key !== undefined)));
      return undefined;
    });
    await Promise.race([
      finished,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, maxWaitMs));
      }),
    ]);
    clearTimeout(timer);
    const best = new Map<string, TargetUsageReport>();
    for (const reports of result)
      for (const report of reports) {
        const previous = best.get(report.id);
        if (!previous || compareTargetReports(report, previous) > 0) best.set(report.id, report);
      }
    return result.map((reports) => reports.map((report) => best.get(report.id)!));
  }

  private async resolveScopeReports(
    key: string,
    scope: Extract<UsageScope, { kind: "session" }>,
    publish: (reports: TargetUsageReport[]) => void,
  ): Promise<TargetUsageReport[]> {
    await this.ensureHostRefresh();
    let target = this.byTarget.get(key);
    if (!target) {
      target = {
        at: Number.NEGATIVE_INFINITY,
        usedAt: this.now(),
        reports: new Map(),
        listeners: new Set(),
      };
      this.byTarget.set(key, target);
    }
    target.usedAt = this.now();
    const current = target;
    const hadReports = current.reports.size > 0;
    let output: TargetUsageReport[] = [];
    const pending = new Map<string, Promise<void>>();
    const update = (discoveredReports?: ReadonlyMap<string, UsageReport>) => {
      output = [];
      for (const [id, known] of current.reports) {
        if (this.sources.get(known.source.id) !== known.source) continue;
        const cacheKey = this.resultKey(id, known);
        const policy = this.refreshPolicy(id, known);
        const rawExact = this.cache.get(cacheKey);
        const exact = rawExact
          ? this.promoteCachedIfGraceElapsed(cacheKey, rawExact, this.now())
          : undefined;
        const shared = [...this.cache.values()].find(
          (cached) =>
            cached.entry.id === id &&
            cached.entry.report.status === "available" &&
            this.isFresh(cached, policy),
        );
        const cached = exact && this.isFresh(exact, policy) ? exact : (shared ?? exact);
        const fresh = cached && this.isFresh(cached, policy);
        if (cached)
          output.push({
            id,
            status: "ready",
            entry: this.present(cached.entry, known),
            stale: !fresh,
          });
        else if (policy === "manual") {
          const entry = this.notFetched(id, known);
          this.writeCache(cacheKey, entry, known.source);
          output.push({
            id,
            status: "ready",
            entry: this.present(entry, known),
            stale: false,
          });
        } else
          output.push({
            id,
            status: "pending",
            sourceId: known.source.id,
            sourceLabel: known.source.label,
            account: known.label,
          });
        if (!fresh && policy !== "manual" && !pending.has(cacheKey)) {
          const request = this.fetchId(id, known, false, discoveredReports).then((entry) => {
            const position = output.findIndex((report) => report.id === id);
            if (position >= 0) {
              output[position] = {
                id,
                status: "ready",
                entry: this.present(entry, known),
                stale: false,
              };
              publish(output.slice());
            }
            return undefined;
          });
          pending.set(cacheKey, request);
        }
      }
      publish(output.slice());
    };
    current.listeners.add(update);
    let detached = false;
    try {
      let discovery = this.targetDiscovery.get(key);
      if (!discovery && this.now() - current.at >= 60_000) {
        discovery = this.discover({
          scope,
          previous: new Map(current.reports),
          onSource: (source, reports, sourceReports) => {
            if (this.byTarget.get(key) !== current || this.sources.get(source.id) !== source)
              return;
            deletePrefixed(current.reports, `${source.id}:`);
            for (const [id, report] of reports) current.reports.set(id, report);
            for (const listener of current.listeners) listener(sourceReports);
          },
        }).then((reports) => {
          if (this.targetDiscovery.get(key) === discovery) {
            current.at = this.now();
            this.targetDiscovery.delete(key);
          }
          return reports;
        });
        this.targetDiscovery.set(key, discovery);
      }
      update();
      if (discovery && hadReports) {
        detached = true;
        void discovery
          .then(() => Promise.all(pending.values()))
          .catch((err) => this.logger.warn({ err }, "Target usage discovery failed"))
          .finally(() => current.listeners.delete(update));
        await Promise.all(pending.values());
        return output;
      }
      if (discovery) await discovery;
      await Promise.all(pending.values());
      return output;
    } finally {
      if (!detached) current.listeners.delete(update);
    }
  }

  private pruneTargets(currentKeys: ReadonlySet<string>): void {
    let removed = false;
    for (const [key, target] of this.byTarget) {
      if (
        currentKeys.has(key) ||
        this.now() - target.usedAt < this.ttlMs ||
        this.targetDiscovery.has(key)
      )
        continue;
      if ([...target.reports].some(([id, report]) => this.pending.has(this.resultKey(id, report))))
        continue;
      this.byTarget.delete(key);
      removed = true;
    }
    if (removed) this.mergeKnown();
  }

  private async resolveHostScopes(sources: readonly UsageSource[]): Promise<{
    activeScopeKeys: Set<string>;
    scopesBySource: Map<string, Map<string, HostDiscoverOptions>>;
    hostProviders: readonly HostUsageProvider[];
  }> {
    // A configured provider's own locator env can name a login the daemon's default env doesn't,
    // so discover it before any of its agents run. The host's global logins come first in each
    // account's fallback order. Configured-provider scopes are dispatched ONLY to sources whose
    // declared `providers` includes that provider's base ID and carry ONLY OS base keys plus that
    // source's declared `locatorEnvKeys`, except owning sources (`source.provider === provider`)
    // which also receive the provider's resolved launch and its instance settings.
    const globalKey = canonicalJson({ scope: { kind: "global" } });
    const activeScopeKeys = new Set<string>([globalKey]);
    const scopesBySource = new Map<string, Map<string, HostDiscoverOptions>>();
    for (const source of sources) {
      scopesBySource.set(
        source.id,
        new Map<string, HostDiscoverOptions>([[globalKey, { scope: { kind: "global" } }]]),
      );
    }

    const { environments = [], hostProviders = [] } = (await this.agents.usageProviders?.()) ?? {};
    for (const providerEnv of environments) {
      for (const source of sources) {
        const isOwner = source.provider === providerEnv.provider;
        const matchesProviders = Boolean(source.providers?.includes(providerEnv.provider));
        if (!isOwner && !matchesProviders) continue;

        const sanitizedEnv = selectProviderUsageEnv({
          env: providerEnv.env,
          configuredEnvKeys: providerEnv.configuredEnvKeys,
          locatorEnvKeys: source.locatorEnvKeys,
        });

        const instance = {
          id: providerEnv.id,
          label: providerEnv.label,
          ...(providerEnv.managedDirPath ? { dir: providerEnv.managedDirPath } : {}),
          ...(isOwner && providerEnv.settings ? { settings: providerEnv.settings } : {}),
        };
        const launch = isOwner ? providerEnv.launch : undefined;
        if (!launch && !sanitizedEnv) continue;
        const scope: Extract<UsageScope, { kind: "session" }> = {
          kind: "session",
          provider: providerEnv.provider,
          env: sanitizedEnv ?? {},
          ...(launch
            ? { launch: { command: launch.command, args: launch.args, env: providerEnv.env } }
            : {}),
        };

        // Keyed by the instance, not its label or settings: an edit keeps what the scope found last
        // time, and two instances with the same settings are still two providers.
        const key = canonicalJson({
          scope,
          instanceId: providerEnv.id,
          ...(isOwner ? { ownerProvider: providerEnv.provider } : { sourceId: source.id }),
        });
        activeScopeKeys.add(key);
        scopesBySource.get(source.id)!.set(key, {
          scope: { ...scope, instance },
          harness: providerEnv.label,
        });
      }
    }

    return { activeScopeKeys, scopesBySource, hostProviders };
  }

  private hintedProviders(known: KnownReport): string[] {
    const fromLogins = [
      ...new Set(known.logins.flatMap((login) => (login.provider ? [login.provider] : []))),
    ];
    if (fromLogins.length > 0) return fromLogins;
    return known.source.providers ? [...new Set(known.source.providers)] : [];
  }

  private createProviderActivityChecker(
    forceRefresh?: boolean,
  ): ((provider: string) => Promise<boolean>) | undefined {
    const isProviderActive = this.agents.isProviderActive;
    if (!isProviderActive) return undefined;
    const checks = new Map<string, Promise<boolean>>();
    return (provider: string) => {
      const existing = checks.get(provider);
      if (existing) return existing;
      const check = isProviderActive(provider, { forceRefresh }).catch((error) => {
        this.logger.warn({ provider, err: error }, "Usage provider availability hint failed");
        return true;
      });
      checks.set(provider, check);
      return check;
    };
  }

  private async resolveDefaultEnabled(
    known: KnownReport,
    checkProvider: ((provider: string) => Promise<boolean>) | undefined,
  ): Promise<boolean | undefined> {
    if (!checkProvider) return undefined;
    const hinted = this.hintedProviders(known);
    if (hinted.length === 0) return undefined;
    return (await anyTrue(hinted.map(checkProvider))) ? undefined : false;
  }

  private pruneAgents(): void {
    for (const id of this.byAgent.keys()) {
      if (!this.agents.hasAgent(id)) this.byAgent.delete(id);
    }
    for (const id of this.observedAgents.keys()) {
      if (!this.agents.hasAgent(id)) this.observedAgents.delete(id);
    }
    this.mergeKnown();
  }

  private sessionMatches(agentId: string, session: AgentUsageSession): boolean {
    const current = this.agents.usageSession(agentId);
    return (
      current?.sessionKey === session.sessionKey &&
      current.provider === session.provider &&
      current.model === session.model
    );
  }

  private writeAgentSourceReports(
    agentId: string,
    session: AgentUsageSession,
    sourceId: string,
    reports: ReadonlyMap<string, KnownReport>,
  ): void {
    const identity = agentSessionIdentity(session);
    let entry = this.byAgent.get(agentId);
    if (!entry || entry.sessionIdentity !== identity) {
      entry = { sessionIdentity: identity, reports: new Map() };
      this.byAgent.set(agentId, entry);
    }
    replacePrefixed(entry.reports, `${sourceId}:`, reports);
  }

  private clearStaleAgentSession(agentId: string, session: AgentUsageSession): void {
    const entry = this.byAgent.get(agentId);
    if (entry?.sessionIdentity === agentSessionIdentity(session)) {
      this.byAgent.delete(agentId);
    }
  }

  private mergeSourceKnown(sourceId: string): Map<string, KnownReport> {
    const prefix = `${sourceId}:`;
    const merged = new Map<string, KnownReport>();
    for (const reports of [
      this.defaults,
      ...[...this.byAgent.values()].map((agent) => agent.reports),
    ]) {
      mergeReports({
        into: merged,
        reports: [...reports].filter(
          ([id, report]) => id.startsWith(prefix) && this.sources.get(sourceId) === report.source,
        ),
      });
    }
    replacePrefixed(this.known, prefix, merged);
    return merged;
  }

  private mergeKnown(): void {
    this.known.clear();
    for (const reports of [
      this.defaults,
      ...[...this.byAgent.values()].map((agent) => agent.reports),
    ]) {
      mergeReports({
        into: this.known,
        reports: [...reports].filter(
          ([, report]) => this.sources.get(report.source.id) === report.source,
        ),
      });
    }
    // Fetch freshness expires independently of successful snapshots. Retain only live identities.
    const active = this.activeCacheKeys();
    for (const key of this.successful.keys()) if (!active.has(key)) this.successful.delete(key);
    for (const key of this.cache.keys()) if (!active.has(key)) this.cache.delete(key);
    for (const key of this.failures.keys()) if (!active.has(key)) this.failures.delete(key);
    for (const key of this.backoff.keys()) {
      if (!active.has(key)) {
        this.backoff.delete(key);
        this.clearBackoffTimer(key);
      }
    }
  }

  private activeCacheKeys(): Set<string> {
    return new Set(
      [
        this.known,
        this.defaults,
        ...[...this.byAgent.values()].map((agent) => agent.reports),
        ...[...this.byTarget.values()].map((target) => target.reports),
      ].flatMap((reports) => [...reports].map(([id, report]) => this.resultKey(id, report))),
    );
  }

  private preserveFailedDiscovery(
    source: UsageSource,
    previous: ReadonlyMap<string, KnownReport>,
    errorMessage: string,
    sourceReports: Map<string, UsageReport>,
    discoveredReports?: Map<string, UsageReport>,
  ): Map<string, KnownReport> {
    const preserved = new Map<string, KnownReport>();
    for (const [id, report] of previous) {
      if (report.source !== source) continue;
      preserved.set(id, report);
      // Sources whose discovery already executes the quota command should not immediately
      // run the same failing/stalled command a second time during the fetch stage.
      if (this.discoveryReportedSources.has(source.id)) {
        const failed: UsageReport = { status: "error", error: errorMessage };
        for (const login of report.logins) {
          const reportKey = loginReportKey(source.id, login.input);
          sourceReports.set(reportKey, failed);
          discoveredReports?.set(reportKey, failed);
        }
      }
    }
    return preserved;
  }

  private async resolveDiscoveredAccounts(
    source: UsageSource,
    sourceScope: UsageScope,
    forceRefresh: boolean,
  ): Promise<DiscoveredAccount[]> {
    const sourceEpoch = this.discoveryEpochBySource.get(source.id) ?? 0;
    const baseKey = `${source.id}\0${stableJsonStringify(sourceScope)}`;
    const cacheKey = `${baseKey}\0${sourceEpoch}`;
    const now = this.now();

    if (!forceRefresh && this.discoveryTtlMs > 0) {
      const cached = this.discoveryCache.get(cacheKey);
      if (cached && cached.epoch === sourceEpoch && now < cached.expiresAtMs) {
        return cached.accounts;
      }
      const existing = this.discoveryInFlight.get(baseKey);
      if (existing && existing.epoch === sourceEpoch) {
        return existing.promise;
      }
    } else if (forceRefresh) {
      this.discoveryCache.delete(cacheKey);
      const existing = this.discoveryInFlight.get(baseKey);
      if (existing && existing.epoch === sourceEpoch && existing.forced) {
        return existing.promise;
      }
      this.discoveryKeyEpoch.set(baseKey, (this.discoveryKeyEpoch.get(baseKey) ?? 0) + 1);
      this.discoveryInFlight.delete(baseKey);
    } else {
      const existing = this.discoveryInFlight.get(baseKey);
      if (existing && existing.epoch === sourceEpoch) {
        return existing.promise;
      }
    }

    const keyEpoch = this.discoveryKeyEpoch.get(baseKey) ?? 0;
    const pending = Promise.resolve(source.discover(sourceScope))
      .then((rawAccounts) => {
        const accounts = DiscoveredAccountsSchema.parse(rawAccounts);
        if (
          this.discoveryTtlMs > 0 &&
          (this.discoveryEpochBySource.get(source.id) ?? 0) === sourceEpoch &&
          (this.discoveryKeyEpoch.get(baseKey) ?? 0) === keyEpoch &&
          this.sources.get(source.id) === source
        ) {
          if (
            !this.discoveryCache.has(cacheKey) &&
            this.discoveryCache.size >= DISCOVERY_CACHE_MAX
          ) {
            const oldestKey = this.discoveryCache.keys().next().value;
            if (oldestKey !== undefined) {
              this.discoveryCache.delete(oldestKey);
            }
          }
          this.discoveryCache.set(cacheKey, {
            expiresAtMs: this.now() + this.discoveryTtlMs,
            epoch: sourceEpoch,
            accounts,
          });
        }
        return accounts;
      })
      .finally(() => {
        const current = this.discoveryInFlight.get(baseKey);
        if (current && current.promise === pending) {
          this.discoveryInFlight.delete(baseKey);
        }
      });

    this.discoveryInFlight.set(baseKey, {
      epoch: sourceEpoch,
      keyEpoch,
      forced: forceRefresh,
      promise: pending,
    });
    return pending;
  }

  /** Accounts discovered under the source's current epoch; a result that an invalidation overtook is dropped and discovery runs again. */
  private async discoverCurrentAccounts(
    source: UsageSource,
    sourceScope: UsageScope,
    forceRefresh: boolean,
  ): Promise<DiscoveredAccount[]> {
    for (;;) {
      const epochAtStart = this.cacheEpoch(source.id);
      const accounts = await this.resolveDiscoveredAccounts(source, sourceScope, forceRefresh);
      if (epochAtStart === this.cacheEpoch(source.id)) return accounts;
    }
  }

  private async discoverSource(
    source: UsageSource,
    {
      scope,
      forceRefresh = false,
      harness,
      previous = new Map(),
      discoveredReports,
      onSource,
    }: Pick<
      DiscoverOptions,
      "scope" | "forceRefresh" | "harness" | "previous" | "discoveredReports" | "onSource"
    >,
  ): Promise<Map<string, KnownReport>> {
    const reports = new Map<string, KnownReport>();
    const sourceReports = new Map<string, UsageReport>();
    const sourceScope =
      scope.kind === "session" && scope.launch && source.provider !== scope.provider
        ? withoutLaunch(scope)
        : scope;
    try {
      const accounts = await this.discoverCurrentAccounts(source, sourceScope, forceRefresh);
      for (const account of accounts) {
        const id = `${source.id}:${account.key}`;
        const known = reports.get(id);
        // COMPAT(usageLoginHarness): added in v0.11.0, remove after 2027-04-05 once plugin floor >= v0.11.0.
        const login: Login = {
          input: account.input,
          harness: harness ?? account.harness ?? source.label,
          ...(account.provider ? { provider: account.provider } : {}),
        };
        if (account.report !== undefined) {
          this.discoveryReportedSources.add(source.id);
          const reportKey = loginReportKey(source.id, account.input);
          sourceReports.set(reportKey, account.report);
          discoveredReports?.set(reportKey, account.report);
        }
        if (known) {
          if (!known.logins.some((existing) => sameLogin(existing, login)))
            known.logins.push(login);
          known.refresh = combineRefresh(known.refresh, account.refresh);
        } else
          reports.set(id, {
            source,
            logins: [login],
            label: account.label,
            refresh: account.refresh,
          });
      }
    } catch (error) {
      this.logger.warn({ sourceId: source.id, err: error }, "Usage source discovery failed");
      const message = error instanceof Error ? error.message : String(error);
      // A failed store read does not confirm removal. Agent session discovery has no previous
      // mapping because a resumed agent may use a different launch environment.
      for (const [id, report] of this.preserveFailedDiscovery(
        source,
        previous,
        message,
        sourceReports,
        discoveredReports,
      )) {
        reports.set(id, report);
      }
    }
    onSource?.(source, reports, sourceReports);
    return reports;
  }

  private async discover({
    scope,
    previous = new Map(),
    discoveredReports,
    onSource,
  }: DiscoverOptions): Promise<Map<string, KnownReport>> {
    const targets = [...this.sources.values()];
    const discovered = await Promise.all(
      targets.map((source) =>
        this.discoverSource(source, { scope, previous, discoveredReports, onSource }),
      ),
    );
    const merged = new Map<string, KnownReport>();
    for (const reports of discovered) {
      for (const [id, report] of reports) merged.set(id, report);
    }
    return merged;
  }

  // COMPAT(providerUsageList): added in v0.1.98, remove after 2027-03-26.
  async listLegacyUsage(): Promise<{ fetchedAt: string; providers: ProviderUsage[] }> {
    const reports = await this.listReports();
    return {
      fetchedAt: reports.length
        ? reports.reduce(
            (oldest, entry) => (entry.fetchedAt < oldest ? entry.fetchedAt : oldest),
            reports[0]!.fetchedAt,
          )
        : new Date(this.now()).toISOString(),
      providers: reports.flatMap((entry) => {
        // COMPAT(providerUsageList): the legacy list has no status for a report nobody fetched.
        if (entry.report.status === "not_fetched") return [];
        return [
          {
            providerId: entry.sourceId,
            displayName: entry.account.label
              ? `${entry.sourceLabel} (${entry.account.label})`
              : entry.sourceLabel,
            status: entry.report.status,
            planLabel:
              entry.report.status === "available" ? (entry.report.planLabel ?? null) : null,
            windows: entry.report.status === "available" ? entry.report.windows : [],
            balances: entry.report.status === "available" ? (entry.report.balances ?? []) : [],
            details: entry.report.status === "available" ? (entry.report.details ?? []) : [],
            error: legacyError(entry.report, this.now()),
          },
        ];
      }),
    };
  }

  private fetchId(
    id: string,
    known: KnownReport,
    forceRefresh = false,
    discoveredReports?: ReadonlyMap<string, UsageReport>,
  ): Promise<UsageReportEntry> {
    const cacheKey = this.resultKey(id, known);
    const cached = this.cache.get(cacheKey);
    const policy = this.refreshPolicy(id, known);
    if (!forceRefresh && cached && this.isFresh(cached, policy))
      return Promise.resolve(cached.entry);
    const pending = this.pending.get(cacheKey);
    if (pending) return pending;
    if (!forceRefresh && policy === "manual") return Promise.resolve(this.notFetched(id, known));
    const activeBackoff = this.backoff.get(cacheKey);
    const nowMs = this.now();
    if (
      !forceRefresh &&
      activeBackoff &&
      nowMs < activeBackoff.retryAt &&
      nowMs >= activeBackoff.startedAt + TRANSIENT_BACKOFF_GRACE_MS
    ) {
      const promoted: UsageReportEntry = {
        id,
        sourceId: known.source.id,
        sourceLabel: known.source.label,
        icon: known.source.icon,
        account: { label: known.label },
        fetchedAt: new Date(nowMs).toISOString(),
        ...activeBackoff.outcome,
        lastSuccessful: this.successful.get(cacheKey),
      };
      if (
        this.sources.get(known.source.id) === known.source &&
        this.activeCacheKeys().has(cacheKey)
      ) {
        this.clearBackoffTimer(cacheKey);
        this.cache.set(cacheKey, { at: nowMs, staleAt: activeBackoff.retryAt, entry: promoted });
      }
      return Promise.resolve(promoted);
    }
    const epochAtStart = this.cacheEpoch(known.source.id);
    const request = (async () => {
      const fetchedAt = new Date(this.now()).toISOString();
      const outcome = await this.fetchWithFallback(known, discoveredReports);
      const completedMs = this.now();
      const completedAt = new Date(completedMs).toISOString();
      const scheduled =
        this.refreshPolicy(id, known) === "manual" ? null : scheduledBackoff(outcome, completedMs);
      const priorSuccessful = this.successful.get(cacheKey);
      const priorBackoff = this.backoff.get(cacheKey);
      const backoffStartedAt = scheduled ? (priorBackoff?.startedAt ?? completedMs) : undefined;
      const transient =
        scheduled !== null &&
        priorSuccessful !== undefined &&
        backoffStartedAt !== undefined &&
        completedMs - backoffStartedAt < TRANSIENT_BACKOFF_GRACE_MS;

      const entry: UsageReportEntry = transient
        ? {
            id,
            sourceId: known.source.id,
            sourceLabel: known.source.label,
            icon: known.source.icon,
            account: { label: known.label },
            fetchedAt,
            successfulAt: priorSuccessful.fetchedAt,
            refreshDeferred: {
              reason: scheduled.reason,
              retryAt: new Date(scheduled.retryAt).toISOString(),
            },
            report: priorSuccessful.report,
          }
        : {
            id,
            sourceId: known.source.id,
            sourceLabel: known.source.label,
            icon: known.source.icon,
            account: { label: known.label },
            fetchedAt,
            ...outcome,
          };
      if (!transient) {
        if (entry.report.status === "available") {
          entry.successfulAt = completedAt;
        } else {
          entry.lastSuccessful = priorSuccessful;
        }
      }
      if (
        epochAtStart === this.cacheEpoch(known.source.id) &&
        this.sources.get(known.source.id) === known.source &&
        this.activeCacheKeys().has(cacheKey)
      ) {
        if (!transient && entry.report.status === "available") {
          this.successful.set(cacheKey, {
            fetchedAt: completedAt,
            report: entry.report,
          });
        }
        if (scheduled && backoffStartedAt !== undefined) {
          this.backoff.set(cacheKey, {
            startedAt: backoffStartedAt,
            retryAt: scheduled.retryAt,
            outcome,
          });
        } else {
          this.backoff.delete(cacheKey);
        }
        if (outcome.report.status === "error")
          this.failures.set(cacheKey, (this.failures.get(cacheKey) ?? 0) + 1);
        else this.failures.delete(cacheKey);
        this.writeCache(cacheKey, entry, known.source);
      }
      return entry;
    })();
    this.pending.set(cacheKey, request);
    void request.finally(() => {
      if (this.pending.get(cacheKey) === request) this.pending.delete(cacheKey);
    });
    return request;
  }

  /** A manual account's report before the user first refreshes it. */
  private notFetched(id: string, known: KnownReport): UsageReportEntry {
    return {
      id,
      sourceId: known.source.id,
      sourceLabel: known.source.label,
      icon: known.source.icon,
      account: { label: known.label },
      fetchedAt: new Date(this.now()).toISOString(),
      report: { status: "not_fetched" },
    };
  }

  private sourceTtlMs(source: UsageSource): number {
    return source.cacheTtlMs !== undefined &&
      Number.isFinite(source.cacheTtlMs) &&
      source.cacheTtlMs > 0
      ? source.cacheTtlMs
      : this.ttlMs;
  }

  /**
   * How long until an automatic refresh is due: the source TTL, or a backoff from 30s after consecutive
   * errors, extended to an error's `retryAt`. A transiently deferred report re-evaluates at the
   * earlier of `retryAt` and the end of the 30-minute grace window so it promotes to `error`
   * without an extra vendor request. With several failed logins, the first one that may succeed
   * decides.
   */
  private freshFor(cacheKey: string, entry: UsageReportEntry, source: UsageSource): number {
    const ttlMs = this.sourceTtlMs(source);
    if (entry.report.status === "available" && entry.refreshDeferred) {
      const now = this.now();
      const activeBackoff = this.backoff.get(cacheKey);
      const retryAt = Date.parse(entry.refreshDeferred.retryAt);
      const graceExpiresAt = activeBackoff
        ? activeBackoff.startedAt + TRANSIENT_BACKOFF_GRACE_MS
        : retryAt;
      const nextCheck = Math.min(retryAt, graceExpiresAt);
      return Number.isFinite(nextCheck) ? Math.max(0, nextCheck - now) : ttlMs;
    }
    if (entry.report.status !== "error") return ttlMs;
    const failures = Math.max(1, this.failures.get(cacheKey) ?? 1);
    const backoff = Math.min(ttlMs, ERROR_RETRY_MS * 2 ** (failures - 1));
    const now = this.now();
    const reports = entry.loginErrors?.map((login) => login.report) ?? [entry.report];
    return Math.min(
      ...reports.map((report) => {
        if (report.status !== "error") return ttlMs;
        const retryAt = report.retryAt === undefined ? Number.NaN : Date.parse(report.retryAt);
        return Number.isNaN(retryAt) ? backoff : Math.max(backoff, retryAt - now);
      }),
    );
  }

  private writeCache(id: string, entry: UsageReportEntry, source: UsageSource): void {
    const at = this.now();
    this.cache.set(id, { at, staleAt: at + this.freshFor(id, entry, source), entry });
    this.syncBackoffTimer(id, entry);
  }

  private async fetchBeforeDeadline(source: UsageSource, input: unknown): Promise<UsageReport> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<UsageReport>((resolve) => {
      timer = setTimeout(
        () => resolve({ status: "error", error: "Usage fetch timed out" }),
        this.deadlineMs,
      );
    });
    try {
      return await Promise.race([this.fetchLogin(source, input), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchWithFallback(
    known: KnownReport,
    discoveredReports?: ReadonlyMap<string, UsageReport>,
  ): Promise<Pick<UsageReportEntry, "report" | "loginErrors">> {
    // Start each login within the same deadline window, then prefer discovery order.
    // Sequential deadlines can exceed the client's RPC timeout before all errors arrive.
    const attempts = known.logins.map((login) => {
      const discovered = discoveredReports?.get(loginReportKey(known.source.id, login.input));
      return discovered
        ? Promise.resolve(discovered)
        : this.fetchBeforeDeadline(known.source, login.input);
    });
    const loginErrors: NonNullable<UsageReportEntry["loginErrors"]> = [];
    for (const [index, login] of known.logins.entries()) {
      const report = await attempts[index]!;
      if (report.status === "available") return { report };
      loginErrors.push({ harness: login.harness, report });
    }
    // COMPAT(usageLoginErrors): added in v0.11.0, remove after 2027-04-05 once app floor >= v0.11.0.
    // Keep the final single report so older apps still parse and display failed accounts.
    return { report: loginErrors[loginErrors.length - 1]!.report, loginErrors };
  }

  private async fetchLogin(source: UsageSource, input: unknown): Promise<UsageReport> {
    try {
      return UsageReportSchema.parse(await source.fetch(input));
    } catch (error) {
      this.logger.warn({ sourceId: source.id, err: error }, "Usage fetch failed");
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
  }
}

function observationHasData(observation: UsageObservation): boolean {
  return (
    observation.windows.some((window) => window.usedPct != null) ||
    Boolean(observation.balances?.length) ||
    observation.planLabel !== undefined
  );
}

/**
 * Returns the earliest scheduled retry when every failed login returned a future `retryAt`.
 * Mixed outcomes (e.g. one rate-limited login and one HTTP 500 login) are not pure vendor
 * backoffs and keep normal error semantics.
 */
function scheduledBackoff(
  outcome: Pick<UsageReportEntry, "report" | "loginErrors">,
  now: number,
): { reason: string; retryAt: number } | null {
  if (outcome.report.status !== "error") return null;
  const reports = outcome.loginErrors?.map((login) => login.report) ?? [outcome.report];
  if (reports.length === 0) return null;
  let earliest = Number.POSITIVE_INFINITY;
  let reason = outcome.report.error;
  for (const report of reports) {
    if (report.status !== "error" || report.retryAt === undefined) return null;
    const at = Date.parse(report.retryAt);
    if (!Number.isFinite(at) || at <= now) return null;
    if (at < earliest) {
      earliest = at;
      reason = report.error;
    }
  }
  return Number.isFinite(earliest) ? { reason, retryAt: earliest } : null;
}

function compareTargetReports(a: TargetUsageReport, b: TargetUsageReport): number {
  const rank = (report: TargetUsageReport): number => {
    if (report.status === "pending") return 0;
    switch (report.entry.report.status) {
      case "available":
        return report.stale ? 4 : 5;
      case "error":
        return report.entry.lastSuccessful ? 3 : 1;
      case "unavailable":
        return 2;
      case "not_fetched":
        return 1;
    }
  };
  const difference = rank(a) - rank(b);
  if (difference) return difference;
  const timeA = a.status === "ready" ? (a.entry.successfulAt ?? a.entry.fetchedAt) : "";
  const timeB = b.status === "ready" ? (b.entry.successfulAt ?? b.entry.fetchedAt) : "";
  return timeA.localeCompare(timeB) || canonicalJson(a).localeCompare(canonicalJson(b));
}

// The legacy RPC has only an error string; the current app owns its own presentation.
// COMPAT(providerUsageList): added in v0.1.98, remove after 2027-03-26.
function legacyProblem(problem: UsageProblem, now: number): string {
  if (problem.kind === "no_quota") return problem.detail;
  const remedy = problem.refreshedBy
    ? `Run ${problem.refreshedBy} to refresh it.`
    : "Sign in again.";
  if (problem.kind === "rejected") return `Login rejected (HTTP ${problem.status}). ${remedy}`;
  const elapsed = Math.max(0, now - Date.parse(problem.expiresAt));
  let ago = "just now";
  if (elapsed >= 86_400_000) ago = `${Math.floor(elapsed / 86_400_000)}d ago`;
  else if (elapsed >= 3_600_000) ago = `${Math.floor(elapsed / 3_600_000)}h ago`;
  else if (elapsed >= 60_000) ago = `${Math.floor(elapsed / 60_000)}m ago`;
  return `Login expired ${ago}. ${remedy}`;
}

// COMPAT(providerUsageList): added in v0.1.98, remove after 2027-03-26.
function legacyError(report: UsageReport, now: number): string | null {
  if (report.status === "error") return report.error;
  if (report.status === "unavailable") return legacyProblem(report.problem, now);
  return null;
}

// An account found in several scopes is one report; its logins keep discovery order, once each.
function mergeReports({ into, reports }: MergeReportsOptions): void {
  for (const [id, report] of reports) {
    const known = into.get(id);
    if (!known) {
      into.set(id, { ...report, logins: [...report.logins] });
      continue;
    }
    if (!known.label && report.label) known.label = report.label;
    known.refresh = combineRefresh(known.refresh, report.refresh);
    if (report.providerInstances)
      known.providerInstances = unionInstances(
        known.providerInstances ?? [],
        report.providerInstances,
      );
    for (const login of report.logins) {
      const existing = known.logins.find((candidate) => sameLogin(candidate, login));
      if (!existing) {
        known.logins.push(login);
      } else if (!existing.provider && login.provider) {
        existing.provider = login.provider;
      }
    }
  }
}

function deletePrefixed(map: Map<string, unknown>, prefix: string): void {
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

function replacePrefixed<T>(
  map: Map<string, T>,
  prefix: string,
  entries: ReadonlyMap<string, T>,
): void {
  deletePrefixed(map, prefix);
  for (const [key, value] of entries) map.set(key, value);
}

/** The report with observed windows/balances/plan merged, or null when nothing matched. */
function mergeObservedReport(
  report: Extract<UsageReport, { status: "available" }>,
  observation: UsageObservation,
): Extract<UsageReport, { status: "available" }> | null {
  let matched = false;
  const windows = report.windows.map((window) => {
    const update = observation.windows.find((candidate) => candidate.id === window.id);
    if (!update || update.usedPct == null) return window;
    matched = true;
    const { runsOutAt: _runsOutAt, shortfallPct: _shortfallPct, ...rest } = window;
    return {
      ...rest,
      usedPct: update.usedPct,
      remainingPct: update.remainingPct ?? Math.max(0, 100 - update.usedPct),
      resetsAt: update.resetsAt ?? window.resetsAt ?? null,
      tone: update.tone ?? toneFromUsedPct(update.usedPct),
    };
  });
  let balances = report.balances;
  if (observation.balances?.length) {
    const next = [...(report.balances ?? [])];
    for (const update of observation.balances) {
      const idx = next.findIndex((existing) => existing.id === update.id);
      if (idx >= 0) next[idx] = update;
      else next.push(update);
      matched = true;
    }
    balances = next;
  }
  const planLabel = observation.planLabel ?? report.planLabel;
  if (!matched && (observation.planLabel === undefined || planLabel === report.planLabel)) {
    return null;
  }
  // The observation is newer than the fetch the report came from.
  const { observedAt: _observedAt, ...rest } = report;
  return {
    ...rest,
    ...(planLabel !== undefined ? { planLabel } : {}),
    windows,
    ...(balances !== undefined ? { balances } : {}),
  };
}

// Inputs are opaque JSON locators. Canonical equality deduplicates discovery across scopes.
// The harness only names a login, so the scope that finds it first decides what it is called.
function sameLogin(a: Login, b: Login): boolean {
  return canonicalJson(a.input) === canonicalJson(b.input);
}

function loginReportKey(sourceId: string, input: unknown): string {
  return `${sourceId}:${canonicalJson(input)}`;
}

function agentSessionIdentity(session: AgentUsageSession): string {
  return `${session.sessionKey}\0${session.provider}\0${session.model ?? ""}`;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested) =>
    nested !== null && typeof nested === "object" && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a.localeCompare(b)))
      : nested,
  );
}

/** The accounts' explicit choices only: a scope that made none defers to the others. */
function combineRefresh(
  a: RefreshPolicy | undefined,
  b: RefreshPolicy | undefined,
): RefreshPolicy | undefined {
  if (a === "automatic" || b === "automatic") return "automatic";
  return a ?? b;
}

function cacheIdentity(id: string, known: KnownReport): string {
  return `${id}:${createHash("sha256")
    .update(canonicalJson(known.logins.map((login) => login.input)))
    .digest("hex")}`;
}

// A configured scope's logins run its instance. The host's own logins run the unconfigured
// provider whose store holds them.
function nameProviders({
  reports,
  scope,
  hostProviders,
}: {
  reports: ReadonlyMap<string, KnownReport>;
  scope: HostScope;
  hostProviders: readonly HostUsageProvider[];
}): Map<string, KnownReport> {
  const named = new Map<string, KnownReport>();
  for (const [id, report] of reports) {
    const running =
      scope.kind === "session"
        ? [scope.instance]
        : hostProviders.filter((host) =>
            report.logins.some(
              (login) => (login.provider ?? report.source.provider) === host.provider,
            ),
          );
    // Replaces what an earlier listing left on a reused report, so a rename takes effect.
    const providerInstances = running.map(({ id: providerId, label }) => ({
      id: providerId,
      label,
    }));
    named.set(id, {
      ...report,
      providerInstances: providerInstances.length > 0 ? providerInstances : undefined,
    });
  }
  return named;
}

function unionInstances(
  known: readonly ProviderInstanceRef[],
  added: readonly ProviderInstanceRef[],
): ProviderInstanceRef[] {
  const byId = new Map(known.map((instance) => [instance.id, instance]));
  for (const instance of added) if (!byId.has(instance.id)) byId.set(instance.id, instance);
  return [...byId.values()];
}

// Labels describe the current discovery, while cached polls and history belong to login inputs.
function presentReport({ entry, known, refresh }: PresentReportOptions): UsageReportEntry {
  return {
    ...entry,
    sourceLabel: known.source.label,
    icon: known.source.icon,
    account: { label: known.label },
    ...(refresh === "manual" ? { refresh } : {}),
    ...(entry.loginErrors
      ? {
          // Errors are emitted only when every ordered login failed, so positions match inputs.
          loginErrors: entry.loginErrors.map((error, index) => ({
            ...error,
            harness: known.logins[index]?.harness ?? error.harness,
          })),
        }
      : {}),
  };
}

/** Resolves true as soon as any check resolves true, or false once every check resolves false. */
function anyTrue(checks: readonly Promise<boolean>[]): Promise<boolean> {
  if (checks.length === 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let remaining = checks.length;
    let settled = false;
    for (const check of checks) {
      void (async () => {
        const value = await check;
        if (settled) return;
        if (value) {
          settled = true;
          resolve(true);
          return;
        }
        remaining -= 1;
        if (remaining === 0) {
          settled = true;
          resolve(false);
        }
      })();
    }
  });
}
