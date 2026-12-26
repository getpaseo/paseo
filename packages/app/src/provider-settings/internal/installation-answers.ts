import type { QueryClient, QueryKey, QueryObserverResult } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type {
  ProviderInstallation,
  ProviderInstallationUpdateCheck,
} from "@getpaseo/protocol/messages";
import type {
  ProviderInstallationState,
  ProviderUpdatesState,
} from "@/components/provider-installation-section";
import { installationQueryKey, updateCheckQueryKey } from "@/data/provider-installation";
import { readMissingSecret } from "./instance-settings";

/** The provider an installation is read for, and what it takes to ask its host. */
export interface InstallationSubject {
  serverId: string;
  provider: string;
  /** The provider in the host's snapshot, or null until it arrives. */
  entry: Pick<ProviderSnapshotEntry, "instanceSettings"> | null;
  /** The host advertises `providerInstallation`. */
  supported: boolean;
  client: Pick<DaemonClient, "inspectProviderInstallation" | "checkProviderUpdates"> | null;
  disconnectedMessage: string;
}

/**
 * The host refuses to inspect, check or update a provider until its required secrets are set, so
 * the app neither asks about its installation nor shows it until then.
 */
function waitsForSecret({ entry }: InstallationSubject): boolean {
  return readMissingSecret(entry?.instanceSettings) !== null;
}

function asksAboutInstallation(subject: InstallationSubject): boolean {
  if (!subject.supported || subject.client === null) return false;
  return subject.entry !== null && !waitsForSecret(subject);
}

/** The saved settings an answer is for. A change to them is a new question for the host. */
function askedFor({ entry }: InstallationSubject) {
  const settings = entry?.instanceSettings;
  return settings ? { values: settings.values, secretStatus: settings.secretStatus } : null;
}

/**
 * A query function that takes the signal has its read cancelled once no screen asks for it. The
 * host still answers; the point is that an answer for earlier settings, or for a key since
 * cleared, never lands in the cache.
 */
interface CancelledWhenUnwatched {
  signal: AbortSignal;
}

export function installationQuery(subject: InstallationSubject, { refresh = false } = {}) {
  return {
    queryKey: [
      ...installationQueryKey(subject.serverId, subject.provider),
      askedFor(subject),
    ] as const,
    queryFn: async ({ signal: _signal }: CancelledWhenUnwatched) => {
      if (!subject.client) throw new Error(subject.disconnectedMessage);
      const result = await subject.client.inspectProviderInstallation(subject.provider, {
        refresh,
      });
      if (result.error) throw new Error(result.error);
      return result.installation;
    },
    enabled: asksAboutInstallation(subject),
    dataShape: "value" as const,
    // The host caches both answers, so reading on every open is cheap.
    staleTimeMs: 0,
  };
}

export function updateCheckQuery(
  subject: InstallationSubject,
  installation: ProviderInstallationState,
  { refresh = false } = {},
) {
  return {
    queryKey: [
      ...updateCheckQueryKey(subject.serverId, subject.provider),
      askedFor(subject),
    ] as const,
    queryFn: async ({ signal: _signal }: CancelledWhenUnwatched) => {
      if (!subject.client) throw new Error(subject.disconnectedMessage);
      const result = await subject.client.checkProviderUpdates(subject.provider, { refresh });
      if (result.error) throw new Error(result.error);
      return result.updateCheck;
    },
    enabled: asksAboutInstallation(subject) && isInstalled(installation),
    dataShape: "value" as const,
    staleTimeMs: 0,
  };
}

type Answer<Data> = Pick<QueryObserverResult<Data>, "data" | "error" | "fetchStatus" | "status">;

function isInstalled(installation: ProviderInstallationState): boolean {
  return (
    installation.status === "ready" && installation.installation?.inspection?.status === "installed"
  );
}

/**
 * The host's latest answer about one provider, whatever settings it was asked for, when that
 * answer was a success. The screen keeps it while the host is being asked again.
 */
function readLastSuccess<Data>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  succeeded: (data: Data) => boolean,
): { data: Data } | null {
  let latest: { at: number; success: { data: Data } | null } = { at: 0, success: null };
  for (const { state } of queryClient.getQueryCache().findAll({ queryKey })) {
    const at = Math.max(state.dataUpdatedAt, state.errorUpdatedAt);
    if (at === 0 || at < latest.at) continue;
    const data = state.data as Data;
    latest = { at, success: state.status === "success" && succeeded(data) ? { data } : null };
  }
  return latest.success;
}

const isInspection = (installation: ProviderInstallation | null) =>
  installation?.inspection?.status !== "error";

const isConclusive = (check: ProviderInstallationUpdateCheck | null) =>
  check?.status !== "error" && check?.status !== "unknown";

export function readInstallation(
  queryClient: QueryClient,
  subject: InstallationSubject,
  query: Answer<ProviderInstallation | null>,
): ProviderInstallationState {
  if (!subject.supported || waitsForSecret(subject)) return { status: "unsupported" };
  if (query.fetchStatus !== "idle") {
    const key = installationQueryKey(subject.serverId, subject.provider);
    const last = readLastSuccess(queryClient, key, isInspection);
    return last ? { status: "ready", installation: last.data } : { status: "loading" };
  }
  if (query.status === "pending") return { status: "loading" };
  if (query.status === "error") return { status: "error", message: query.error?.message ?? "" };
  return { status: "ready", installation: query.data ?? null };
}

/**
 * What Installation shows once the page needs no secret, while the host's snapshot still says it
 * does and nothing has been asked: the host's last answer, or else its place held.
 */
export function readBeforeAsking(
  queryClient: QueryClient,
  subject: InstallationSubject,
): { state: ProviderInstallationState; updates: ProviderUpdatesState } {
  if (!subject.supported)
    return { state: { status: "unsupported" }, updates: { status: "hidden" } };
  const inspection = readLastSuccess(
    queryClient,
    installationQueryKey(subject.serverId, subject.provider),
    isInspection,
  );
  const state: ProviderInstallationState = inspection
    ? { status: "ready", installation: inspection.data }
    : { status: "loading" };
  if (!isInstalled(state)) return { state, updates: { status: "hidden" } };
  const check = readLastSuccess(
    queryClient,
    updateCheckQueryKey(subject.serverId, subject.provider),
    isConclusive,
  );
  const updates: ProviderUpdatesState = check
    ? { status: "ready", updateCheck: check.data }
    : { status: "loading" };
  return { state, updates };
}

export function readUpdates(
  queryClient: QueryClient,
  subject: InstallationSubject,
  installation: ProviderInstallationState,
  query: Answer<ProviderInstallationUpdateCheck | null>,
): ProviderUpdatesState {
  if (!isInstalled(installation)) return { status: "hidden" };
  if (query.fetchStatus !== "idle") {
    const key = updateCheckQueryKey(subject.serverId, subject.provider);
    const last = readLastSuccess(queryClient, key, isConclusive);
    return last ? { status: "ready", updateCheck: last.data } : { status: "loading" };
  }
  if (query.status === "pending") return { status: "loading" };
  if (query.status === "error") return { status: "error", message: query.error?.message ?? "" };
  return { status: "ready", updateCheck: query.data ?? null };
}
