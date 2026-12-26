import type { TFunction } from "i18next";
import { i18n } from "@/i18n/i18next";
import { usageCopy } from "./copy";
import { formatAmount, formatDeferredRetryLabel, formatRetryLabel } from "./format";
import type { UsageDisplayAs } from "./preferences";
import type {
  AvailableUsageReport,
  UsageBalance,
  UsageReport,
  UsageReportEntry,
  UsageView,
  UsageWindow,
} from "./types";

export function usedPercent(window: UsageWindow): number | null {
  if (window.usedPct != null) return window.usedPct;
  if (window.remainingPct != null) return 100 - window.remainingPct;
  return null;
}

/** The percent a window shows under the user's used/remaining preference. */
export function displayPercent(window: UsageWindow, displayAs: UsageDisplayAs): number | null {
  if (displayAs === "used") return usedPercent(window);
  if (window.remainingPct != null) return window.remainingPct;
  const used = usedPercent(window);
  return used == null ? null : 100 - used;
}

/**
 * A pinnable row's accessible label: what pinning it pins, then what the row shows. The row is a
 * checkbox, so its checked state says whether it is pinned: "Pin Claude Session, 31% · resets in
 * 2h", checked.
 */
export function usagePinRowLabel(input: {
  pinLabel: string;
  value: string;
  trailing: string | null | undefined;
}): string {
  const summary = input.trailing ? `${input.value} · ${input.trailing}` : input.value;
  return `${input.pinLabel}, ${summary}`;
}

export interface ResolvedBalance {
  /** What the balance card row shows: "$14.00 / $50.00", "420 left", "$3.20". */
  amountText: string;
  /** The share of the limit used, when the balance has a limit. */
  usedPct: number | null;
}

/**
 * Which amounts a balance reads as: used of its limit, else what is left, else what was used. The
 * card row and the sidebar each format these, so they always agree on what a balance shows.
 */
export type BalanceAmount =
  | { kind: "ofLimit"; used: number | null; limit: number }
  | { kind: "remaining"; remaining: number }
  | { kind: "used"; used: number };

export function resolveBalanceAmount(balance: UsageBalance): BalanceAmount | null {
  const { used, remaining, limit } = balance;
  if (limit != null && limit > 0) {
    const usedAmount = used ?? (remaining != null ? limit - remaining : null);
    return { kind: "ofLimit", used: usedAmount, limit };
  }
  if (remaining != null) return { kind: "remaining", remaining };
  if (used != null) return { kind: "used", used };
  return null;
}

/** A balance as its card row reads it. */
export function resolveBalance(
  balance: UsageBalance,
  t: TFunction = i18n.t,
  locale?: string,
): ResolvedBalance {
  const amount = resolveBalanceAmount(balance);
  const format = (value: number) => formatAmount(value, balance.unit, locale);
  switch (amount?.kind) {
    case "ofLimit": {
      const usedText = amount.used != null ? format(amount.used) : "—";
      return {
        amountText: `${usedText} / ${format(amount.limit)}`,
        usedPct: amount.used != null ? (amount.used / amount.limit) * 100 : null,
      };
    }
    case "remaining":
      return {
        amountText: t("providerUsage.values.remaining", { amount: format(amount.remaining) }),
        usedPct: null,
      };
    case "used":
      return { amountText: format(amount.used), usedPct: null };
    case undefined:
      return { amountText: "—", usedPct: null };
  }
}

/** The outcome of a user-requested usage refresh. */
export type UsageRefresh = "idle" | "pending" | "failed";

export function resolveUsageRefresh(mutation: {
  isPending: boolean;
  isError: boolean;
}): UsageRefresh {
  if (mutation.isPending) return "pending";
  if (mutation.isError) return "failed";
  return "idle";
}

/** Keep quota readings after a failed refresh and attach the outcome to the readings it targeted. */
export function markUsageRefreshFailure(
  current: UsageReportEntry[] | undefined,
  attempted: readonly UsageReportEntry[],
): UsageReportEntry[] | undefined {
  const attemptedAt = new Map(attempted.map((entry) => [entry.id, entry.fetchedAt]));
  return current?.map((entry) =>
    attemptedAt.get(entry.id) === entry.fetchedAt && !entry.forecastStale
      ? { ...entry, forecastStale: true }
      : entry,
  );
}

/**
 * A host's report list with one report swapped for its refreshed copy, in place.
 * `null` means the daemon no longer knows the ID, so the report leaves the list.
 */
export function replaceReport(
  reports: readonly UsageReportEntry[],
  reportId: string,
  refreshed: UsageReportEntry | null,
): UsageReportEntry[] {
  if (!refreshed) return reports.filter((report) => report.id !== reportId);
  return reports.map((report) =>
    report.id === reportId ? laterFetched(report, refreshed) : report,
  );
}

/** Marks a deferred report as explicitly refreshed by the user so the card acknowledges it. */
export function acknowledgeDeferredRefresh(entry: UsageReportEntry): UsageReportEntry {
  if (entry.report.status === "available" && entry.refreshDeferred) {
    return { ...entry, deferredRefreshAcknowledged: true };
  }
  return entry;
}

/**
 * The later-fetched of two copies of one report. A list request's copies were fetched when it
 * started, so a Refresh that lands while it streams is newer than what the request still delivers.
 */
function laterFetched(shown: UsageReportEntry, arriving: UsageReportEntry): UsageReportEntry {
  const shownAt = Date.parse(shown.fetchedAt);
  const arrivingAt = Date.parse(arriving.fetchedAt);
  if (shownAt > arrivingAt || (shownAt === arrivingAt && shown.forecastStale)) return shown;
  if (
    shown.deferredRefreshAcknowledged &&
    !arriving.deferredRefreshAcknowledged &&
    arriving.report.status === "available" &&
    arriving.refreshDeferred
  ) {
    return { ...arriving, deferredRefreshAcknowledged: true };
  }
  return arriving;
}

/**
 * A report list with a report the host pushed in place of its copy. A list without that report
 * stays as it is: the push names an account, not the lists that show it. The push carries usage
 * only, so the listed copy's `defaultEnabled` hint stays.
 */
export function applyPushedReport(
  reports: UsageReportEntry[] | undefined,
  pushed: UsageReportEntry,
): UsageReportEntry[] | undefined {
  const shown = reports?.find((entry) => entry.id === pushed.id);
  if (!reports || !shown) return reports;
  const next =
    shown.defaultEnabled === undefined
      ? pushed
      : { ...pushed, defaultEnabled: shown.defaultEnabled };
  if (laterFetched(shown, next) === shown) return reports;
  return replaceReport(reports, pushed.id, next);
}

/**
 * How long until the next poll, counted from the last time the reports were updated rather than
 * from when the poller mounted, so hiding and showing the summary keeps the schedule. A failed
 * report is polled again sooner; the daemon decides when a retry reaches the vendor. A failure
 * that says when to retry, such as a rate limit, is polled at that time and no sooner. A manual
 * report changes only on the user's Refresh and is no reason to poll sooner.
 */
export function nextUsagePollDelayMs(input: {
  reports: readonly UsageReportEntry[] | undefined;
  updatedAt: number;
  now: number;
  intervalMs: number;
  errorIntervalMs: number;
}): number {
  let failed = false;
  let retryAt = Number.POSITIVE_INFINITY;
  for (const entry of input.reports ?? []) {
    if (entry.refresh === "manual") continue;
    if (entry.report.status === "error") {
      const waitsUntil = entry.report.retryAt ? Date.parse(entry.report.retryAt) : Number.NaN;
      if (waitsUntil > input.now) retryAt = Math.min(retryAt, waitsUntil);
      else failed = true;
    } else if (entry.report.status === "available" && entry.refreshDeferred) {
      const waitsUntil = Date.parse(entry.refreshDeferred.retryAt);
      if (waitsUntil > input.now) retryAt = Math.min(retryAt, waitsUntil);
    }
  }
  const interval = failed ? input.errorIntervalMs : input.intervalMs;
  const scheduled = input.updatedAt <= 0 ? interval : interval - (input.now - input.updatedAt);
  return Math.max(1_000, Math.min(scheduled, retryAt - input.now));
}

/**
 * A report list with one streamed report in place of its previous copy, or appended if new. A
 * copy fetched after the streamed one stays.
 */
export function upsertReport(
  reports: readonly UsageReportEntry[] | undefined,
  report: UsageReportEntry,
): UsageReportEntry[] {
  if (!reports?.some((entry) => entry.id === report.id)) return [...(reports ?? []), report];
  return reports.map((entry) => (entry.id === report.id ? laterFetched(entry, report) : entry));
}

/**
 * Keep displayed reports in place: the finished list is in fetch-completion order, which can
 * change on every refresh. Drop missing reports, append new ones, and keep newer fetched copies.
 */
export function settleReports(
  shown: readonly UsageReportEntry[] | undefined,
  finished: readonly UsageReportEntry[],
): UsageReportEntry[] {
  const remaining = new Map(finished.map((report) => [report.id, report]));
  const settled: UsageReportEntry[] = [];
  for (const report of shown ?? []) {
    const arriving = remaining.get(report.id);
    if (!arriving) {
      continue;
    }
    settled.push(laterFetched(report, arriving));
    remaining.delete(report.id);
  }
  return [...settled, ...remaining.values()];
}

export interface UsageQueryState {
  data: UsageReportEntry[] | undefined;
  error: unknown;
  isFetching: boolean;
}

export function resolveUsageView(
  input: {
    enabled?: boolean;
    hostLabel: string;
    isConnected: boolean;
    supportsUsage: boolean;
    query: UsageQueryState | undefined;
    refreshState?: UsageRefresh;
  },
  t: TFunction = i18n.t,
): UsageView {
  const { hostLabel, isConnected, supportsUsage, query, refreshState } = input;
  if (!isConnected) {
    if (input.enabled === false) {
      return { kind: "off", message: t("providerUsage.off", { host: hostLabel }) };
    }
    if (query?.data) {
      return {
        kind: "ready",
        reports: query.data,
        isRefreshing: query.isFetching || refreshState === "pending",
        refreshFailed: refreshState === "failed",
      };
    }
    return {
      kind: "unavailable",
      message: t("providerUsage.hostUnavailable", { host: hostLabel }),
    };
  }
  if (!supportsUsage) {
    return {
      kind: "unavailable",
      message: t("providerUsage.hostUpgradeRequired", { host: hostLabel }),
    };
  }
  if (input.enabled === false)
    return { kind: "off", message: t("providerUsage.off", { host: hostLabel }) };
  if (query?.data) {
    return {
      kind: "ready",
      reports: query.data,
      isRefreshing: query.isFetching || refreshState === "pending",
      refreshFailed: refreshState === "failed",
    };
  }
  if (query?.error) {
    return {
      kind: "error",
      message: query.error instanceof Error ? query.error.message : String(query.error),
    };
  }
  return { kind: "loading" };
}

/** What a meter popover shows of its agent's usage: nothing while the host cannot say. */
export type AgentUsageView =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; reports: UsageReportEntry[] };

export function resolveAgentUsageView(
  input: {
    canReport: boolean;
    isConnected?: boolean;
    query: UsageQueryState;
  },
  t: TFunction = i18n.t,
): AgentUsageView {
  const { canReport, isConnected = true, query } = input;
  if (!canReport) return { kind: "none" };
  if (!isConnected) {
    return query.data && query.data.length > 0
      ? { kind: "ready", reports: query.data }
      : { kind: "none" };
  }
  // A failed request keeps the reports from before it, or those that streamed in before it failed;
  // shown alone they would pass for the agent's complete, current usage.
  if (query.error) {
    const reason = query.error instanceof Error ? query.error.message : String(query.error);
    return { kind: "error", message: t("providerUsage.agentError", { reason }) };
  }
  if (query.data) {
    return query.data.length === 0 ? { kind: "none" } : { kind: "ready", reports: query.data };
  }
  return { kind: "loading" };
}

export interface UsageHost {
  serverId: string;
  label: string;
  isConnected: boolean;
  /** On its first connection attempt, or connected and not yet told what it supports. A host
   * retrying after that attempt ended is not connecting: it has no usage until it is back. */
  isConnecting: boolean;
  supportsUsage: boolean;
}

/** Where usage looks for its host: the user's saved pick, then the workspace they are in. */
export interface UsageHostChoice {
  pickedServerId: string | null;
  activeServerId: string | null;
  hosts: readonly UsageHost[];
}

/**
 * The host the sidebar Usage row reads: the picked host, else the active workspace's host, else the
 * first host. Each only while it reports usage. Connected hosts come first; while none of them
 * reports usage the row stays with a host that is away and shows what was last read from it.
 */
export function resolveUsageHostId(choice: UsageHostChoice): string | null {
  const reporting = choice.hosts.filter((host) => host.supportsUsage);
  const connected = reporting.filter((host) => host.isConnected);
  const candidates = connected.length > 0 ? connected : reporting;
  const find = (serverId: string | null) => candidates.find((host) => host.serverId === serverId);
  return (
    (find(choice.pickedServerId) ?? find(choice.activeServerId) ?? candidates[0])?.serverId ?? null
  );
}

/** Whether the sidebar Usage row has no host yet only because a host is still connecting. */
export function isUsageHostPending(choice: UsageHostChoice): boolean {
  return resolveUsageHostId(choice) === null && choice.hosts.some((host) => host.isConnecting);
}

/**
 * The host the Usage modal shows: the picked host while it is connected, even one that cannot
 * report usage so the modal says to update it; else the connected host the sidebar row reads; else
 * the first connected host.
 */
export function resolveUsageModalHostId(choice: UsageHostChoice): string | null {
  const connected = choice.hosts.filter((host) => host.isConnected);
  const picked = connected.find((host) => host.serverId === choice.pickedServerId);
  const reporting = resolveUsageHostId({ ...choice, hosts: connected });
  return picked?.serverId ?? reporting ?? connected[0]?.serverId ?? resolveUsageHostId(choice);
}

export interface UsageSnapshot {
  report: AvailableUsageReport;
  successfulAt: string;
  retained: boolean;
}

/** The latest successful values and their freshness, independent of the latest attempt's outcome. */
export function resolveUsageSnapshot(entry: UsageReportEntry): UsageSnapshot | null {
  if (entry.report.status === "available") {
    // COMPAT(usageSuccessfulAt): added in v0.12.0, remove after 2027-04-17 once daemon floor >= v0.12.0.
    // Old daemons expose only attempt time for available reports, never for failures.
    return {
      report: entry.report,
      successfulAt: entry.successfulAt ?? entry.fetchedAt,
      retained: false,
    };
  }
  // COMPAT(usageLastSuccessful): added in v0.12.0, remove after 2027-04-17 once daemon floor >= v0.12.0.
  // Older daemons cannot provide history; a failed attempt is never a successful update.
  const retained = entry.lastSuccessful;
  if (!retained) return null;
  return { report: retained.report, successfulAt: retained.fetchedAt, retained: true };
}

/** Current outcome owns messages; only a successful poll owns values and freshness. */
export function resolveUsageReport(entry: UsageReportEntry, t: TFunction, now = Date.now()) {
  const snapshot = resolveUsageSnapshot(entry);
  const messages = usageFailureMessages(entry, t, now);
  const deferredRetryAt =
    entry.report.status === "available" ? (entry.refreshDeferred?.retryAt ?? null) : null;
  const notice = usageNotice(entry, deferredRetryAt, t, now);
  if (!snapshot) {
    return {
      forecastAt: null,
      windows: [],
      balances: [],
      details: [],
      planLabel: null,
      successfulAt: null,
      retained: false,
      messages,
      deferredRetryAt,
      notice,
    };
  }
  const { report } = snapshot;
  return {
    forecastAt:
      !snapshot.retained && !entry.forecastStale
        ? (report.observedAt ?? snapshot.successfulAt)
        : null,
    windows: report.windows,
    balances: report.balances ?? [],
    details: report.details ?? [],
    planLabel: report.planLabel ?? null,
    successfulAt: snapshot.successfulAt,
    retained: snapshot.retained,
    messages,
    deferredRetryAt,
    notice,
  };
}

function usageNotice(
  entry: UsageReportEntry,
  deferredRetryAt: string | null,
  t: TFunction,
  now: number,
): string | null {
  if (entry.report.status === "not_fetched") {
    return t("providerUsage.notFetched", { source: entry.sourceLabel });
  }
  if (deferredRetryAt && entry.deferredRefreshAcknowledged) {
    return formatDeferredRetryLabel(deferredRetryAt, now, t);
  }
  return null;
}

/** Why the latest attempt failed, one line per login; empty unless it failed. */
function usageFailureMessages(entry: UsageReportEntry, t: TFunction, now: number): string[] {
  const { report } = entry;
  if (report.status !== "error" && report.status !== "unavailable") return [];
  if (entry.loginErrors)
    return entry.loginErrors.map(
      (login) => `${login.harness}: ${usageProblemText(login.report, t, now)}`,
    );
  // COMPAT(usageLoginErrors): added in v0.11.0, remove after 2027-04-05 once daemon floor >= v0.11.0.
  return [usageProblemText(report, t, now)];
}

function usageProblemText(
  report: Exclude<UsageReport, { status: "not_fetched" }>,
  t: TFunction,
  now: number,
): string {
  if (report.status === "error") {
    const retry = report.retryAt ? formatRetryLabel(report.retryAt, now, t) : null;
    return retry ? `${report.error} ${retry}` : report.error;
  }
  if (report.status === "unavailable") return usageCopy.problem(report.problem, new Date(), t);
  return "";
}
