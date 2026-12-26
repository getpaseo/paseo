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

// Match the daemon's ProviderInstallations cache TTLs so tapping between providers reuses warm
// answers without redundant inspect/update RPCs. Explicit Refresh, Update, and Settings Save
// bypass or invalidate these caches.
const INSPECT_CACHE_MS = 30_000;
const UPDATE_CHECK_CACHE_MS = 60 * 60_000;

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

type InstallationClient = Pick<
  DaemonClient,
  "inspectProviderInstallation" | "checkProviderUpdates"
>;

export function installationQuery(subject: InstallationSubject, { refresh = false } = {}) {
  return {
    serverId: subject.serverId,
    queryKey: [
      ...installationQueryKey(subject.serverId, subject.provider),
      askedFor(subject),
    ] as const,
    read: async (client: InstallationClient, { signal: _signal }: CancelledWhenUnwatched) => {
      const result = await client.inspectProviderInstallation(subject.provider, {
        refresh,
      });
      if (result.error) throw new Error(result.error);
      return result.installation;
    },
    enabled: asksAboutInstallation(subject),
    dataShape: "value" as const,
    staleTimeMs: INSPECT_CACHE_MS,
    // Override `withFreshness`'s default `"always"` so warm cache reads trigger 0 mount RPCs.
    refetchOnMount: true,
    refetchOnWindowFocus: false,
  };
}

export function updateCheckQuery(
  subject: InstallationSubject,
  installation: ProviderInstallationState,
  { refresh = false } = {},
) {
  return {
    serverId: subject.serverId,
    queryKey: [
      ...updateCheckQueryKey(subject.serverId, subject.provider),
      askedFor(subject),
    ] as const,
    read: async (client: InstallationClient, { signal: _signal }: CancelledWhenUnwatched) => {
      const result = await client.checkProviderUpdates(subject.provider, { refresh });
      if (result.error) throw new Error(result.error);
      return result.updateCheck;
    },
    enabled: asksAboutInstallation(subject) && isInstalled(installation),
    dataShape: "value" as const,
    staleTimeMs: UPDATE_CHECK_CACHE_MS,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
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

/** What Installation shows while the host is being asked: its last answer, or its place held. */
function readMeanwhile(
  queryClient: QueryClient,
  subject: InstallationSubject,
): ProviderInstallationState {
  const key = installationQueryKey(subject.serverId, subject.provider);
  const last = readLastSuccess(queryClient, key, isInspection);
  return last ? { status: "ready", installation: last.data } : { status: "loading" };
}

function readUpdatesMeanwhile(
  queryClient: QueryClient,
  subject: InstallationSubject,
  installation: ProviderInstallationState,
): ProviderUpdatesState {
  if (!isInstalled(installation)) return { status: "hidden" };
  const key = updateCheckQueryKey(subject.serverId, subject.provider);
  const last = readLastSuccess(queryClient, key, isConclusive);
  return last ? { status: "ready", updateCheck: last.data } : { status: "loading" };
}

export function readInstallation(
  queryClient: QueryClient,
  subject: InstallationSubject,
  query: Answer<ProviderInstallation | null>,
): ProviderInstallationState {
  if (!subject.supported || waitsForSecret(subject)) return { status: "unsupported" };
  if (query.fetchStatus !== "idle") return readMeanwhile(queryClient, subject);
  if (query.status === "pending") return { status: "loading" };
  if (query.status === "error") return { status: "error", message: query.error?.message ?? "" };
  return { status: "ready", installation: query.data ?? null };
}

/**
 * What Installation shows once the page needs no secret, while the host's snapshot still says it
 * does and nothing has been asked yet.
 */
export function readBeforeAsking(
  queryClient: QueryClient,
  subject: InstallationSubject,
): { state: ProviderInstallationState; updates: ProviderUpdatesState } {
  if (!subject.supported)
    return { state: { status: "unsupported" }, updates: { status: "hidden" } };
  const state = readMeanwhile(queryClient, subject);
  return { state, updates: readUpdatesMeanwhile(queryClient, subject, state) };
}

export function readUpdates(
  queryClient: QueryClient,
  subject: InstallationSubject,
  installation: ProviderInstallationState,
  query: Answer<ProviderInstallationUpdateCheck | null>,
): ProviderUpdatesState {
  if (!isInstalled(installation)) return { status: "hidden" };
  if (query.fetchStatus !== "idle") {
    return readUpdatesMeanwhile(queryClient, subject, installation);
  }
  if (query.status === "pending") return { status: "loading" };
  if (query.status === "error") return { status: "error", message: query.error?.message ?? "" };
  return { status: "ready", updateCheck: query.data ?? null };
}
