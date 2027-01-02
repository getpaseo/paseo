import { expect, test } from "vitest";
import { WorkerLiveness } from "./worker-liveness.js";

function monitor(afterRecovery = false) {
  const worker = new WorkerLiveness(afterRecovery);
  let now = 0;
  worker.beforeHeartbeat(now);
  return {
    tick(replied: boolean, elapsed = 1_000) {
      if (replied) worker.acknowledge();
      now += elapsed;
      return worker.beforeHeartbeat(now);
    },
    quietTicks(count: number, replied = false) {
      for (let i = 0; i < count; i++) expect(this.tick(replied)).toBeNull();
    },
  };
}

test("a worker that never acknowledged a heartbeat cannot trigger a restart", () => {
  monitor().quietTicks(120);
});

test("a single reply resets the entire missed heartbeat count", () => {
  const worker = monitor();
  expect(worker.tick(true)).toBe("armed");
  worker.quietTicks(59);
  expect(worker.tick(true)).toBeNull();
  worker.quietTicks(59);
  expect(worker.tick(false)).toBe("unresponsive");
});

test.each([3_600_000, -3_600_000])("a clock gap of %i ms gives the worker a full window", (gap) => {
  const worker = monitor();
  expect(worker.tick(true)).toBe("armed");
  worker.quietTicks(59);
  expect(worker.tick(false, gap)).toBeNull();
  worker.quietTicks(59);
  expect(worker.tick(false)).toBe("unresponsive");
});

test("another automatic restart requires sustained responsiveness after recovery", () => {
  const worker = monitor(true);
  worker.quietTicks(59, true);
  worker.quietTicks(90);
  worker.quietTicks(59, true);
  expect(worker.tick(true)).toBe("armed");
  worker.quietTicks(59);
  expect(worker.tick(false)).toBe("unresponsive");
});
