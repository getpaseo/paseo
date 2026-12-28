import type { RecordedDaemon } from "./daemon";
import {
  type Batching,
  type Conditions,
  everyOrder,
  type Outcome,
  simulate,
  type Start,
  BASE_CONDITIONS,
} from "./simulation";
import { judge, type WrongOrder } from "./verdict";

/** One family of arrival orders: what the system may do, and from which app states. */
export interface Lane {
  name: string;
  conditions: Conditions[];
  batchings: Batching[];
  includes(start: Start): boolean;
  /** Narrows the lane to some of the orders its conditions allow. */
  counts?(outcome: Outcome): boolean;
}

export interface LaneResult {
  orders: number;
  wrong: number;
  shortest: WrongOrder | null;
  /** The first wrong order that did more than miss rows. */
  corrupted: WrongOrder | null;
}

/** Only the lanes that depend on it also apply rows in batches, to keep the run short. */
const ONE_BY_ONE: Batching[] = ["one by one"];

/** In each of these the app must end with the daemon's history, whatever the order. */
export const lanes: Lane[] = [
  {
    name: "single-page catch-up",
    conditions: [BASE_CONDITIONS],
    batchings: ["one by one", "batched"],
    includes: () => true,
  },
  {
    name: "long absence",
    // Enough rows are missed to fill a page, so more follow it.
    conditions: [
      { ...BASE_CONDITIONS, pageLimit: 1 },
      { ...BASE_CONDITIONS, pageLimit: 2 },
    ],
    batchings: ONE_BY_ONE,
    includes: () => true,
  },
  {
    name: "several chats open",
    conditions: [{ ...BASE_CONDITIONS, subscribesWithOtherChats: true }],
    batchings: ONE_BY_ONE,
    includes: (start) => start.kind !== "first open",
  },
  {
    name: "rows overtake a page",
    conditions: [{ ...BASE_CONDITIONS, rowsOvertakePages: true }],
    batchings: ONE_BY_ONE,
    includes: (start) => start.kind !== "first open",
  },
  {
    name: "a long absence, with pages that cut a turn",
    conditions: [
      { ...BASE_CONDITIONS, pageLimit: 1, keepsWholeTurns: false },
      { ...BASE_CONDITIONS, pageLimit: 2, keepsWholeTurns: false },
    ],
    batchings: ["one by one", "batched"],
    includes: (start) => start.kind !== "first open",
  },
  {
    name: "rows overtake a short page that cuts a turn",
    conditions: [
      { ...BASE_CONDITIONS, pageLimit: 2, keepsWholeTurns: false, rowsOvertakePages: true },
    ],
    batchings: ONE_BY_ONE,
    includes: (start) => start.kind === "reconnect",
  },
  {
    name: "an older daemon does not say which row it changes",
    conditions: [
      { ...BASE_CONDITIONS, namesLiveRows: false },
      { ...BASE_CONDITIONS, namesLiveRows: false, pageLimit: 2, keepsWholeTurns: false },
    ],
    batchings: ONE_BY_ONE,
    includes: (start) => start.kind !== "first open",
  },
];

/**
 * A daemon older than #14969 can call a chat current although it sent rows the client dropped.
 * The app cannot know they exist, so it loses them here. It must do no worse than that.
 */
export const olderDaemonCallsChatCurrent: Lane = {
  name: "an older daemon calls a chat current past new rows",
  conditions: [
    { ...BASE_CONDITIONS, subscribesWithOtherChats: true, answersBehindOnceSent: false },
  ],
  batchings: ONE_BY_ONE,
  includes: (start) => start.kind !== "first open",
  counts: (outcome) => outcome.calledCurrentPastNewRows,
};

/** Runs every order of the lane from every one of the starts. */
export async function explore(
  daemon: RecordedDaemon,
  starts: readonly Start[],
  lane: Lane,
): Promise<LaneResult> {
  const finished = daemon.finished();
  const result: LaneResult = { orders: 0, wrong: 0, shortest: null, corrupted: null };
  for await (const outcome of everyOutcome(daemon, starts, lane)) {
    if (lane.counts && !lane.counts(outcome)) continue;
    result.orders += 1;
    const wrong = await judge(outcome, finished);
    if (!wrong) continue;
    result.wrong += 1;
    if (!result.shortest || wrong.length < result.shortest.length) result.shortest = wrong;
    if (!wrong.onlyMissesRows) result.corrupted ??= wrong;
  }
  return result;
}

async function* everyOutcome(
  daemon: RecordedDaemon,
  starts: readonly Start[],
  lane: Lane,
): AsyncGenerator<Outcome> {
  for (const conditions of lane.conditions) {
    for (const start of starts.filter(lane.includes)) {
      for (const batching of lane.batchings) {
        yield* everyOrder((choose) => simulate({ daemon, start, conditions, batching, choose }));
      }
    }
  }
}
