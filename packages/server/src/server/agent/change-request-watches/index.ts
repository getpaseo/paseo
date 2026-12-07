import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FORGE_IDS } from "@getpaseo/protocol/forge-manifest";
import type { Logger } from "pino";
import { z } from "zod";
import type { ChangeRequestRouter } from "../../../services/change-request-router.js";
import {
  changeRequestStatusSchema,
  type ChangeRequestSnapshot,
} from "../../../services/change-request-source.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import type {
  DaemonBackgroundWorkInput,
  DaemonBackgroundWorkKey,
} from "../background-work/index.js";
import { writeJsonFileAtomic } from "../../atomic-file.js";

const DIGEST_WINDOW_MS = 30_000;
const LEGACY_DEFAULT_FORGE = "github";
const LEGACY_INFERENCE_FORGES = ["github", "gitlab"] as const;
const persistedDigestSchema = z.object({
  id: z.string().min(1),
  recipients: z.array(
    z.object({
      agentId: z.string(),
      events: z.array(z.string()),
    }),
  ),
});
const persistedWatchGroupSchema = z.object({
  forge: z.string().min(1).optional(),
  url: z.url(),
  snapshot: changeRequestStatusSchema,
  seenActivity: z.array(z.string()),
  watchers: z.array(z.object({ agentId: z.string(), startedAt: z.string().optional() })),
  pendingDigest: persistedDigestSchema.optional(),
});
type PersistedDigest = z.infer<typeof persistedDigestSchema>;
type PersistedWatchGroup = z.infer<typeof persistedWatchGroupSchema>;
type WatchGroup = Omit<PersistedWatchGroup, "forge" | "pendingDigest"> & { forge: string };
type Watcher = WatchGroup["watchers"][number];
interface DigestWindow {
  id: string;
  dueAt: number;
  timer: NodeJS.Timeout | undefined;
  recipients: Map<string, string[]>;
  /** Snapshot/forge context kept only after a terminal update removes the active watch group. */
  terminalGroup?: WatchGroup;
}

interface Observation {
  stale: boolean;
  ready: Promise<ChangeRequestSnapshot>;
  release(): void;
}
interface Dependencies {
  router: ChangeRequestRouter;
  paseoHome: string;
  logger: Logger;
  isActive(agentId: string): Promise<boolean>;
  messages(): AgentMessageDelivery;
  backgroundWork: {
    setDaemonBackgroundWork(input: DaemonBackgroundWorkInput): void;
    removeDaemonBackgroundWork(key: DaemonBackgroundWorkKey): void;
  };
}

function backgroundWorkKey(agentId: string, url: string): DaemonBackgroundWorkKey {
  return { agentId, namespace: "change-request-watch", id: url };
}

function digestMessageId(digestId: string, recipientId: string): string {
  return `change-request-digest:${digestId}:${recipientId}`;
}

function formatDigestText(url: string, events: readonly string[]): string {
  return [`Paseo change request update for ${url}`, ...events].join("\n");
}

function serializeDigest(id: string, recipients: ReadonlyMap<string, string[]>): PersistedDigest {
  return {
    id,
    recipients: [...recipients.entries()].map(([agentId, events]) => ({ agentId, events })),
  };
}

function buildNextDigestWindow(params: {
  activeWindow: DigestWindow | undefined;
  reuseWindow: boolean;
  nextGroup: WatchGroup;
  watchers: readonly Watcher[];
  changes: readonly string[];
  observedAt: number;
}): DigestWindow {
  const { activeWindow, reuseWindow, nextGroup, watchers, changes, observedAt } = params;
  const recipients = new Map<string, string[]>();
  if (activeWindow) {
    for (const [agentId, events] of activeWindow.recipients) {
      recipients.set(agentId, [...events]);
    }
  }
  for (const { agentId } of watchers) {
    const events = recipients.get(agentId);
    if (events) events.push(...changes);
    else recipients.set(agentId, [...changes]);
  }
  return {
    id: reuseWindow ? activeWindow!.id : randomUUID(),
    dueAt: reuseWindow ? activeWindow!.dueAt : observedAt + DIGEST_WINDOW_MS,
    timer: undefined,
    recipients,
    ...(nextGroup.snapshot.state !== "open" ? { terminalGroup: nextGroup } : {}),
  };
}

function describeUpdate(group: WatchGroup, next: ChangeRequestSnapshot) {
  const previous = group.snapshot;
  const failed = new Set(
    previous.checks.filter((check) => check.state === "failed").map((check) => check.id),
  );
  const seen = new Set(group.seenActivity);
  const changes = next.checks
    .filter(
      (check) =>
        check.state === "failed" && (next.headSha !== previous.headSha || !failed.has(check.id)),
    )
    .map(
      (check) =>
        `Check failed on ${next.headSha}: ${JSON.stringify(check.name)}${check.url ? ` (${check.url})` : ""}`,
    );
  if (
    next.checksState === "passed" &&
    (previous.checksState !== "passed" || previous.headSha !== next.headSha)
  ) {
    changes.push(`Checks passed on ${next.headSha}.`);
  }
  for (const activity of next.activity) {
    if (seen.has(activity.id)) continue;
    changes.push(activity.message ?? `New ${activity.kind}: ${activity.url}`);
    seen.add(activity.id);
  }
  if (next.state !== "open") changes.push(`Change request ${next.state}.`);
  return { changes, seenActivity: [...seen] };
}

export type ChangeRequestWatches = ReturnType<typeof createChangeRequestWatches>;

export function createChangeRequestWatches(deps: Dependencies) {
  const file = join(deps.paseoHome, "change-request-watches.json");
  const groups = new Map<string, WatchGroup>();
  const unrestored: PersistedWatchGroup[] = [];
  const observations = new Map<string, Observation>();
  const registrations = new Map<string, number>();
  let mutations = Promise.resolve();
  const windows = new Map<string, DigestWindow>();
  let closed = false;
  let recoveryError: unknown;

  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function stopObserving(url: string): void {
    observations.get(url)?.release();
    observations.delete(url);
  }

  function buildPersistedRecords(
    nextGroups: ReadonlyMap<string, WatchGroup>,
    nextWindows: ReadonlyMap<string, DigestWindow>,
  ): PersistedWatchGroup[] {
    const records: PersistedWatchGroup[] = [];
    for (const group of nextGroups.values()) {
      if (!group.watchers.length) continue;
      const window = nextWindows.get(group.url);
      records.push(
        window && window.recipients.size
          ? { ...group, pendingDigest: serializeDigest(window.id, window.recipients) }
          : group,
      );
    }
    for (const [url, window] of nextWindows) {
      if (!window.recipients.size) continue;
      if (nextGroups.get(url)?.watchers.length) continue;
      if (!window.terminalGroup) continue;
      records.push({
        ...window.terminalGroup,
        watchers: [],
        pendingDigest: serializeDigest(window.id, window.recipients),
      });
    }
    records.push(...unrestored);
    return records;
  }

  function scheduleWindowTimer(url: string, window: DigestWindow): void {
    if (closed) return;
    if (window.timer) clearTimeout(window.timer);
    const timer = setTimeout(
      () => {
        void serialize(async () => {
          await handOff(url, window);
        }).catch((err) =>
          deps.logger.warn({ err, url }, "Could not enqueue change request updates"),
        );
      },
      Math.max(0, window.dueAt - Date.now()),
    );
    timer.unref();
    window.timer = timer;
  }

  async function enqueueRecipients(
    url: string,
    digestId: string,
    recipients: ReadonlyMap<string, string[]>,
  ): Promise<{ enqueued: number; failed: Map<string, string[]> }> {
    let enqueued = 0;
    const failed = new Map<string, string[]>();
    for (const [recipientId, events] of recipients) {
      if (!events.length) continue;
      try {
        await deps.messages().enqueue({
          recipientId,
          messageId: digestMessageId(digestId, recipientId),
          source: { kind: "change-request-update", url },
          text: formatDigestText(url, events),
          unarchive: false,
        });
        enqueued += 1;
      } catch (err) {
        failed.set(recipientId, events);
        deps.logger.warn({ err, url, recipientId }, "Could not enqueue change request update");
      }
    }
    return { enqueued, failed };
  }

  async function flushWindow(
    url: string,
    window: DigestWindow,
    options: { reschedule: boolean },
  ): Promise<boolean> {
    if (window.timer) {
      clearTimeout(window.timer);
      window.timer = undefined;
    }
    const { enqueued, failed } = await enqueueRecipients(url, window.id, window.recipients);
    if (failed.size) {
      window.recipients = failed;
      if (enqueued > 0) {
        // Rotate the digest id so already-enqueued recipients do not collide if a new event
        // coalesces into this retry window while their previous message is still queued.
        window.id = randomUUID();
      }
      if (options.reschedule && !closed) {
        window.dueAt = Date.now() + DIGEST_WINDOW_MS;
        scheduleWindowTimer(url, window);
      }
      return enqueued > 0;
    }
    windows.delete(url);
    return true;
  }

  async function handOff(url: string, window: DigestWindow): Promise<void> {
    if (windows.get(url) !== window) return;
    const changed = await flushWindow(url, window, { reschedule: true });
    if (changed) {
      try {
        await writeJsonFileAtomic(file, buildPersistedRecords(groups, windows));
      } catch (err) {
        deps.logger.warn({ err, url, file }, "Could not persist change request digest handoff");
      }
    }
  }

  async function flushAllWindows(): Promise<void> {
    if (!windows.size) return;
    let changed = false;
    for (const [url, window] of windows) {
      if (await flushWindow(url, window, { reschedule: false })) {
        changed = true;
      }
    }
    if (changed) {
      try {
        await writeJsonFileAtomic(file, buildPersistedRecords(groups, windows));
      } catch (err) {
        deps.logger.warn({ err, file }, "Could not persist change request digest flush");
      }
    }
  }

  function buildWindowWithdrawals(
    agentId: string,
    matches: (url: string) => boolean,
  ): { updates: Map<string, DigestWindow | null>; withdrawnUrl: string | undefined } {
    const updates = new Map<string, DigestWindow | null>();
    let withdrawnUrl: string | undefined;
    for (const [url, window] of windows) {
      if (!window.recipients.has(agentId) || !matches(url)) continue;
      withdrawnUrl ??= url;
      const recipients = new Map(window.recipients);
      recipients.delete(agentId);
      if (recipients.size) {
        updates.set(url, { ...window, timer: undefined, recipients });
      } else {
        updates.set(url, null);
      }
    }
    return { updates, withdrawnUrl };
  }

  function withdrawQueued(agentId: string, matches: (url: string) => boolean): string | undefined {
    let withdrawn: string | undefined;
    deps.messages().withdrawPending(agentId, (source) => {
      if (source.kind !== "change-request-update" || !matches(source.url)) return false;
      withdrawn ??= source.url;
      return true;
    });
    return withdrawn;
  }

  async function withdrawByInput(agentId: string, input: string): Promise<string | undefined> {
    const trimmed = input.trim();
    const candidates = new Set([trimmed]);
    for (const forge of FORGE_IDS) {
      const source = deps.router.source(forge);
      if (!source) continue;
      try {
        candidates.add(source.resolve(trimmed));
      } catch {
        // This source does not recognize the URL.
      }
    }
    const matches = (url: string) => candidates.has(url);
    const { updates: windowUpdates, withdrawnUrl } = buildWindowWithdrawals(agentId, matches);
    if (windowUpdates.size) {
      await commit([], windowUpdates);
    }
    const withdrawnQueued = withdrawQueued(agentId, matches);
    return withdrawnUrl ?? withdrawnQueued;
  }

  async function commit(
    updates: WatchGroup[],
    windowUpdates?: ReadonlyMap<string, DigestWindow | null>,
  ): Promise<void> {
    const nextGroups = new Map(groups);
    for (const group of updates) nextGroups.set(group.url, group);
    const nextWindows = new Map(windows);
    if (windowUpdates) {
      for (const [url, nextWindow] of windowUpdates) {
        if (nextWindow && nextWindow.recipients.size) nextWindows.set(url, nextWindow);
        else nextWindows.delete(url);
      }
    }
    await writeJsonFileAtomic(file, buildPersistedRecords(nextGroups, nextWindows));
    for (const group of updates) {
      const previous = groups.get(group.url);
      // An in-flight subscription still needs the committed baseline and its observation.
      if (group.watchers.length || registrations.has(group.url)) {
        groups.set(group.url, group);
      } else {
        groups.delete(group.url);
        stopObserving(group.url);
      }
      syncBackgroundWork(group, previous?.watchers);
    }
    if (windowUpdates) {
      for (const [url, nextWindow] of windowUpdates) {
        const previous = windows.get(url);
        if (previous && previous !== nextWindow && previous.timer) {
          clearTimeout(previous.timer);
          previous.timer = undefined;
        }
        if (nextWindow && nextWindow.recipients.size) {
          windows.set(url, nextWindow);
          scheduleWindowTimer(url, nextWindow);
        } else {
          windows.delete(url);
        }
      }
    }
  }

  function describeWatch(forge: string, url: string): string {
    const source = deps.router.source(forge);
    if (!source) return url;
    try {
      return source.describe(url);
    } catch {
      return url;
    }
  }

  function syncBackgroundWork(
    { forge, url, watchers }: WatchGroup,
    previous: Watcher[] = [],
  ): void {
    if (previous === watchers) return;
    const current = new Set(watchers);
    for (const watcher of previous) {
      if (!current.has(watcher)) {
        deps.backgroundWork.removeDaemonBackgroundWork(backgroundWorkKey(watcher.agentId, url));
      }
    }
    const existing = new Set(previous);
    for (const watcher of watchers) {
      if (existing.has(watcher)) continue;
      deps.backgroundWork.setDaemonBackgroundWork({
        ...backgroundWorkKey(watcher.agentId, url),
        kind: "monitor",
        // A watch waits on the forge, like a heartbeat waits on its cron: listed, not Running.
        countsAsRunning: false,
        description: describeWatch(forge, url),
        startedAt: watcher.startedAt ?? new Date().toISOString(),
        stop: async () => {
          await unsubscribe(watcher.agentId, url, watcher);
        },
      });
    }
  }

  function observe(forge: string, url: string): Observation {
    const existing = observations.get(url);
    if (existing) return existing;
    const source = deps.router.source(forge);
    if (!source) {
      throw new Error(`Change request watches are not supported for ${forge}.`);
    }
    let resolve!: (snapshot: ChangeRequestSnapshot) => void;
    let reject!: (error: unknown) => void;
    const ready = new Promise<ChangeRequestSnapshot>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    void ready.catch(() => undefined);
    const release = source.observe(url, {
      knownActivity: () => new Set(groups.get(url)?.seenActivity),
      snapshot: (snapshot) =>
        serialize(async () => {
          if (closed || observations.get(url) !== observation) return;
          const group = groups.get(url);
          if (!group) {
            observation.stale = false;
            resolve(snapshot);
            return;
          }
          const { changes, seenActivity } = describeUpdate(group, snapshot);
          const { activity: _activity, ...status } = snapshot;
          if (!changes.length) {
            if (JSON.stringify(status) !== JSON.stringify(group.snapshot)) {
              await commit([{ ...group, snapshot: status }]);
            }
            observation.stale = false;
            resolve(snapshot);
            return;
          }
          const observedAt = Date.now();
          const currentWindow = windows.get(url);
          const wasOverdue = Boolean(currentWindow && observedAt >= currentWindow.dueAt);
          if (currentWindow && wasOverdue) {
            await handOff(url, currentWindow);
            if (closed || observations.get(url) !== observation) return;
          }
          const nextGroup: WatchGroup = {
            ...group,
            snapshot: status,
            seenActivity,
            watchers: status.state === "open" ? group.watchers : [],
          };
          const nextWindow = buildNextDigestWindow({
            activeWindow: windows.get(url),
            reuseWindow: Boolean(windows.get(url) && !wasOverdue),
            nextGroup,
            watchers: group.watchers,
            changes,
            observedAt,
          });
          await commit([nextGroup], new Map([[url, nextWindow]]));
          observation.stale = false;
          resolve(snapshot);
          if (snapshot.state !== "open") stopObserving(url);
        }).catch((error) => {
          reject(error);
          throw error;
        }),
      error(error) {
        if (!observation.stale) {
          deps.logger.warn({ err: error, url, forge }, "Change request observation became stale");
        }
        observation.stale = true;
        if (!groups.has(url)) {
          reject(error);
          stopObserving(url);
        }
        deps.logger.debug({ err: error, url, forge }, "Change request observation failed");
      },
    });
    const observation: Observation = {
      stale: true,
      ready,
      release() {
        reject(new Error("Change request observation ended"));
        release();
      },
    };
    observations.set(url, observation);
    return observation;
  }

  function matchActiveGroup(input: string): { forge: string; url: string } | null {
    const trimmed = input.trim();
    const direct = groups.get(trimmed);
    if (direct) return { forge: direct.forge, url: direct.url };
    const sourcesTried = new Set<string>();
    for (const group of groups.values()) {
      if (sourcesTried.has(group.forge)) continue;
      sourcesTried.add(group.forge);
      const source = deps.router.source(group.forge);
      if (!source) continue;
      try {
        const canonical = source.resolve(trimmed);
        const matched = groups.get(canonical);
        if (matched && matched.forge === group.forge) {
          return { forge: matched.forge, url: matched.url };
        }
      } catch {
        // Input did not belong to this forge.
      }
    }
    return null;
  }

  function subscribe(agentId: string, input: string) {
    if (closed) return Promise.reject(new Error("Change request watches are closed"));
    if (recoveryError) {
      return Promise.reject(
        new Error("Change request watches could not recover.", { cause: recoveryError }),
      );
    }
    const active = matchActiveGroup(input);
    if (active) {
      return subscribeResolved(agentId, active.forge, active.url);
    }
    return deps.router
      .resolve(input)
      .then(({ forge, url }) => subscribeResolved(agentId, forge, url));
  }

  function subscribeResolved(agentId: string, forge: string, url: string) {
    registrations.set(url, (registrations.get(url) ?? 0) + 1);
    const existing = groups.get(url);
    const finish = () => {
      const remaining = registrations.get(url)! - 1;
      if (remaining) {
        registrations.set(url, remaining);
      } else {
        registrations.delete(url);
        if (!groups.get(url)?.watchers.length) {
          groups.delete(url);
          stopObserving(url);
        }
      }
    };
    const commitSubscription = (initial: ChangeRequestSnapshot) =>
      serialize(async () => {
        if (closed || !(await deps.isActive(agentId))) throw new Error("Agent is no longer active");
        const group = groups.get(url);
        const { activity, ...initialStatus } = initial;
        const snapshot = group?.snapshot ?? initialStatus;
        const subscribed = snapshot.state === "open";
        if (subscribed && !group?.watchers.some((watcher) => watcher.agentId === agentId)) {
          await commit([
            {
              forge: group?.forge ?? forge,
              url,
              snapshot,
              seenActivity: group?.seenActivity ?? activity.map(({ id }) => id),
              watchers: [
                ...(group?.watchers ?? []),
                { agentId, startedAt: new Date().toISOString() },
              ],
            },
          ]);
        }
        return {
          url,
          state: snapshot.state,
          headSha: snapshot.headSha,
          checksState: snapshot.checksState,
          checks: snapshot.checks,
          reviewDecision: snapshot.reviewDecision,
          subscribed,
          stale: observations.get(url)?.stale ?? Boolean(existing),
        };
      });
    const pending = existing
      ? commitSubscription({ ...existing.snapshot, activity: [] })
      : observe(forge, url).ready.then(commitSubscription);
    return pending.finally(finish);
  }

  function unsubscribe(agentId: string, url: string, expected?: Watcher) {
    return serialize(async () => {
      const group = groups.get(url);
      const watcher = group?.watchers.find((entry) => entry.agentId === agentId);
      // Stop can wait behind an unsubscribe and a new subscription for the same PR.
      if (expected && watcher !== expected) {
        throw new Error("Background work is no longer available to stop");
      }
      const groupUpdates =
        group && watcher
          ? [{ ...group, watchers: group.watchers.filter((entry) => entry.agentId !== agentId) }]
          : [];
      const { updates: windowUpdates, withdrawnUrl } = buildWindowWithdrawals(
        agentId,
        (address) => address === url,
      );
      if (groupUpdates.length || windowUpdates.size) {
        await commit(groupUpdates, windowUpdates);
      }
      const withdrawnQueued = withdrawQueued(agentId, (address) => address === url);
      return { url, removed: Boolean(watcher || withdrawnUrl || withdrawnQueued) };
    });
  }

  function archive(agentId: string): Promise<void> {
    return serialize(async () => {
      if (closed) return;
      withdrawQueued(agentId, () => true);
      const groupUpdates: WatchGroup[] = [];
      for (const group of groups.values()) {
        const watchers = group.watchers.filter((watcher) => watcher.agentId !== agentId);
        if (watchers.length !== group.watchers.length) groupUpdates.push({ ...group, watchers });
      }
      const { updates: windowUpdates } = buildWindowWithdrawals(agentId, () => true);
      if (groupUpdates.length || windowUpdates.size) {
        await commit(groupUpdates, windowUpdates);
      }
    });
  }

  function inferLegacyForge(url: string): string {
    for (const candidate of LEGACY_INFERENCE_FORGES) {
      const source = deps.router.source(candidate);
      if (!source) continue;
      try {
        source.resolve(url);
        return candidate;
      } catch {
        // URL does not match this forge's canonical path shape.
      }
    }
    return LEGACY_DEFAULT_FORGE;
  }

  async function recoverPendingDigest(
    group: WatchGroup,
    pendingDigest: PersistedDigest,
    checkActive: (agentId: string) => Promise<boolean>,
  ): Promise<{ dirty: boolean; failedId: string; failed: Map<string, string[]> }> {
    let dirty = false;
    const activeRecipients = new Map<string, string[]>();
    for (const entry of pendingDigest.recipients) {
      if (!entry.events.length || !(await checkActive(entry.agentId))) {
        dirty = true;
        continue;
      }
      activeRecipients.set(entry.agentId, [...entry.events]);
    }
    if (!activeRecipients.size) {
      return { dirty: true, failedId: pendingDigest.id, failed: new Map() };
    }
    const { enqueued, failed } = await enqueueRecipients(
      group.url,
      pendingDigest.id,
      activeRecipients,
    );
    return {
      dirty: dirty || enqueued > 0 || !failed.size,
      failedId: enqueued > 0 ? randomUUID() : pendingDigest.id,
      failed,
    };
  }

  async function filterActiveWatchers(
    watchers: readonly Watcher[],
    checkActive: (agentId: string) => Promise<boolean>,
  ): Promise<Watcher[]> {
    const activeWatchers: Watcher[] = [];
    for (const watcher of watchers) {
      if (await checkActive(watcher.agentId)) activeWatchers.push(watcher);
    }
    return activeWatchers;
  }

  async function restoreRecord(
    record: PersistedWatchGroup,
    checkActive: (agentId: string) => Promise<boolean>,
    state: {
      active: WatchGroup[];
      recoveredWindows: Array<{ url: string; window: DigestWindow }>;
    },
  ): Promise<boolean> {
    const { pendingDigest, ...rest } = record;
    const group: WatchGroup = {
      ...rest,
      forge: record.forge ?? inferLegacyForge(record.url),
    };
    const watchers =
      group.snapshot.state === "open"
        ? await filterActiveWatchers(group.watchers, checkActive)
        : [];
    let dirty = group.snapshot.state !== "open" || watchers.length !== group.watchers.length;
    const supported = Boolean(deps.router.source(group.forge));
    let failedDigest: PersistedDigest | undefined;
    if (pendingDigest) {
      const recovered = await recoverPendingDigest(group, pendingDigest, checkActive);
      dirty ||= recovered.dirty;
      if (recovered.failed.size && watchers.length && !supported) {
        failedDigest = serializeDigest(recovered.failedId, recovered.failed);
      } else if (recovered.failed.size) {
        state.recoveredWindows.push({
          url: group.url,
          window: {
            id: recovered.failedId,
            dueAt: Date.now() + DIGEST_WINDOW_MS,
            timer: undefined,
            recipients: recovered.failed,
            ...(watchers.length === 0 ? { terminalGroup: { ...group, watchers: [] } } : {}),
          },
        });
      }
    }
    if (!watchers.length) return dirty;
    const nextGroup = { ...group, watchers };
    if (!supported) {
      deps.logger.warn(
        { forge: nextGroup.forge, url: nextGroup.url },
        "Skipping persisted change request watch for unsupported forge",
      );
      unrestored.push(failedDigest ? { ...nextGroup, pendingDigest: failedDigest } : nextGroup);
      return dirty;
    }
    state.active.push(nextGroup);
    return dirty;
  }

  return {
    async start() {
      const state: {
        active: WatchGroup[];
        recoveredWindows: Array<{ url: string; window: DigestWindow }>;
      } = { active: [], recoveredWindows: [] };
      const activeCache = new Map<string, boolean>();
      const checkActive = async (agentId: string): Promise<boolean> => {
        const cached = activeCache.get(agentId);
        if (cached !== undefined) return cached;
        const result = await deps.isActive(agentId);
        activeCache.set(agentId, result);
        return result;
      };
      let dirty = false;
      try {
        const stored = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "[]";
          throw error;
        });
        const restored = z.array(persistedWatchGroupSchema).parse(JSON.parse(stored));
        for (const record of restored) {
          if (await restoreRecord(record, checkActive, state)) dirty = true;
        }
      } catch (error) {
        recoveryError = error;
        deps.logger.error({ err: error, file }, "Could not recover change request watches");
        return;
      }
      for (const group of state.active) {
        groups.set(group.url, group);
      }
      for (const { url, window } of state.recoveredWindows) {
        windows.set(url, window);
        scheduleWindowTimer(url, window);
      }
      if (dirty) {
        try {
          await writeJsonFileAtomic(file, buildPersistedRecords(groups, windows));
        } catch (error) {
          deps.logger.warn({ err: error, file }, "Could not prune archived change request watches");
        }
      }
      if (closed) return;
      for (const group of state.active) {
        syncBackgroundWork(group);
        try {
          observe(group.forge, group.url);
        } catch (error) {
          deps.logger.warn(
            { err: error, forge: group.forge, url: group.url },
            "Could not start observing restored change request watch",
          );
        }
      }
    },
    subscribe,
    async unsubscribe(agentId: string, input: string) {
      const active = matchActiveGroup(input);
      if (active) return unsubscribe(agentId, active.url);
      const withdrawn = await serialize(async () => withdrawByInput(agentId, input));
      if (withdrawn) return { url: withdrawn, removed: true };
      const { url } = await deps.router.resolve(input);
      return unsubscribe(agentId, url);
    },
    archive,
    async close() {
      closed = true;
      for (const window of windows.values()) {
        if (window.timer) {
          clearTimeout(window.timer);
          window.timer = undefined;
        }
      }
      for (const url of observations.keys()) stopObserving(url);
      await serialize(async () => {
        await flushAllWindows();
      });
    },
  };
}
