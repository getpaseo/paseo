import { createHash } from "node:crypto";
import type { AgentUsageSession, ProviderUsageEnvironment } from "../../agent/agent-sdk-types.js";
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
  type ProviderUsage,
  type UsageReportEntry,
  type UsageProblem,
  type UsageReport,
} from "@getpaseo/protocol/messages";
import { selectProviderUsageEnv } from "./provider-env.js";

export interface UsageSource {
  id: string;
  label: string;
  icon?: string;
  /** Provider whose resolved launch this source owns and may receive during discovery. */
  provider?: string;
  /** Provider IDs associated with this source, used for default visibility and scoped host discovery. */
  providers?: readonly string[];
  /** "manual" fetches only on an explicit refresh; absent means "automatic". */
  refresh?: "automatic" | "manual";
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
  /** Enabled providers configured with usage-locator env vars for scoped host discovery. */
  providerEnvironments?(): ProviderUsageEnvironment[];
  resolveLaunch?(
    provider: string,
  ): Promise<import("@getpaseo/plugin/server/provider").ProviderLaunch | undefined>;
  /** Whether the provider (or a custom provider derived from it) is installed and enabled. */
  isProviderActive?(provider: string, options?: { forceRefresh?: boolean }): Promise<boolean>;
}

interface DiscoverOptions {
  scope: UsageScope;
  /** When set, dispatch ONLY to usage sources whose declared `providers` includes this ID. */
  matchProvider?: string;
  /** When set, dispatch ONLY to usage sources that own this provider (`source.provider`). */
  ownerProvider?: string;
  /** When true with `matchProvider`, skip sources that already received an `ownerProvider` scope. */
  excludeOwner?: boolean;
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

interface PresentReportOptions {
  entry: UsageReportEntry;
  known: KnownReport;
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
 * into the cached report of its account and announced to subscribers; it never fetches. A manual
 * source is fetched only by `forceRefresh`, and its result answers every other request until the
 * next one.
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
  private readonly cache = new Map<
    string,
    { at: number; staleAt: number; entry: UsageReportEntry }
  >();
  private readonly successful = new Map<string, NonNullable<UsageReportEntry["lastSuccessful"]>>();
  private readonly pending = new Map<string, Promise<UsageReportEntry>>();
  private readonly failures = new Map<string, number>();
  private readonly listeners = new Set<(entry: UsageReportEntry) => void>();
  // Agents whose account was resolved only to place an observation. Kept apart from `byAgent`,
  // which also decides the host list, so working does not add an agent's account to it.
  private readonly observedAgents = new Map<
    string,
    { sessionKey: string; reports: Promise<Map<string, KnownReport>> }
  >();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 300_000,
    private readonly logger: Pick<Logger, "warn"> = { warn: console.warn },
    private readonly agents: AgentUsageLookup = { hasAgent: () => false, usageSession: () => null },
    private readonly deadlineMs = 20_000,
    private readonly discoveryDeadlineMs = 5_000,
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
    deletePrefixed(this.defaults, prefix);
    for (const reports of this.defaultsByScope.values()) deletePrefixed(reports, prefix);
    for (const agent of this.byAgent.values()) deletePrefixed(agent.reports, prefix);
    deletePrefixed(this.known, prefix);
    deletePrefixed(this.cache, prefix);
    deletePrefixed(this.successful, prefix);
    deletePrefixed(this.pending, prefix);
    deletePrefixed(this.failures, prefix);
    this.observedAgents.clear();
    this.byTarget.clear();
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
    const reports =
      this.listeners.size > 0 || this.byTarget.size > 0
        ? await this.observedReports(agentId)
        : (this.byAgent.get(agentId)?.reports ?? new Map<string, KnownReport>());
    for (const [id, report] of reports) {
      if (
        report.source.id === observation.sourceId &&
        this.sources.get(report.source.id) === report.source
      )
        this.mergeObservation(id, observation);
    }
  }

  private async observedReports(agentId: string): Promise<Map<string, KnownReport>> {
    const listed = this.byAgent.get(agentId)?.reports;
    if (listed) return listed;
    const session = this.agents.usageSession(agentId);
    if (!session) {
      this.observedAgents.delete(agentId);
      return new Map();
    }
    const observed = this.observedAgents.get(agentId);
    if (observed?.sessionKey === session.sessionKey) return observed.reports;
    const reports = this.discover({
      scope: {
        kind: "session",
        provider: session.provider,
        model: session.model,
        env: session.env,
        launch: session.launch,
      },
    });
    this.observedAgents.set(agentId, { sessionKey: session.sessionKey, reports });
    return reports;
  }

  private mergeObservation(id: string, observation: UsageObservation): void {
    for (const [cacheKey, cached] of this.cache) {
      const { entry } = cached;
      if (entry.id !== id || entry.report.status !== "available") continue;
      const report = mergeObservedReport(entry.report, observation);
      if (!report) continue;
      const at = new Date(this.now()).toISOString();
      const next: UsageReportEntry = { ...entry, fetchedAt: at, successfulAt: at, report };
      this.cache.set(cacheKey, { ...cached, entry: next });
      this.successful.set(cacheKey, { fetchedAt: at, report });
      this.announce(next);
    }
  }

  private announce(entry: UsageReportEntry): void {
    for (const listener of this.listeners) {
      try {
        listener(entry);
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
            const presented = presentReport({ entry, known });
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
    const previous = this.byAgent.get(agentId)?.reports;
    const sources = [...this.sources.values()];
    const perSource = await Promise.all(
      sources.map(async (source) => {
        const discoveredReports = new Map<string, UsageReport>();
        const { reports, timedOut, background } = await this.discoverSourceWithDeadline(source, {
          scope: {
            kind: "session",
            provider: session.provider,
            model: session.model,
            env: session.env,
            launch: session.launch,
          },
          previous,
          discoveredReports,
        });
        if (timedOut && background) {
          void background
            .then(async (settled) => {
              if (
                this.sources.get(source.id) !== source ||
                !this.sessionMatches(agentId, session)
              ) {
                return undefined;
              }
              this.writeAgentSourceReports(agentId, session, source.id, settled.reports);
              this.mergeSourceKnown(source.id);
              await this.announceSettledSourceReports(
                settled.reports,
                options,
                undefined,
                settled.discoveredReports,
              );
              return undefined;
            })
            .catch((err) =>
              this.logger.warn({ err, sourceId: source.id }, "Background usage discovery failed"),
            );
        }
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
    const hostScopes = this.uniqueHostScopes();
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
      activeAgents.push({ agentId, session, previous: this.byAgent.get(agentId)?.reports });
    }

    // Start discovery in scope order (preserving dispatch ordering across sources) while
    // settling and streaming each source independently so a slow or hung CLI source
    // (e.g. a stalled OMP command) never delays already-discovered reports from other sources.
    const sources = [...this.sources.values()];
    type BoundedScopeTask = Promise<
      readonly [string, Awaited<ReturnType<UsageSourceRegistry["discoverSourceWithDeadline"]>>]
    >;
    type BoundedAgentTask = Promise<{
      agentId: string;
      session: AgentUsageSession;
      outcome: Awaited<ReturnType<UsageSourceRegistry["discoverSourceWithDeadline"]>>;
    }>;
    const scopeTasksBySource = new Map<string, BoundedScopeTask[]>();
    const agentTasksBySource = new Map<string, BoundedAgentTask[]>();
    const discoveredBySource = new Map<string, Map<string, UsageReport>>();
    for (const source of sources) {
      scopeTasksBySource.set(source.id, []);
      agentTasksBySource.set(source.id, []);
      discoveredBySource.set(source.id, new Map());
    }
    for (const [key, entry] of hostScopes) {
      for (const source of sources) {
        if (!this.matchesDiscoveryTarget(source, entry)) continue;
        const discoveredReports = discoveredBySource.get(source.id)!;
        scopeTasksBySource.get(source.id)!.push(
          this.discoverSourceWithDeadline(source, {
            ...entry,
            previous: previousScopes.get(key),
            discoveredReports,
          }).then((outcome) => [key, outcome] as const),
        );
      }
    }
    for (const { agentId, session, previous } of activeAgents) {
      for (const source of sources) {
        const discoveredReports = discoveredBySource.get(source.id)!;
        agentTasksBySource.get(source.id)!.push(
          this.discoverSourceWithDeadline(source, {
            scope: {
              kind: "session",
              provider: session.provider,
              model: session.model,
              env: session.env,
              launch: session.launch,
            },
            previous,
            discoveredReports,
          }).then((outcome) => ({ agentId, session, outcome })),
        );
      }
    }

    const perSource = await Promise.all(
      sources.map(async (source) => {
        const discoveredReports = discoveredBySource.get(source.id)!;
        const [scopeResults, agentResults] = await Promise.all([
          Promise.all(scopeTasksBySource.get(source.id)!),
          Promise.all(agentTasksBySource.get(source.id)!),
        ]);
        if (this.sources.get(source.id) !== source) return [];

        const prefix = `${source.id}:`;
        const sourceDefaults = new Map<string, KnownReport>();
        for (const [key, outcome] of scopeResults) {
          let stored = this.defaultsByScope.get(key);
          if (!stored) {
            stored = new Map();
            this.defaultsByScope.set(key, stored);
          }
          replacePrefixed(stored, prefix, outcome.reports);
          mergeReports({ into: sourceDefaults, reports: outcome.reports });
          if (outcome.timedOut && outcome.background) {
            this.attachBackgroundHostScope(source, key, outcome.background, options, checkProvider);
          }
        }
        for (const [key, stored] of this.defaultsByScope) {
          if (!hostScopes.has(key)) deletePrefixed(stored, prefix);
        }
        replacePrefixed(this.defaults, prefix, sourceDefaults);

        for (const { agentId, session, outcome } of agentResults) {
          if (outcome.timedOut && outcome.background) {
            void outcome.background
              .then(async (settled) => {
                if (
                  this.sources.get(source.id) !== source ||
                  !this.sessionMatches(agentId, session)
                ) {
                  return undefined;
                }
                this.writeAgentSourceReports(agentId, session, source.id, settled.reports);
                const known = this.mergeSourceKnown(source.id);
                await this.announceSettledSourceReports(
                  known,
                  options,
                  checkProvider,
                  settled.discoveredReports,
                );
                return undefined;
              })
              .catch((err) =>
                this.logger.warn({ err, sourceId: source.id }, "Background usage discovery failed"),
              );
          }
          if (!this.sessionMatches(agentId, session)) continue;
          this.writeAgentSourceReports(agentId, session, source.id, outcome.reports);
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
      if (!hostScopes.has(key)) this.defaultsByScope.delete(key);
    }
    const defaults = new Map<string, KnownReport>();
    for (const key of hostScopes.keys()) {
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

  private attachBackgroundHostScope(
    source: UsageSource,
    scopeKey: string,
    background: Promise<{
      reports: Map<string, KnownReport>;
      discoveredReports: Map<string, UsageReport>;
    }>,
    options: ListUsageReportsOptions,
    checkProvider: ((provider: string) => Promise<boolean>) | undefined,
  ): void {
    void background
      .then(async (settled) => {
        if (this.sources.get(source.id) !== source || !this.defaultsByScope.has(scopeKey))
          return undefined;
        const prefix = `${source.id}:`;
        const stored = this.defaultsByScope.get(scopeKey);
        if (!stored) return undefined;
        replacePrefixed(stored, prefix, settled.reports);
        const sourceDefaults = new Map<string, KnownReport>();
        for (const scoped of this.defaultsByScope.values()) {
          mergeReports({
            into: sourceDefaults,
            reports: [...scoped].filter(([id]) => id.startsWith(prefix)),
          });
        }
        replacePrefixed(this.defaults, prefix, sourceDefaults);
        const known = this.mergeSourceKnown(source.id);
        await this.announceSettledSourceReports(
          known,
          options,
          checkProvider,
          settled.discoveredReports,
        );
        return undefined;
      })
      .catch((err) =>
        this.logger.warn({ err, sourceId: source.id }, "Background usage discovery failed"),
      );
  }

  private async announceSettledSourceReports(
    reports: ReadonlyMap<string, KnownReport>,
    options: ListUsageReportsOptions,
    checkProvider: ((provider: string) => Promise<boolean>) | undefined,
    discoveredReports: ReadonlyMap<string, UsageReport>,
  ): Promise<void> {
    if (reports.size === 0) return;
    // When a detached discovery resolves with fresh report data, replace any earlier
    // discovery-timeout error entry in the cache without issuing a duplicate fetch.
    const hasFreshDiscoveredReport = [...discoveredReports.values()].some(
      (report) => report.status === "available",
    );
    const entries = await this.fetchReportEntries(
      [...reports.keys()],
      reports,
      { forceRefresh: hasFreshDiscoveredReport || options.forceRefresh },
      checkProvider,
      discoveredReports,
    );
    for (const entry of entries) this.announce(entry);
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
        const cacheKey = resultKey(id, known);
        const exact = this.cache.get(cacheKey);
        const shared = [...this.cache.values()].find(
          (cached) =>
            cached.entry.id === id &&
            cached.entry.report.status === "available" &&
            this.now() < cached.staleAt,
        );
        const cached = exact && this.now() < exact.staleAt ? exact : (shared ?? exact);
        const fresh = cached && this.now() < cached.staleAt;
        if (cached)
          output.push({
            id,
            status: "ready",
            entry: presentReport({ entry: cached.entry, known }),
            stale: !fresh,
          });
        else if (known.source.refresh === "manual") {
          const entry = this.notFetched(id, known);
          this.writeCache(cacheKey, entry, known.source);
          output.push({
            id,
            status: "ready",
            entry: presentReport({ entry, known }),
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
        if (!fresh && known.source.refresh !== "manual" && !pending.has(cacheKey)) {
          const request = this.fetchId(id, known, false, discoveredReports).then((entry) => {
            const position = output.findIndex((report) => report.id === id);
            if (position >= 0) {
              output[position] = {
                id,
                status: "ready",
                entry: presentReport({ entry, known }),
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
      if ([...target.reports].some(([id, report]) => this.pending.has(resultKey(id, report))))
        continue;
      this.byTarget.delete(key);
      removed = true;
    }
    if (removed) this.mergeKnown();
  }

  private configuredProviderScopes(): DiscoverOptions[] {
    const scopes: DiscoverOptions[] = [];
    for (const {
      provider,
      label,
      env,
      configuredEnvKeys,
      launch,
    } of this.agents.providerEnvironments?.() ?? []) {
      const sanitizedEnv = selectProviderUsageEnv({ provider, env, configuredEnvKeys, launch });
      if (provider === "omp") {
        // OMP usage executes the configured CLI with its provider environment (e.g. auth broker
        // or custom binary/profile). Dispatch this launch ONLY to the owning OMP usage source;
        // non-owner sources still receive only the sanitized locator env below.
        scopes.push({
          scope: {
            kind: "session",
            provider,
            env: sanitizedEnv ?? {},
            launch: {
              command: launch?.command ?? provider,
              args: launch?.args ?? [],
              env,
            },
          },
          ownerProvider: provider,
          harness: label,
        });
      }
      if (!sanitizedEnv) continue;
      scopes.push({
        scope: { kind: "session", provider, env: sanitizedEnv },
        matchProvider: provider,
        ...(provider === "omp" ? { excludeOwner: true } : {}),
        harness: label,
      });
    }
    return scopes;
  }

  private uniqueHostScopes(): Map<string, DiscoverOptions> {
    // A configured provider's own locator env can name a login the daemon's default env doesn't,
    // so discover it before any of its agents run. The host's global logins come first in each
    // account's fallback order. Configured-provider scopes are dispatched ONLY to sources whose
    // declared `providers` includes that provider's base ID and carry ONLY allowlisted locator vars,
    // except CLI-owned launch scopes which go ONLY to the trusted owning source (`source.provider`).
    const scopes: DiscoverOptions[] = [
      { scope: { kind: "global" } },
      ...this.configuredProviderScopes(),
    ];
    // Each launch environment is discovered once, under the first provider that uses it,
    // and keeps its own last result across transient discovery failures.
    const unique = new Map<string, DiscoverOptions>();
    for (const entry of scopes) {
      const key = canonicalJson({
        scope: entry.scope,
        ...(entry.ownerProvider ? { ownerProvider: entry.ownerProvider } : {}),
        ...(entry.excludeOwner ? { excludeOwner: true } : {}),
      });
      if (!unique.has(key)) unique.set(key, entry);
    }
    return unique;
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
  }

  private activeCacheKeys(): Set<string> {
    return new Set(
      [
        this.known,
        this.defaults,
        ...[...this.byAgent.values()].map((agent) => agent.reports),
        ...[...this.byTarget.values()].map((target) => target.reports),
      ].flatMap((reports) => [...reports].map(([id, report]) => resultKey(id, report))),
    );
  }

  private matchesDiscoveryTarget(
    source: UsageSource,
    {
      ownerProvider,
      matchProvider,
      excludeOwner,
    }: Pick<DiscoverOptions, "ownerProvider" | "matchProvider" | "excludeOwner">,
  ): boolean {
    if (ownerProvider) return source.provider === ownerProvider;
    if (matchProvider) {
      return Boolean(
        source.providers?.includes(matchProvider) &&
        !(excludeOwner && source.provider === matchProvider),
      );
    }
    return true;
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

  private async discoverSourceWithDeadline(
    source: UsageSource,
    options: Pick<DiscoverOptions, "scope" | "harness" | "previous" | "discoveredReports">,
  ): Promise<{
    reports: Map<string, KnownReport>;
    timedOut: boolean;
    background?: Promise<{
      reports: Map<string, KnownReport>;
      discoveredReports: Map<string, UsageReport>;
    }>;
  }> {
    const backgroundDiscovered = new Map<string, UsageReport>();
    let timedOut = false;
    const task = this.discoverSource(source, {
      ...options,
      discoveredReports: backgroundDiscovered,
    }).then((reports) => {
      if (!timedOut && options.discoveredReports) {
        for (const [key, value] of backgroundDiscovered) options.discoveredReports.set(key, value);
      }
      return { reports, discoveredReports: backgroundDiscovered };
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.discoveryDeadlineMs);
    });
    try {
      const winner = await Promise.race([task, deadline]);
      if (winner !== "timeout") {
        return { reports: winner.reports, timedOut: false };
      }
      timedOut = true;
      this.logger.warn({ sourceId: source.id }, "Usage source discovery timed out");
      const reports = this.preserveFailedDiscovery(
        source,
        options.previous ?? new Map(),
        "Usage discovery timed out",
        new Map(),
        options.discoveredReports,
      );
      return { reports, timedOut: true, background: task };
    } finally {
      clearTimeout(timer);
    }
  }

  private async discoverSource(
    source: UsageSource,
    {
      scope,
      harness,
      previous = new Map(),
      discoveredReports,
      onSource,
    }: Pick<DiscoverOptions, "scope" | "harness" | "previous" | "discoveredReports" | "onSource">,
  ): Promise<Map<string, KnownReport>> {
    const reports = new Map<string, KnownReport>();
    const sourceReports = new Map<string, UsageReport>();
    const sourceScope =
      scope.kind === "session" && scope.launch && source.provider !== scope.provider
        ? {
            kind: "session" as const,
            provider: scope.provider,
            model: scope.model,
            env: scope.env,
          }
        : scope;
    try {
      const accounts = z
        .array(
          z.object({
            key: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
            label: z.string().optional(),
            harness: z.string().min(1).optional(),
            provider: z.string().min(1).optional(),
            input: z.json(),
            report: UsageReportSchema.optional(),
          }),
        )
        .parse(await source.discover(sourceScope));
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
        } else reports.set(id, { source, logins: [login], label: account.label });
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
    matchProvider,
    ownerProvider,
    excludeOwner,
    harness,
    previous = new Map(),
    discoveredReports,
    onSource,
  }: DiscoverOptions): Promise<Map<string, KnownReport>> {
    const targets = [...this.sources.values()].filter((source) =>
      this.matchesDiscoveryTarget(source, { ownerProvider, matchProvider, excludeOwner }),
    );
    const discovered = await Promise.all(
      targets.map((source) =>
        this.discoverSource(source, { scope, harness, previous, discoveredReports, onSource }),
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
    const cacheKey = resultKey(id, known);
    const cached = this.cache.get(cacheKey);
    if (!forceRefresh && cached && this.now() < cached.staleAt)
      return Promise.resolve(cached.entry);
    const pending = this.pending.get(cacheKey);
    if (pending) return pending;
    if (!forceRefresh && known.source.refresh === "manual")
      return Promise.resolve(this.notFetched(id, known));
    const request = (async () => {
      const fetchedAt = new Date(this.now()).toISOString();
      const outcome = await this.fetchWithFallback(known, discoveredReports);
      const completedAt = new Date(this.now()).toISOString();
      const entry: UsageReportEntry = {
        id,
        sourceId: known.source.id,
        sourceLabel: known.source.label,
        icon: known.source.icon,
        account: { label: known.label },
        fetchedAt,
        ...outcome,
      };
      if (entry.report.status === "available") {
        entry.successfulAt = completedAt;
      } else {
        entry.lastSuccessful = this.successful.get(cacheKey);
      }
      if (
        this.sources.get(known.source.id) === known.source &&
        this.activeCacheKeys().has(cacheKey)
      ) {
        if (entry.report.status === "available") {
          this.successful.set(cacheKey, {
            fetchedAt: completedAt,
            report: entry.report,
          });
        }
        if (entry.report.status === "error")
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

  /** A manual source's report before the user first refreshes it. */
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

  /**
   * How long a cached entry answers: the TTL, or a backoff from 30s after consecutive errors,
   * extended to an error's `retryAt`. With several failed logins, the first one that may succeed
   * decides. A manual source's entry answers until the next explicit refresh.
   */
  private freshFor(cacheKey: string, entry: UsageReportEntry, source: UsageSource): number {
    if (source.refresh === "manual") return Number.POSITIVE_INFINITY;
    if (entry.report.status !== "error") return this.ttlMs;
    const failures = Math.max(1, this.failures.get(cacheKey) ?? 1);
    const backoff = Math.min(this.ttlMs, ERROR_RETRY_MS * 2 ** (failures - 1));
    const now = this.now();
    const reports = entry.loginErrors?.map((login) => login.report) ?? [entry.report];
    return Math.min(
      ...reports.map((report) => {
        if (report.status !== "error") return this.ttlMs;
        const retryAt = report.retryAt === undefined ? Number.NaN : Date.parse(report.retryAt);
        return Number.isNaN(retryAt) ? backoff : Math.max(backoff, retryAt - now);
      }),
    );
  }

  private writeCache(id: string, entry: UsageReportEntry, source: UsageSource): void {
    const at = this.now();
    this.cache.set(id, { at, staleAt: at + this.freshFor(id, entry, source), entry });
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

// Account identity groups cards; the ordered login set identifies a fetch result. A manual
// result belongs to the account: the user refreshed that card, and agents that join or leave the
// account change its logins without making the result stale.
function resultKey(id: string, known: KnownReport): string {
  if (known.source.refresh === "manual") return id;
  return cacheIdentity(id, known);
}

function cacheIdentity(id: string, known: KnownReport): string {
  return `${id}:${createHash("sha256")
    .update(canonicalJson(known.logins.map((login) => login.input)))
    .digest("hex")}`;
}

// Labels describe the current discovery, while cached polls and history belong to login inputs.
function presentReport({ entry, known }: PresentReportOptions): UsageReportEntry {
  return {
    ...entry,
    sourceLabel: known.source.label,
    icon: known.source.icon,
    account: { label: known.label },
    ...(known.source.refresh === "manual" ? { refresh: "manual" as const } : {}),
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
