import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  balanceToneFromRemaining,
  hashAccountKey,
  isWrapperLaunch,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { inputSchema } from "../shared/input.js";
import {
  runOmpUsageCommand,
  type OmpAccountWithoutUsage,
  type OmpUsageLimit,
  type OmpUsagePayload,
  type OmpUsageReport,
} from "./omp.js";

const PROVIDER_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  "openai-codex": "OpenAI Codex",
  "github-copilot": "GitHub Copilot",
  cursor: "Cursor",
  "kimi-code": "Kimi",
  "kimi-code-global": "Kimi",
  "minimax-code": "MiniMax",
  "opencode-go": "OpenCode Go",
  "muse-code": "Muse Code",
  "xai-oauth": "xAI",
  zai: "Z.AI",
  ollama: "Ollama",
  "ollama-cloud": "Ollama Cloud",
  kiro: "Kiro",
  devin: "Devin",
  "factory-droid": "Factory Droid",
  "cline-pass": "Cline",
  "alibaba-token-plan": "Alibaba",
};

const BALANCE_UNITS = new Set<UsageBalance["unit"]>(["usd", "credits", "requests", "tokens"]);

interface MappedAccount {
  provider: string;
  key: string;
  label: string;
  report: UsageReport;
}

type LoadedSnapshot =
  | { status: "ok"; entries: Map<string, MappedAccount> }
  | { status: "unavailable" }
  | { status: "malformed"; error: string }
  | { status: "error"; error: string };

const MAX_CACHED_LAUNCHES = 256;

export interface OmpUsageSourceOptions {
  timeoutMs?: number;
  killGraceMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
  now?: () => number;
  maxLaunches?: number;
}

function normalizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function resolveLaunch(scope: UsageScope, baseEnv: NodeJS.ProcessEnv): ProviderLaunch {
  if (scope.kind === "global") {
    if (scope.launch) return scope.launch;
    return { command: "omp", args: [], env: normalizeEnv(baseEnv) };
  }
  if (scope.launch) {
    return {
      command: scope.launch.command,
      args: scope.launch.args,
      env: {
        ...scope.env,
        ...scope.launch.env,
      },
    };
  }
  return {
    command: "omp",
    args: [],
    env: {
      ...normalizeEnv(baseEnv),
      ...scope.env,
    },
  };
}

function canonicalLaunchKey(launch: ProviderLaunch): string {
  const sortedEnv = Object.entries(launch.env).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify({ command: launch.command, args: launch.args, env: sortedEnv });
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatProviderName(provider: string): string {
  const key = provider.trim().toLowerCase();
  const known = PROVIDER_DISPLAY_NAMES[key];
  if (known) return known;
  return key
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function providerSlug(provider: string): string {
  return (
    provider
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "account"
  );
}

interface AccountIdentityParts {
  provider: string;
  email?: string;
  accountId?: string;
  orgId?: string;
  orgName?: string;
  projectId?: string;
  credentialId?: string;
}

function reportIdentityParts(report: OmpUsageReport): AccountIdentityParts {
  const meta = report.metadata ?? {};
  const firstLimit = report.limits.find(
    (limit) => limit.scope?.accountId || limit.scope?.orgId || limit.scope?.projectId,
  );
  const credentialId =
    typeof meta.credentialId === "number" || typeof meta.credentialId === "string"
      ? String(meta.credentialId)
      : undefined;
  return {
    provider: report.provider.trim().toLowerCase(),
    email: nonEmptyString(meta.email),
    accountId: nonEmptyString(meta.accountId) ?? nonEmptyString(firstLimit?.scope?.accountId),
    orgId: nonEmptyString(meta.orgId) ?? nonEmptyString(firstLimit?.scope?.orgId),
    orgName: nonEmptyString(meta.orgName),
    projectId: nonEmptyString(meta.projectId) ?? nonEmptyString(firstLimit?.scope?.projectId),
    credentialId,
  };
}

function unreportedIdentityParts(account: OmpAccountWithoutUsage): AccountIdentityParts {
  return {
    provider: account.provider.trim().toLowerCase(),
    email: nonEmptyString(account.email),
    accountId: nonEmptyString(account.accountId),
    orgId: nonEmptyString(account.orgId),
    orgName: nonEmptyString(account.orgName),
    projectId: nonEmptyString(account.projectId),
  };
}

function parseProfileArgs(args: readonly string[]): {
  profile: string | undefined;
  otherArgs: string[];
} {
  let profile: string | undefined;
  const otherArgs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--profile") {
      profile = nonEmptyString(args[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      profile = nonEmptyString(arg.slice("--profile=".length));
      continue;
    }
    otherArgs.push(arg);
  }
  return { profile, otherArgs };
}

function resolveOmpProfile(
  launch: ProviderLaunch,
  cliProfile: string | undefined,
): string | undefined {
  if (cliProfile !== undefined) return cliProfile;
  if (launch.env.OMP_PROFILE !== undefined) return nonEmptyString(launch.env.OMP_PROFILE);
  return nonEmptyString(launch.env.PI_PROFILE);
}

function normalizeBrokerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Stable identity for the OMP credential store targeted by a launch, ignoring unrelated env
 * overrides (such as `TZ` or `PATH`) so stored credentials without OAuth identity deduplicate
 * cleanly across custom OMP providers pointing at the same store. When a custom wrapper command
 * or extra non-profile arguments are configured, include them so wrappers that select different
 * stores internally never collide.
 */
function ompStoreIdentity(launch: ProviderLaunch): string {
  const { profile: cliProfile, otherArgs } = parseProfileArgs(launch.args);
  const profile = resolveOmpProfile(launch, cliProfile);
  const customCommand =
    otherArgs.length > 0 ||
    isWrapperLaunch({
      launch: { command: launch.command, args: otherArgs },
      expectedBinary: "omp",
    })
      ? { command: launch.command, args: otherArgs }
      : undefined;
  const brokerUrl = nonEmptyString(launch.env.OMP_AUTH_BROKER_URL);
  if (brokerUrl) {
    return JSON.stringify({
      kind: "broker",
      url: normalizeBrokerUrl(brokerUrl),
      ...(profile ? { profile } : {}),
      ...(customCommand ? { customCommand } : {}),
    });
  }
  const dirKeys = [
    "PI_CODING_AGENT_DIR",
    "PI_CONFIG_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "HOME",
    "USERPROFILE",
  ] as const;
  const dirs: Record<string, string> = {};
  for (const key of dirKeys) {
    const value = nonEmptyString(launch.env[key]);
    if (value !== undefined) dirs[key] = value;
  }
  return JSON.stringify({
    kind: "local",
    ...(profile ? { profile } : {}),
    ...(customCommand ? { customCommand } : {}),
    dirs,
  });
}

function baseIdentitySeed(
  parts: AccountIdentityParts,
  storeIdentity: string,
  providerOrdinal: number,
): string {
  const durable = {
    provider: parts.provider,
    ...(parts.accountId ? { accountId: parts.accountId.toLowerCase() } : {}),
    ...(parts.orgId ? { orgId: parts.orgId.toLowerCase() } : {}),
    ...(parts.projectId ? { projectId: parts.projectId.toLowerCase() } : {}),
    ...(parts.email ? { email: parts.email.toLowerCase() } : {}),
  };
  const hasDurable =
    durable.accountId !== undefined ||
    durable.orgId !== undefined ||
    durable.projectId !== undefined ||
    durable.email !== undefined;
  if (hasDurable) return JSON.stringify(durable);
  return JSON.stringify({
    provider: parts.provider,
    store: storeIdentity,
    ...(parts.credentialId ? { credentialId: parts.credentialId } : { slot: providerOrdinal }),
  });
}

function formatAccountLabel(parts: AccountIdentityParts, sameEmailCount: number): string {
  const providerName = formatProviderName(parts.provider);
  const primary = parts.email ?? parts.orgName ?? parts.accountId ?? parts.projectId;
  if (!primary) return providerName;
  const qualifier = parts.orgName ?? parts.orgId ?? parts.accountId;
  if (
    parts.email &&
    sameEmailCount > 1 &&
    qualifier &&
    qualifier.toLowerCase() !== parts.email.toLowerCase()
  ) {
    return `${providerName} · ${primary} (${qualifier})`;
  }
  return `${providerName} · ${primary}`;
}

function resolveUsedPct(limit: OmpUsageLimit): number | null {
  const amount = limit.amount;
  if (!amount) return null;
  if (amount.usedFraction !== undefined) return amount.usedFraction * 100;
  if (amount.used !== undefined && amount.limit !== undefined && amount.limit > 0) {
    return (amount.used / amount.limit) * 100;
  }
  if (amount.unit === "percent" && amount.used !== undefined) return amount.used;
  if (amount.remainingFraction !== undefined) {
    return Math.max(0, 1 - amount.remainingFraction) * 100;
  }
  return null;
}

function resolveTone(status: string | undefined, usedPct: number | null): UsageWindow["tone"] {
  if (status === "exhausted") return "danger";
  if (status === "warning") return "warning";
  if (usedPct !== null) return toneFromUsedPct(usedPct);
  if (status === "ok") return "ok";
  return "default";
}

function resolveDurationSeconds(limit: OmpUsageLimit): number | undefined {
  const ms = limit.window?.durationMs;
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.round(ms / 1000);
}

function resolveResetsAt(limit: OmpUsageLimit): string | null {
  const resetsAt = limit.window?.resetsAt;
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  return new Date(resetsAt).toISOString();
}

function baseShortWindow(
  windowId: string | undefined,
  durationSeconds: number | undefined,
): string | undefined {
  const normalized = windowId?.trim().toLowerCase();
  if (normalized === "5h") return "5h";
  if (normalized === "7d" || normalized === "weekly") return "wk";
  if (normalized === "monthly" || normalized === "30d") return "mo";
  if (normalized === "daily" || normalized === "1d" || normalized === "24h") return "1d";
  if (durationSeconds === 18_000) return "5h";
  if (durationSeconds === 604_800) return "wk";
  if (durationSeconds === 86_400) return "1d";
  if (durationSeconds !== undefined) {
    if (durationSeconds % 86_400 === 0) return `${durationSeconds / 86_400}d`;
    if (durationSeconds % 3600 === 0) return `${durationSeconds / 3600}h`;
    if (durationSeconds % 60 === 0) return `${durationSeconds / 60}m`;
  }
  return normalized || undefined;
}

function resolveShortLabel(
  limit: OmpUsageLimit,
  durationSeconds: number | undefined,
): string | undefined {
  const period = baseShortWindow(limit.window?.id ?? limit.scope?.windowId, durationSeconds);
  const tier = nonEmptyString(limit.scope?.tier);
  if (tier && period) return `${period} ${tier}`;
  return period ?? tier;
}

function uniqueId(candidate: string, taken: Set<string>): string {
  if (!taken.has(candidate)) {
    taken.add(candidate);
    return candidate;
  }
  for (let suffix = 2; ; suffix += 1) {
    const next = `${candidate}_${suffix}`;
    if (!taken.has(next)) {
      taken.add(next);
      return next;
    }
  }
}

function isBalanceUnit(unit: string | undefined): unit is UsageBalance["unit"] {
  return unit !== undefined && BALANCE_UNITS.has(unit as UsageBalance["unit"]);
}

function isSummaryLimit(limit: OmpUsageLimit): boolean {
  return (
    limit.scope?.shared === true &&
    limit.scope.modelId === undefined &&
    limit.scope.sharedGroup === undefined &&
    limit.scope.tier === undefined
  );
}

function mapLimitBalance(
  limit: OmpUsageLimit,
  label: string,
  usedPct: number | null,
  resetsAt: string | null,
  balanceIds: Set<string>,
): UsageBalance | null {
  const unit = limit.amount?.unit;
  const used = limit.amount?.used;
  const cap = limit.amount?.limit;
  const explicitRemaining = limit.amount?.remaining;
  if (!isBalanceUnit(unit)) return null;
  if (used === undefined && explicitRemaining === undefined && cap === undefined) return null;
  const remaining =
    explicitRemaining ??
    (used !== undefined && cap !== undefined ? Math.max(0, cap - used) : undefined);
  return {
    id: uniqueId(limit.id, balanceIds),
    label,
    ...(used !== undefined ? { used } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(cap !== undefined ? { limit: cap } : {}),
    unit,
    ...(resetsAt ? { resetsAt } : {}),
    tone:
      usedPct !== null ? resolveTone(limit.status, usedPct) : balanceToneFromRemaining(remaining),
  };
}

function mapLimitWindow(
  limit: OmpUsageLimit,
  label: string,
  usedPct: number,
  durationSeconds: number | undefined,
  resetsAt: string | null,
  summary: boolean,
  id: string,
): UsageWindow {
  return windowFromUsedPct({
    id,
    label,
    shortLabel: resolveShortLabel(limit, durationSeconds),
    summary,
    utilizationPct: usedPct,
    durationSeconds,
    resetsAt,
    tone: resolveTone(limit.status, usedPct),
  });
}

function ensureSummaryWindows(windows: UsageWindow[]): void {
  if (windows.length === 0 || windows.some((window) => window.summary)) return;
  let marked = 0;
  for (const window of windows) {
    if (window.usedPct === null || window.usedPct === undefined) continue;
    window.summary = true;
    marked += 1;
    if (marked >= 2) break;
  }
}

function resolvePlanLabel(metadata: Record<string, unknown> | undefined): string | undefined {
  return (
    nonEmptyString(metadata?.subscriptionPlan) ??
    nonEmptyString(metadata?.planType) ??
    nonEmptyString(metadata?.plan)
  );
}

function mapReport(report: OmpUsageReport): UsageReport {
  const planLabel = resolvePlanLabel(report.metadata);
  const observedAt =
    report.fetchedAt !== undefined && report.fetchedAt > 0
      ? new Date(report.fetchedAt).toISOString()
      : undefined;

  const windows: UsageWindow[] = [];
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];
  const windowIds = new Set<string>();
  const balanceIds = new Set<string>();
  const fallbackWindows: UsageWindow[] = [];

  for (const limit of report.limits) {
    const usedPct = resolveUsedPct(limit);
    const durationSeconds = resolveDurationSeconds(limit);
    const resetsAt = resolveResetsAt(limit);
    const label = nonEmptyString(limit.label) ?? limit.window?.label ?? limit.id;
    const balance = mapLimitBalance(limit, label, usedPct, resetsAt, balanceIds);
    if (balance) balances.push(balance);
    if (usedPct === null) continue;

    if (limit.window !== undefined || !balance) {
      windows.push(
        mapLimitWindow(
          limit,
          label,
          usedPct,
          durationSeconds,
          resetsAt,
          isSummaryLimit(limit),
          uniqueId(limit.id, windowIds),
        ),
      );
    } else {
      fallbackWindows.push(
        mapLimitWindow(limit, label, usedPct, durationSeconds, resetsAt, true, limit.id),
      );
    }
  }

  if (windows.length === 0) {
    for (const candidate of fallbackWindows) {
      windows.push({ ...candidate, id: uniqueId(candidate.id, windowIds) });
    }
  }
  ensureSummaryWindows(windows);

  return {
    status: "available",
    ...(planLabel ? { planLabel } : {}),
    ...(observedAt ? { observedAt } : {}),
    windows,
    balances,
    details,
  };
}

function mapUnreportedAccount(
  account: OmpAccountWithoutUsage,
  referenceNowMs: number,
): UsageReport | null {
  if (account.type !== "oauth") return null;
  if (account.usageAuthRejected === 401 || account.usageAuthRejected === 403) {
    return unavailable({
      kind: "rejected",
      status: account.usageAuthRejected,
      refreshedBy: "omp",
    });
  }
  if (account.expires !== undefined && account.expires <= referenceNowMs) {
    return unavailable({
      kind: "expired",
      expiresAt: new Date(account.expires).toISOString(),
      refreshedBy: "omp",
    });
  }
  return null;
}

function mapPayload(
  payload: OmpUsagePayload,
  storeIdentity: string,
  nowMs: number,
): Map<string, MappedAccount> {
  const referenceNowMs = payload.generatedAt ?? nowMs;
  const rawItems: Array<{ parts: AccountIdentityParts; report: UsageReport }> = [];

  for (const report of payload.reports) {
    rawItems.push({
      parts: reportIdentityParts(report),
      report: mapReport(report),
    });
  }
  for (const account of payload.accountsWithoutUsage) {
    const mapped = mapUnreportedAccount(account, referenceNowMs);
    if (!mapped) continue;
    rawItems.push({
      parts: unreportedIdentityParts(account),
      report: mapped,
    });
  }

  const emailCounts = new Map<string, number>();
  for (const item of rawItems) {
    if (!item.parts.email) continue;
    const key = `${item.parts.provider}\0${item.parts.email.toLowerCase()}`;
    emailCounts.set(key, (emailCounts.get(key) ?? 0) + 1);
  }

  const providerOrdinals = new Map<string, number>();
  const seedCounts = new Map<string, number>();
  const entries = new Map<string, MappedAccount>();

  for (const item of rawItems) {
    const ordinal = providerOrdinals.get(item.parts.provider) ?? 0;
    providerOrdinals.set(item.parts.provider, ordinal + 1);

    const baseSeed = baseIdentitySeed(item.parts, storeIdentity, ordinal);
    const seen = seedCounts.get(baseSeed) ?? 0;
    seedCounts.set(baseSeed, seen + 1);
    const uniqueSeed =
      seen === 0 ? baseSeed : `${baseSeed}#${item.parts.credentialId ?? String(seen)}`;

    const key = `${providerSlug(item.parts.provider)}.${hashAccountKey(uniqueSeed).slice(0, 32)}`;
    const emailKey = item.parts.email
      ? `${item.parts.provider}\0${item.parts.email.toLowerCase()}`
      : "";
    const label = formatAccountLabel(item.parts, emailKey ? (emailCounts.get(emailKey) ?? 0) : 0);
    entries.set(key, {
      provider: item.parts.provider,
      key,
      label,
      report: item.report,
    });
  }

  return entries;
}

function modelProviderPrefix(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash <= 0) return undefined;
  const prefix = model.slice(0, slash).trim().toLowerCase();
  return prefix || undefined;
}

export class OmpUsageSource {
  private readonly launches = new Map<string, ProviderLaunch>();
  private readonly inFlight = new Map<string, Promise<LoadedSnapshot>>();
  private readonly timeoutMs?: number;
  private readonly killGraceMs?: number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly maxLaunches: number;

  constructor(options: OmpUsageSourceOptions = {}) {
    this.timeoutMs = options.timeoutMs;
    this.killGraceMs = options.killGraceMs;
    this.baseEnv = options.baseEnv ?? process.env;
    this.now = options.now ?? Date.now;
    this.maxLaunches = Math.max(1, options.maxLaunches ?? MAX_CACHED_LAUNCHES);
  }

  registration(): UsageSourceRegistration {
    return {
      id: "omp",
      label: "Oh My Pi",
      icon: "icon.svg",
      provider: "omp",
      providers: ["omp"],
      locatorEnvKeys: ["OMP_PROFILE", "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "PI_PROFILE"],
      input: inputSchema,
      discover: (scope) => this.discover(scope),
      fetch: (input) => this.fetch(input),
    };
  }

  async discover(
    scope: UsageScope,
    options: { signal?: AbortSignal } = {},
  ): Promise<UsageAccount[]> {
    if (scope.kind === "session" && scope.provider !== "omp") return [];
    const launch = resolveLaunch(scope, this.baseEnv);
    const locator = hashAccountKey(canonicalLaunchKey(launch));
    this.rememberLaunch(locator, launch);

    const loaded = await this.loadSnapshot(locator, launch, options.signal);
    if (loaded.status === "unavailable" || loaded.status === "malformed") return [];
    if (loaded.status === "error") throw new Error(loaded.error);

    const wantedProvider = scope.kind === "session" ? modelProviderPrefix(scope.model) : undefined;
    const accounts: UsageAccount[] = [];
    for (const entry of loaded.entries.values()) {
      if (wantedProvider && entry.provider !== wantedProvider) continue;
      accounts.push({
        key: entry.key,
        label: entry.label,
        harness: "OMP",
        provider: "omp",
        input: { launch: locator, accountKey: entry.key },
        report: entry.report,
      });
    }
    return accounts;
  }

  async fetch(value: unknown, options: { signal?: AbortSignal } = {}): Promise<UsageReport> {
    const { launch: locator, accountKey } = inputSchema.parse(value);
    const launch = this.launches.get(locator);
    if (!launch) throw new Error("Oh My Pi launch no longer exists");
    this.rememberLaunch(locator, launch);

    const loaded = await this.loadSnapshot(locator, launch, options.signal);
    if (loaded.status === "unavailable") {
      return {
        status: "error",
        error: "Installed Oh My Pi does not support `omp usage --json`.",
      };
    }
    if (loaded.status === "malformed" || loaded.status === "error") {
      return { status: "error", error: loaded.error };
    }

    const entry = loaded.entries.get(accountKey);
    if (!entry) throw new Error("Oh My Pi account no longer exists");
    return entry.report;
  }

  private rememberLaunch(locator: string, launch: ProviderLaunch): void {
    this.launches.delete(locator);
    this.launches.set(locator, launch);
    while (this.launches.size > this.maxLaunches) {
      const oldestKey = this.launches.keys().next().value;
      if (oldestKey === undefined) break;
      this.launches.delete(oldestKey);
    }
  }

  private async loadSnapshot(
    locator: string,
    launch: ProviderLaunch,
    signal?: AbortSignal,
  ): Promise<LoadedSnapshot> {
    if (!signal) {
      const pending = this.inFlight.get(locator);
      if (pending) return pending;
    }

    const task = (async (): Promise<LoadedSnapshot> => {
      const result = await runOmpUsageCommand(launch, {
        timeoutMs: this.timeoutMs,
        killGraceMs: this.killGraceMs,
        signal,
      });
      if (result.status === "unavailable") return { status: "unavailable" };
      if (result.status === "malformed") return { status: "malformed", error: result.error };
      if (result.status !== "ok") return { status: "error", error: result.error };
      const entries = mapPayload(result.payload, ompStoreIdentity(launch), this.now());
      return { status: "ok", entries };
    })();

    if (!signal) {
      this.inFlight.set(locator, task);
      void task.finally(() => {
        if (this.inFlight.get(locator) === task) this.inFlight.delete(locator);
      });
    }
    return task;
  }
}
