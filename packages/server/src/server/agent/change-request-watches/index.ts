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
import { fingerprintRequest, type MessageReceipts } from "../../message-receipts/index.js";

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
  activityUpdatedAt: z.record(z.string(), z.string()).optional(),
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
  /** Watch baseline metadata so the pending digest stays durable even after all watchers leave. */
  group: WatchGroup;
  /** True when recovered from disk so retries still check completed delivery receipts. */
  checkReceipts?: boolean;
}

interface RecoveryState {
  active: WatchGroup[];
  recoveredWindows: Array<{ url: string; window: DigestWindow }>;
  flushedDigestUrls: string[];
}

function isJsonOmittedValue(value: unknown): boolean {
  const type = typeof value;
  return type === "undefined" || type === "function" || type === "symbol";
}

function isJsonNull(value: unknown): boolean {
  return value === null || (typeof value === "number" && !Number.isFinite(value));
}

function areJsonArraysEqual(arrA: unknown[], arrB: unknown[]): boolean {
  if (arrA.length !== arrB.length) {
    return false;
  }
  for (let i = 0; i < arrA.length; i += 1) {
    const valueA = isJsonOmittedValue(arrA[i]) ? null : arrA[i];
    const valueB = isJsonOmittedValue(arrB[i]) ? null : arrB[i];
    if (!areJsonValuesEqual(valueA, valueB)) {
      return false;
    }
  }
  return true;
}

function areJsonObjectsEqual(
  objA: Record<string, unknown>,
  objB: Record<string, unknown>,
): boolean {
  let countA = 0;
  for (const key in objA) {
    if (!Object.hasOwn(objA, key)) {
      continue;
    }
    const valueA = objA[key];
    if (isJsonOmittedValue(valueA)) {
      continue;
    }
    countA += 1;
    if (!Object.hasOwn(objB, key)) {
      return false;
    }
    const valueB = objB[key];
    if (isJsonOmittedValue(valueB) || !areJsonValuesEqual(valueA, valueB)) {
      return false;
    }
  }
  let countB = 0;
  for (const key in objB) {
    if (!Object.hasOwn(objB, key) || isJsonOmittedValue(objB[key])) {
      continue;
    }
    countB += 1;
    if (countB > countA) {
      return false;
    }
  }
  return countA === countB;
}

function areJsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }
  if (isJsonNull(a) && isJsonNull(b)) {
    return true;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) {
    return false;
  }
  return aIsArray
    ? areJsonArraysEqual(a as unknown[], b as unknown[])
    : areJsonObjectsEqual(a as Record<string, unknown>, b as Record<string, unknown>);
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
  receipts?(): Pick<MessageReceipts, "accept">;
  backgroundWork: {
    setDaemonBackgroundWork(input: DaemonBackgroundWorkInput): void;
    removeDaemonBackgroundWork(key: DaemonBackgroundWorkKey): void;
  };
}

function backgroundWorkKey(agentId: string, url: string): DaemonBackgroundWorkKey {
  return { agentId, namespace: "change-request-watch", id: url };
}

function digestMessageId(input: { digestId: string; recipientId: string }): string {
  return `change-request-digest:${input.digestId}:${input.recipientId}`;
}

function formatDigestText(input: { url: string; events: readonly string[] }): string {
  return [`Paseo change request update for ${input.url}`, ...input.events].join("\n");
}

function serializeDigest(input: {
  id: string;
  recipients: ReadonlyMap<string, string[]>;
}): PersistedDigest {
  return {
    id: input.id,
    recipients: [...input.recipients.entries()].map(([agentId, events]) => ({ agentId, events })),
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
    group: { ...nextGroup, watchers: [] },
  };
}

function hasPendingChecks(
  snapshot: Pick<ChangeRequestSnapshot, "checksState" | "checks">,
): boolean {
  return (
    snapshot.checksState === "pending" || snapshot.checks.some((check) => check.state === "pending")
  );
}

function describeCheckUpdates(
  previous: WatchGroup["snapshot"],
  next: ChangeRequestSnapshot,
): string[] {
  const failed = new Set(
    previous.checks.filter((check) => check.state === "failed").map((check) => check.id),
  );
  const failedChecks = next.checks
    .filter(
      (check) =>
        check.state === "failed" && (next.headSha !== previous.headSha || !failed.has(check.id)),
    )
    .map(
      (check) =>
        `Check failed on ${next.headSha}: ${JSON.stringify(check.name)}${check.url ? ` (${check.url})` : ""}`,
    );
  const changes = [...failedChecks];
  if (
    next.checksState === "passed" &&
    (previous.checksState !== "passed" || previous.headSha !== next.headSha)
  ) {
    changes.push(`Checks passed on ${next.headSha}.`);
  } else if (
    !failedChecks.length &&
    next.headSha === previous.headSha &&
    next.checksState === "failed" &&
    hasPendingChecks(previous) &&
    !hasPendingChecks(next)
  ) {
    changes.push(`Checks settled with failures on ${next.headSha}.`);
  }
  return changes;
}

function describeActivityUpdates(group: WatchGroup, activities: ChangeRequestSnapshot["activity"]) {
  const seen = new Set(group.seenActivity);
  const activityUpdatedAt = { ...group.activityUpdatedAt };
  const changes: string[] = [];
  let reconciledLegacyActivity = false;
  for (const activity of activities) {
    const known = seen.has(activity.id);
    const previousRevision = activityUpdatedAt[activity.id];
    const revised =
      activity.updatedAt !== undefined &&
      (previousRevision === undefined || activity.updatedAt > previousRevision);
    if (known && !revised) continue;
    if (known && previousRevision === undefined) {
      // An ID-only baseline cannot tell which edits happened before upgrade.
      // Reconcile once per watch, rather than replaying every historical comment.
      reconciledLegacyActivity = true;
    } else {
      changes.push(
        activity.message ?? `${known ? "Updated" : "New"} ${activity.kind}: ${activity.url}`,
      );
    }
    seen.add(activity.id);
    if (activity.updatedAt !== undefined) activityUpdatedAt[activity.id] = activity.updatedAt;
  }
  if (reconciledLegacyActivity) {
    changes.push(
      `Existing review activity reconciled after watcher upgrade; recheck current status: ${group.url}`,
    );
  }
  return { changes, seenActivity: [...seen], activityUpdatedAt };
}

function collectActivityRevisions(
  activities: ChangeRequestSnapshot["activity"],
): Record<string, string> {
  const revisions: Record<string, string> = {};
  for (const item of activities) {
    if (item.updatedAt !== undefined) {
      revisions[item.id] = item.updatedAt;
    }
  }
  return revisions;
}

function describeUpdate(group: WatchGroup, next: ChangeRequestSnapshot) {
  const checkChanges = describeCheckUpdates(group.snapshot, next);
  const activity = describeActivityUpdates(group, next.activity);
  const changes = [...checkChanges, ...activity.changes];
  if (next.state !== "open") changes.push(`Change request ${next.state}.`);
  return {
    changes,
    seenActivity: activity.seenActivity,
    activityUpdatedAt: activity.activityUpdatedAt,
  };
}

export type ChangeRequestWatches = ReturnType<typeof createChangeRequestWatches>;

export function createChangeRequestWatches(deps: Dependencies) {
  const file = join(deps.paseoHome, "change-request-watches.json");
  const groups = new Map<string, WatchGroup>();
  const unrestored: WatchGroup[] = [];
  const observations = new Map<string, Observation>();
  const registrations = new Map<string, number>();
  let mutations = Promise.resolve();
  const windows = new Map<string, DigestWindow>();
  /** URLs whose handed-off digest failed to clear from disk and must be rewritten before withdrawal or shutdown. */
  const staleDigestUrls = new Set<string>();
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

  function buildPersistedRecords(input: {
    nextGroups: ReadonlyMap<string, WatchGroup>;
    nextWindows: ReadonlyMap<string, DigestWindow>;
  }): PersistedWatchGroup[] {
    const { nextGroups, nextWindows } = input;
    const records: PersistedWatchGroup[] = [];
    const persistedUrls = new Set<string>();
    const appendGroup = (group: WatchGroup): void => {
      persistedUrls.add(group.url);
      const window = nextWindows.get(group.url);
      records.push(
        window && window.recipients.size
          ? {
              ...group,
              pendingDigest: serializeDigest({ id: window.id, recipients: window.recipients }),
            }
          : group,
      );
    };
    for (const group of nextGroups.values()) {
      if (!group.watchers.length) continue;
      appendGroup(group);
    }
    for (const group of unrestored) {
      appendGroup(group);
    }
    for (const [url, window] of nextWindows) {
      if (!window.recipients.size || persistedUrls.has(url)) continue;
      records.push({
        ...window.group,
        watchers: [],
        pendingDigest: serializeDigest({ id: window.id, recipients: window.recipients }),
      });
    }
    return records;
  }

  function scheduleWindowTimer(input: { url: string; window: DigestWindow }): void {
    const { url, window } = input;
    if (closed) return;
    if (window.timer) clearTimeout(window.timer);
    const timer = setTimeout(
      () => {
        void serialize(async () => {
          await handOff({ url, window });
        }).catch((err) =>
          deps.logger.warn({ err, url }, "Could not enqueue change request updates"),
        );
      },
      Math.max(0, window.dueAt - Date.now()),
    );
    timer.unref();
    window.timer = timer;
  }

  async function enqueueRecipients(input: {
    url: string;
    digestId: string;
    recipients: ReadonlyMap<string, string[]>;
    checkReceipts: boolean;
  }): Promise<{ enqueued: number; failed: Map<string, string[]> }> {
    const { url, digestId, recipients, checkReceipts } = input;
    let enqueued = 0;
    const failed = new Map<string, string[]>();
    for (const [recipientId, events] of recipients) {
      if (!events.length) continue;
      const messageId = digestMessageId({ digestId, recipientId });
      const text = formatDigestText({ url, events });
      const request = { kind: "change-request-update", url, text };
      const fingerprint = fingerprintRequest(request);
      const admit = async () => {
        await deps.messages().enqueue({
          recipientId,
          messageId,
          fingerprint,
          source: { kind: "change-request-update", url },
          text,
          unarchive: false,
        });
      };
      try {
        if (checkReceipts && deps.receipts) {
          await deps.receipts().accept({ agentId: recipientId, messageId, request, admit });
        } else {
          await admit();
        }
        enqueued += 1;
      } catch (err) {
        failed.set(recipientId, events);
        deps.logger.warn({ err, url, recipientId }, "Could not enqueue change request update");
      }
    }
    return { enqueued, failed };
  }

  async function flushWindow(input: {
    url: string;
    window: DigestWindow;
    reschedule: boolean;
  }): Promise<boolean> {
    const { url, window, reschedule } = input;
    if (window.timer) {
      clearTimeout(window.timer);
      window.timer = undefined;
    }
    const { enqueued, failed } = await enqueueRecipients({
      url,
      digestId: window.id,
      recipients: window.recipients,
      checkReceipts: Boolean(window.checkReceipts),
    });
    if (failed.size) {
      window.recipients = failed;
      if (enqueued > 0) {
        // Rotate the digest id so already-enqueued recipients do not collide if a new event
        // coalesces into this retry window while their previous message is still queued.
        window.id = randomUUID();
      }
      if (reschedule && !closed) {
        window.dueAt = Date.now() + DIGEST_WINDOW_MS;
        scheduleWindowTimer({ url, window });
      }
      return enqueued > 0;
    }
    windows.delete(url);
    return true;
  }

  async function persistFlushedDigests(input: {
    urls: readonly string[];
    message: string;
    logUrl?: string;
  }): Promise<void> {
    try {
      await writeJsonFileAtomic(
        file,
        buildPersistedRecords({ nextGroups: groups, nextWindows: windows }),
      );
      staleDigestUrls.clear();
    } catch (err) {
      for (const url of input.urls) staleDigestUrls.add(url);
      deps.logger.warn(
        { err, ...(input.logUrl ? { url: input.logUrl } : {}), file },
        input.message,
      );
    }
  }

  async function handOff(input: { url: string; window: DigestWindow }): Promise<void> {
    const { url, window } = input;
    if (windows.get(url) !== window) return;
    const changed = await flushWindow({ url, window, reschedule: true });
    if (changed) {
      await persistFlushedDigests({
        urls: [url],
        logUrl: url,
        message: "Could not persist change request digest handoff",
      });
    }
  }

  async function flushAllWindows(): Promise<void> {
    if (!windows.size && !staleDigestUrls.size) return;
    const flushedUrls: string[] = [];
    for (const [url, window] of windows) {
      if (await flushWindow({ url, window, reschedule: false })) {
        flushedUrls.push(url);
      }
    }
    if (flushedUrls.length || staleDigestUrls.size) {
      await persistFlushedDigests({
        urls: flushedUrls,
        message: "Could not persist change request digest flush",
      });
    }
  }

  function buildWindowWithdrawals(input: { agentId: string; matches: (url: string) => boolean }): {
    updates: Map<string, DigestWindow | null>;
    withdrawnUrl: string | undefined;
  } {
    const { agentId, matches } = input;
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

  function withdrawQueued(input: {
    agentId: string;
    matches: (url: string) => boolean;
  }): string | undefined {
    const { agentId, matches } = input;
    let withdrawn: string | undefined;
    deps.messages().withdrawPending(agentId, (source) => {
      if (source.kind !== "change-request-update" || !matches(source.url)) return false;
      withdrawn ??= source.url;
      return true;
    });
    return withdrawn;
  }

  async function withdrawByInput(input: {
    agentId: string;
    address: string;
  }): Promise<string | undefined> {
    const { agentId, address } = input;
    const trimmed = address.trim();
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
    const { updates: windowUpdates, withdrawnUrl } = buildWindowWithdrawals({ agentId, matches });
    const hasStaleDigest = [...staleDigestUrls].some(matches);
    if (windowUpdates.size || hasStaleDigest) {
      await commit({ updates: [], windowUpdates });
    }
    const withdrawnQueued = withdrawQueued({ agentId, matches });
    return withdrawnUrl ?? withdrawnQueued;
  }

  async function commit(input: {
    updates: WatchGroup[];
    windowUpdates?: ReadonlyMap<string, DigestWindow | null>;
  }): Promise<void> {
    const { updates, windowUpdates } = input;
    const nextGroups = new Map(groups);
    for (const group of updates) nextGroups.set(group.url, group);
    const nextWindows = new Map(windows);
    if (windowUpdates) {
      for (const [url, nextWindow] of windowUpdates) {
        if (nextWindow && nextWindow.recipients.size) nextWindows.set(url, nextWindow);
        else nextWindows.delete(url);
      }
    }
    await writeJsonFileAtomic(file, buildPersistedRecords({ nextGroups, nextWindows }));
    staleDigestUrls.clear();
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
          scheduleWindowTimer({ url, window: nextWindow });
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
        // A watch waits on a finite change-request outcome, unlike a recurring heartbeat.
        countsAsRunning: true,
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
      knownActivityRevisions: () => groups.get(url)?.activityUpdatedAt,
      snapshot: (snapshot) =>
        serialize(async () => {
          if (closed || observations.get(url) !== observation) return;
          const group = groups.get(url);
          if (!group) {
            observation.stale = false;
            resolve(snapshot);
            return;
          }
          const { changes, seenActivity, activityUpdatedAt } = describeUpdate(group, snapshot);
          const { activity: _activity, ...status } = snapshot;
          if (!changes.length) {
            if (!areJsonValuesEqual(status, group.snapshot)) {
              await commit({ updates: [{ ...group, snapshot: status }] });
            }
            observation.stale = false;
            resolve(snapshot);
            return;
          }
          const observedAt = Date.now();
          const currentWindow = windows.get(url);
          const wasOverdue = Boolean(currentWindow && observedAt >= currentWindow.dueAt);
          if (currentWindow && wasOverdue) {
            await handOff({ url, window: currentWindow });
            if (closed || observations.get(url) !== observation) return;
          }
          const nextGroup: WatchGroup = {
            ...group,
            snapshot: status,
            seenActivity,
            activityUpdatedAt,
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
          await commit({ updates: [nextGroup], windowUpdates: new Map([[url, nextWindow]]) });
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
          const seenActivity = group?.seenActivity ?? activity.map(({ id }) => id);
          const activityUpdatedAt = group?.activityUpdatedAt ?? collectActivityRevisions(activity);
          await commit({
            updates: [
              {
                forge: group?.forge ?? forge,
                url,
                snapshot,
                seenActivity,
                activityUpdatedAt,
                watchers: [
                  ...(group?.watchers ?? []),
                  { agentId, startedAt: new Date().toISOString() },
                ],
              },
            ],
          });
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
      const { updates: windowUpdates, withdrawnUrl } = buildWindowWithdrawals({
        agentId,
        matches: (address) => address === url,
      });
      if (groupUpdates.length || windowUpdates.size || staleDigestUrls.has(url)) {
        await commit({ updates: groupUpdates, windowUpdates });
      }
      const withdrawnQueued = withdrawQueued({ agentId, matches: (address) => address === url });
      return { url, removed: Boolean(watcher || withdrawnUrl || withdrawnQueued) };
    });
  }

  function archive(agentId: string): Promise<void> {
    return serialize(async () => {
      if (closed) return;
      const groupUpdates: WatchGroup[] = [];
      for (const group of groups.values()) {
        const watchers = group.watchers.filter((watcher) => watcher.agentId !== agentId);
        if (watchers.length !== group.watchers.length) groupUpdates.push({ ...group, watchers });
      }
      const { updates: windowUpdates } = buildWindowWithdrawals({ agentId, matches: () => true });
      if (groupUpdates.length || windowUpdates.size || staleDigestUrls.size) {
        await commit({ updates: groupUpdates, windowUpdates });
      }
      withdrawQueued({ agentId, matches: () => true });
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

  async function recoverPendingDigest(input: {
    group: WatchGroup;
    pendingDigest: PersistedDigest;
    checkActive: (agentId: string) => Promise<boolean>;
  }): Promise<{ dirty: boolean; failedId: string; failed: Map<string, string[]> }> {
    const { group, pendingDigest, checkActive } = input;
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
    const { enqueued, failed } = await enqueueRecipients({
      url: group.url,
      digestId: pendingDigest.id,
      recipients: activeRecipients,
      checkReceipts: true,
    });
    return {
      dirty: dirty || enqueued > 0 || !failed.size,
      failedId: enqueued > 0 ? randomUUID() : pendingDigest.id,
      failed,
    };
  }

  async function filterActiveWatchers(input: {
    watchers: readonly Watcher[];
    checkActive: (agentId: string) => Promise<boolean>;
  }): Promise<Watcher[]> {
    const activeWatchers: Watcher[] = [];
    for (const watcher of input.watchers) {
      if (await input.checkActive(watcher.agentId)) activeWatchers.push(watcher);
    }
    return activeWatchers;
  }

  async function restoreRecord(input: {
    record: PersistedWatchGroup;
    checkActive: (agentId: string) => Promise<boolean>;
    state: RecoveryState;
  }): Promise<boolean> {
    const { record, checkActive, state } = input;
    const { pendingDigest, ...rest } = record;
    const group: WatchGroup = {
      ...rest,
      forge: record.forge ?? inferLegacyForge(record.url),
    };
    const watchers =
      group.snapshot.state === "open"
        ? await filterActiveWatchers({ watchers: group.watchers, checkActive })
        : [];
    let dirty = group.snapshot.state !== "open" || watchers.length !== group.watchers.length;
    if (pendingDigest) {
      const recovered = await recoverPendingDigest({ group, pendingDigest, checkActive });
      dirty ||= recovered.dirty;
      if (recovered.dirty) state.flushedDigestUrls.push(group.url);
      if (recovered.failed.size) {
        state.recoveredWindows.push({
          url: group.url,
          window: {
            id: recovered.failedId,
            dueAt: Date.now() + DIGEST_WINDOW_MS,
            timer: undefined,
            recipients: recovered.failed,
            group: { ...group, watchers: [] },
            checkReceipts: true,
          },
        });
      }
    }
    if (!watchers.length) return dirty;
    const nextGroup = { ...group, watchers };
    if (!deps.router.source(nextGroup.forge)) {
      deps.logger.warn(
        { forge: nextGroup.forge, url: nextGroup.url },
        "Skipping persisted change request watch for unsupported forge",
      );
      unrestored.push(nextGroup);
      return dirty;
    }
    state.active.push(nextGroup);
    return dirty;
  }

  return {
    async start() {
      const state: RecoveryState = { active: [], recoveredWindows: [], flushedDigestUrls: [] };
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
          if (await restoreRecord({ record, checkActive, state })) dirty = true;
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
        scheduleWindowTimer({ url, window });
      }
      if (dirty) {
        await persistFlushedDigests({
          urls: state.flushedDigestUrls,
          message: "Could not prune archived change request watches",
        });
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
      const withdrawn = await serialize(async () => withdrawByInput({ agentId, address: input }));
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
