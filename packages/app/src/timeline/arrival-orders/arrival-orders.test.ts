import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Device, HeldRow } from "./app";
import { RecordedDaemon } from "./daemon";
import { exchanges } from "./exchanges";
import { explore, lanes, olderDaemonCallsChatCurrent } from "./lanes";
import { simulate, type Start, BASE_CONDITIONS } from "./simulation";
import { everyStart } from "./starts";
import { describeRows, expectedRows, judge } from "./verdict";

const devices: Device[] = ["browser", "phone"];
// One test runs thousands of orders: seconds of work, more on a loaded runner.
const TIMEOUT_MS = 120_000;

// The simulation decides when queued rows apply and when the screen paints. A real timer would
// add its own moment on a slow run, such as the 48ms live-row flush.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterAll(() => {
  vi.useRealTimers();
});

for (const exchange of exchanges) {
  describe(exchange.name, { timeout: TIMEOUT_MS }, () => {
    const daemon = new RecordedDaemon(exchange);
    let starts: Start[];

    beforeAll(async () => {
      starts = await everyStart(daemon);
    }, TIMEOUT_MS);

    // Holds the simulation itself to rows written by hand.
    it("reads as written when nothing interleaves", async () => {
      const written = describeRows(exchange.expected);
      const stored = { rows: [], olderBefore: null, loadedEnd: null };
      expect(describeRows(expectedRows(stored, daemon.finished().rows))).toBe(written);
      for (const device of devices) {
        for (const eventCount of [exchange.events.length, 0]) {
          const { held } = await openAfter(daemon, eventCount, device);
          expect(describeRows(held.rows)).toBe(written);
        }
      }
    });

    for (const lane of lanes) {
      it(`ends with the daemon's history in every order: ${lane.name}`, async () => {
        const { orders, wrong, shortest } = await explore(daemon, starts, lane);
        expect(orders).toBeGreaterThan(0);
        expect(shortest?.story, `${wrong} of ${orders} orders end wrong`).toBeUndefined();
      });
    }

    it(`only misses rows: ${olderDaemonCallsChatCurrent.name}`, async () => {
      const { wrong, corrupted } = await explore(daemon, starts, olderDaemonCallsChatCurrent);
      // Without a lost row the lane no longer tests what its name says.
      expect(wrong).toBeGreaterThan(0);
      expect(corrupted?.story).toBeUndefined();
    });
  });
}

describe("a chat that ends wrong", () => {
  const exchange = exchanges.find(({ name }) => name.startsWith("two replies around a tool call"))!;
  const daemon = new RecordedDaemon(exchange);
  const finished = daemon.finished();

  it("is one that shows its rows and saved none", async () => {
    const outcome = await openAfter(daemon, exchange.events.length, "browser");
    expect(await judge(outcome, finished)).toBeNull();
    expect(await judge({ ...outcome, saved: null }, finished)).not.toBeNull();
  });

  it.each([
    { says: "less than it shows", rows: -1, onlyMissesRows: true },
    { says: "more than the daemon has", rows: 1, onlyMissesRows: false },
  ])("is one that says it loaded $says", async ({ rows, onlyMissesRows }) => {
    const outcome = await openAfter(daemon, exchange.events.length, "browser");
    const end = { ...finished.end, seq: finished.end.seq + rows };

    const shown = await judge({ ...outcome, held: { ...outcome.held, loadedEnd: end } }, finished);
    const range = { ...outcome.saved!.range!, endSeq: end.seq };
    const saved = await judge({ ...outcome, saved: { ...outcome.saved!, range } }, finished);

    expect(shown?.onlyMissesRows).toBe(onlyMissesRows);
    expect(outcome.saved!.range!.endSeq).toBe(finished.end.seq);
    // Without the row it ends at, the saved copy is one that can only be shown.
    expect(saved).toBeNull();
  });

  // What an older daemon may cost: rows, the end of a reply, the end of a tool call. No more.
  it.each([
    { shows: "a row less", kind: "thought", text: null, onlyMissesRows: true },
    { shows: "part of a reply", kind: "reply", text: "done ", onlyMissesRows: true },
    { shows: "a running tool", kind: "tool", text: "lookup running", onlyMissesRows: true },
    { shows: "a failed tool", kind: "tool", text: "lookup failed", onlyMissesRows: false },
    { shows: "a cut prompt", kind: "prompt", text: "g", onlyMissesRows: false },
    { shows: "a cut word", kind: "reply", text: "don", onlyMissesRows: false },
  ])("only misses rows when it shows $shows: $onlyMissesRows", async (change) => {
    const outcome = await openAfter(daemon, exchange.events.length, "phone");
    const { rows } = outcome.held;
    const target = rows.findIndex((row) => row.kind === change.kind);
    const replaced: HeldRow[] =
      change.text === null ? [] : [{ ...rows[target], text: change.text }];
    const held = { ...outcome.held, rows: rows.toSpliced(target, 1, ...replaced) };

    const verdict = await judge({ ...outcome, held }, finished);

    expect(verdict?.onlyMissesRows).toBe(change.onlyMissesRows);
  });

  it("is not merely missing rows when two of them share an ID", async () => {
    const outcome = await openAfter(daemon, exchange.events.length, "phone");
    const rows = outcome.held.rows.map((row) => ({ ...row, id: "shared" }));

    const verdict = await judge({ ...outcome, held: { ...outcome.held, rows } }, finished);

    expect(verdict?.onlyMissesRows).toBe(false);
  });
});

/** Opens the chat once so much has happened; everything the app asks for is answered at once. */
function openAfter(daemon: RecordedDaemon, eventCount: number, device: Device) {
  return simulate({
    daemon,
    start: { kind: "first open", eventCount, device },
    conditions: BASE_CONDITIONS,
    batching: "one by one",
    choose: (moves) => moves.at(-1) ?? moves[0],
  });
}
