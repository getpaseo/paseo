import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Device } from "./app";
import { RecordedDaemon } from "./daemon";
import { exchanges } from "./exchanges";
import { explore, lanes, olderDaemonCallsChatCurrent } from "./lanes";
import { simulate, type Start, BASE_CONDITIONS } from "./simulation";
import { everyStart } from "./starts";
import { describeRows, expectedRows } from "./verdict";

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
      const stored = { rows: [], olderBefore: null, synced: true };
      expect(describeRows(expectedRows(stored, daemon.finishedRows()))).toBe(written);
      for (const device of devices) {
        expect(await openAfter(daemon, exchange.events.length, device)).toBe(written);
        expect(await openAfter(daemon, 0, device)).toBe(written);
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

/** Opens the chat once so much has happened; everything the app asks for is answered at once. */
async function openAfter(daemon: RecordedDaemon, eventCount: number, device: Device) {
  const { held } = await simulate({
    daemon,
    start: { kind: "first open", eventCount, device },
    conditions: BASE_CONDITIONS,
    batching: "one by one",
    choose: (moves) => moves.at(-1) ?? moves[0],
  });
  return describeRows(held.rows);
}
