import { expect, vi } from "vitest";
import { getCommandCenterListMetrics } from "@/command-center/list-metrics";
import {
  projectCommandCenterRows,
  type CommandCenterShowAllResult,
  type CommandCenterWorkspaceResult,
} from "@/command-center/results";
import { buildCommandCenterSections } from "@/command-center/sections";
import { createWorkspaceRanker } from "@/command-center/workspace-search";
import {
  createSearchSession,
  type PlacedRow,
  type SearchHit,
  type SearchSnapshot,
  type SearchSource,
} from "@/search";

export interface TestScope {
  tab: string;
}

/** What a test row draws: memory holds a two-line row, a host replies with a fuller three-line one. */
export interface TestValue {
  label: string;
  lines: 2 | 3;
}

const DEBOUNCE_MS = 200;
const DEFAULT_SCOPE: TestScope = { tab: "all" };

/** A row matches when it contains a word of the query. Nothing typed matches everything. */
function matches(query: string, key: string): boolean {
  const words = query.trim().split(/\s+/).filter(Boolean);
  return words.length === 0 || words.some((word) => key.includes(word));
}

function hits(keys: readonly string[], lines: 2 | 3): SearchHit<TestValue>[] {
  return keys.map((key) => ({ key, value: { label: key, lines } }));
}

type Reply = { batch: readonly SearchHit<TestValue>[] } | { end: true } | { error: Error };

/** A stream of replies the test releases one at a time. */
function scriptedStream() {
  const replies: Reply[] = [];
  let wake: (() => void) | null = null;
  let iterated = false;
  return {
    get iterated() {
      return iterated;
    },
    send(reply: Reply) {
      replies.push(reply);
      wake?.();
    },
    batches: {
      [Symbol.asyncIterator]() {
        iterated = true;
        return {
          async next(): Promise<IteratorResult<readonly SearchHit<TestValue>[]>> {
            while (replies.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            const reply = replies.shift()!;
            if ("error" in reply) throw reply.error;
            if ("end" in reply) return { done: true, value: undefined };
            return { done: false, value: reply.batch };
          },
          async return(): Promise<IteratorResult<readonly SearchHit<TestValue>[]>> {
            return { done: true, value: undefined };
          },
        };
      },
    },
  };
}

/** Lets timers and every pending promise run. */
async function flush(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

export interface ScriptedSource extends SearchSource<TestScope, TestValue> {
  /** One `later` batch for the request the host received last. */
  hostAnswers(...keys: string[]): Promise<void>;
  hostFinishes(): Promise<void>;
  hostFails(message: string): Promise<void>;
  /** One `older` batch. */
  olderPage(...keys: string[]): Promise<void>;
  /** The next `older` page fails. */
  olderPageFails(message: string): Promise<void>;
  /** One `older` batch, and no pages after it. */
  lastOlderPage(...keys: string[]): Promise<void>;
  gone(key: string): void;
  /** What it would answer changed, as when one of its hosts comes online. */
  changes(): Promise<void>;
  /** Queries whose `later` was iterated, in order. */
  asked(): string[];
}

/**
 * A source whose memory and host replies the test scripts. Nothing typed is answered from memory
 * alone. A typed query also asks the host, and every query can page older rows.
 */
export function scriptedSource(
  id: string,
  script: { holds?: readonly string[] } = {},
): ScriptedSource {
  const holds = script.holds ?? [];
  const requests: { query: string; later: ReturnType<typeof scriptedStream> }[] = [];
  let older: ReturnType<typeof scriptedStream> | null = null;
  const goneListeners = new Set<(key: string) => void>();
  const changeListeners = new Set<() => void>();

  /** The request the host received last. If the session is still debouncing, time passes until it sends one. */
  async function lastRequest() {
    let request = requests.findLast((each) => each.later.iterated);
    if (!request) {
      await flush(DEBOUNCE_MS);
      request = requests.findLast((each) => each.later.iterated);
    }
    if (!request) throw new Error(`${id} was never asked`);
    return request;
  }

  async function reply(batch: Reply) {
    (await lastRequest()).later.send(batch);
    await flush();
  }

  async function page(batch: Reply) {
    if (!older) throw new Error(`${id} has no older pages to send`);
    older.send(batch);
    await flush();
  }

  return {
    id,
    search(query) {
      const now = hits(
        holds.filter((key) => matches(query, key)),
        2,
      );
      older = scriptedStream();
      if (query.trim() === "") return { now, older: older.batches };
      const later = scriptedStream();
      requests.push({ query, later });
      return { now, later: later.batches, older: older.batches };
    },
    stillMatches: (query, _scope, hit) => matches(query, hit.key),
    onGone(listener) {
      goneListeners.add(listener);
      return () => goneListeners.delete(listener);
    },
    onChanged(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    hostAnswers: (...keys) => reply({ batch: hits(keys, 3) }),
    hostFinishes: () => reply({ end: true }),
    hostFails: (message) => reply({ error: new Error(message) }),
    olderPage: (...keys) => page({ batch: hits(keys, 3) }),
    olderPageFails: (message) => page({ error: new Error(message) }),
    async lastOlderPage(...keys) {
      await page({ batch: hits(keys, 3) });
      await page({ end: true });
    },
    gone(key) {
      for (const listener of goneListeners) listener(key);
    },
    async changes() {
      for (const listener of changeListeners) listener();
      await flush();
    },
    asked: () => requests.filter((each) => each.later.iterated).map((each) => each.query),
  };
}

const TITLES = {
  recentWorkspaces: "Recent workspaces",
  workspaces: "Workspaces",
  files: "Files",
  archived: "Archived",
  archivedAgents: "Archived agents",
  archivedWorkspaces: "Archived workspaces",
  moreArchivedAgents: "More archived agents",
  moreArchivedWorkspaces: "More archived workspaces",
  recentlyArchived: "Recently archived",
};

function showAllRow(id: string): CommandCenterShowAllResult {
  return { kind: "show-all", id, title: id, icon: () => null, testId: id, run: () => undefined };
}

const SHOW_ALL = {
  archived: showAllRow("show-all-archived"),
  archivedAgents: showAllRow("show-all-archived-agents"),
};

function workspaceResult(row: PlacedRow<TestValue>): CommandCenterWorkspaceResult {
  const agent = { id: `${row.key}-agent`, title: "matched agent", provider: "claude" };
  return {
    kind: "workspace",
    id: row.key,
    title: row.value.label,
    subtitle: "project",
    serverId: "host",
    workspaceId: row.key,
    project: { viewKey: "project", name: "project", iconDataUri: null },
    changeRequestNumber: null,
    activityAt: null,
    agents: [agent],
    matchedAgent: row.value.lines === 3 ? agent : null,
    archived: true,
    background: false,
    run: () => {},
    openAgent: () => {},
  };
}

/** Rows kept from `before` must lead `after`, as the same objects in the same order. */
function assertNothingMoved(
  before: SearchSnapshot<TestValue>,
  after: SearchSnapshot<TestValue>,
  gone: ReadonlySet<string>,
) {
  const kept = before.rows.filter((row) => !gone.has(row.key));
  expect(after.rows.slice(0, kept.length), "a placed row moved or changed").toEqual(kept);
  after.rows.slice(0, kept.length).forEach((row, index) => {
    expect(row, `row ${row.key} was replaced`).toBe(kept[index]);
  });
}

function assertNoDuplicates(snapshot: SearchSnapshot<TestValue>) {
  const keys = snapshot.rows.map((row) => row.key);
  expect(new Set(keys).size, `a row is placed twice: ${keys.join(", ")}`).toBe(keys.length);
}

export interface OpenSearch {
  type(query: string, scope?: Partial<TestScope>): void;
  /** Scrolls to the list end. `from` names the sources the end pages; every source by default. */
  scrollToEnd(from?: readonly string[]): void;
  /** The exact rows, in order. */
  shows(...keys: string[]): void;
  isSearching(): boolean;
  /** Every source answered the query once. */
  hasLanded(): boolean;
  failed(): string[];
  /** Every snapshot since the last `type` kept its earlier rows first, same objects, same order. */
  nothingMoved(): void;
  /** Row offsets in px, through the real `projectCommandCenterRows` and list metrics. */
  layout(direction: "top-down" | "bottom-up"): {
    distanceFromField(key: string): number;
    heightOf(key: string): number;
  };
  wait(ms: number): Promise<void>;
  /** Waits until no source is pending. */
  settles(): Promise<void>;
  close(): void;
}

/**
 * A session under test, opened the way the Command Center opens one: with nothing typed. Every
 * change is checked against the placement rules as it lands.
 */
export function openSearch(...sources: SearchSource<TestScope, TestValue>[]): OpenSearch {
  let since: SearchSnapshot<TestValue>[] = [];
  let gone = new Set<string>();
  /** The first broken rule. A snapshot can land inside the session's own async work, so it is rethrown at the next step. */
  let broken: unknown = null;
  // Registered before the session's own listeners, so a removal is known before its snapshot lands.
  const stopWatchingGone = sources.map(
    (source) => source.onGone?.((key) => gone.add(key)) ?? (() => {}),
  );
  const session = createSearchSession<TestScope, TestValue>({ sources, debounceMs: DEBOUNCE_MS });

  session.subscribe(() => {
    const snapshot = session.getSnapshot();
    try {
      assertNoDuplicates(snapshot);
      const previous = since.at(-1);
      if (previous) assertNothingMoved(previous, snapshot, gone);
    } catch (error) {
      broken ??= error;
    }
    since.push(snapshot);
  });

  function check() {
    if (broken) throw broken;
  }

  function type(query: string, scope: Partial<TestScope> = {}) {
    check();
    since = [];
    gone = new Set();
    session.ask(query, { ...DEFAULT_SCOPE, ...scope });
    check();
  }

  type("");

  return {
    type,
    scrollToEnd(from) {
      session.loadMore(from);
      check();
    },
    shows(...keys) {
      check();
      expect(session.getSnapshot().rows.map((row) => row.key)).toEqual(keys);
    },
    isSearching: () => session.getSnapshot().pending,
    hasLanded: () => session.getSnapshot().landed,
    failed: () => session.getSnapshot().errors.map((error) => error.source),
    nothingMoved() {
      check();
      for (const [index, snapshot] of since.entries()) {
        if (index > 0) assertNothingMoved(since[index - 1], snapshot, gone);
      }
    },
    layout(direction) {
      const metrics = getCommandCenterListMetrics(14, false);
      const project = () =>
        projectCommandCenterRows(
          buildCommandCenterSections({
            tab: "workspaces",
            query: session.getSnapshot().query,
            rankWorkspaces: createWorkspaceRanker(),
            visitOrder: [],
            workspaces: [],
            archived: session.getSnapshot().rows.map((row) => ({
              key: row.key,
              source: row.source,
              placed: row.placed,
              value: workspaceResult(row),
            })),
            archivedPreview: [],
            archivedAgentsExpanded: false,
            showAll: SHOW_ALL,
            showBackground: false,
            currentWorkspaceId: null,
            contributions: [],
            files: [],
            titles: TITLES,
          }),
          metrics,
          direction,
        );
      function rowOf(key: string) {
        const projection = project();
        const index = projection.rowIndexByResultId.get(key);
        if (index === undefined) throw new Error(`${key} is not on screen`);
        return { offset: projection.offsets[index], height: projection.rows[index].height };
      }
      return {
        distanceFromField: (key) => rowOf(key).offset,
        heightOf: (key) => rowOf(key).height,
      };
    },
    async wait(ms) {
      await flush(ms);
      check();
    },
    async settles() {
      for (let attempt = 0; attempt < 50 && session.getSnapshot().pending; attempt += 1) {
        await flush(DEBOUNCE_MS);
      }
      check();
      expect(session.getSnapshot().pending, "a source never finished").toBe(false);
    },
    close() {
      check();
      for (const stop of stopWatchingGone) stop();
      session.close();
    },
  };
}

/** Seeds for the property test. */
export function seeds(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index + 1);
}

/** mulberry32: a small seeded PRNG, so a failing seed replays exactly. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["bil", "bill", "rec", "ops", "mob", ""];
const KEYS = ["bill-a", "bill-b", "bil-c", "rec-a", "rec-b", "ops-a", "mob-a", "mob-bill"];

/**
 * A random interleaving of keystrokes, host replies, failures, removals and paging. Playing it
 * fails if any snapshot moves a placed row or places one twice.
 */
export function randomSchedule(
  seed: number,
  shape: { sources: number; batches: number; failures: boolean; gone: boolean; retypes: boolean },
): { play(): Promise<void> } {
  return {
    async play() {
      const next = random(seed);
      const pick = <V>(values: readonly V[]): V => values[Math.floor(next() * values.length)];
      const pickKeys = () => KEYS.filter(() => next() < 0.3);
      const sources = Array.from({ length: shape.sources }, (_, index) =>
        scriptedSource(`source-${index}`, { holds: KEYS.filter(() => next() < 0.4) }),
      );
      const search = openSearch(...sources);
      try {
        search.type(pick(WORDS));
        const steps = shape.batches * shape.sources * 2;
        for (let step = 0; step < steps; step += 1) {
          const source = pick(sources);
          const roll = next();
          if (shape.retypes && roll < 0.12)
            search.type(pick(WORDS), { tab: pick(["all", "archived"]) });
          else if (shape.gone && roll < 0.2) source.gone(pick(KEYS));
          else if (shape.failures && roll < 0.25)
            await tolerate(source.hostFails("Host disconnected"));
          else if (roll < 0.33) await tolerate(source.hostFinishes());
          else if (roll < 0.43) search.scrollToEnd();
          else if (roll < 0.5) await tolerate(source.olderPage(...pickKeys()));
          else if (roll < 0.55) await search.wait(pick([10, 100, 250]));
          else await tolerate(source.hostAnswers(...pickKeys()));
        }
      } finally {
        search.close();
      }
    },
  };
}

/** A schedule may reply to a source nothing has asked yet. That reply has nowhere to go. */
async function tolerate(reply: Promise<void>) {
  try {
    await reply;
  } catch (error) {
    if (!(error instanceof Error) || !/never asked|no older pages/.test(error.message)) throw error;
  }
}
