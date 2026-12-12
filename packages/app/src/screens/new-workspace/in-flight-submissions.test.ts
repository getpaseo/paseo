import { describe, expect, it } from "vitest";
import { buildSubmissionSlot, runSlotSubmission } from "./in-flight-submissions";
import { useInFlightSubmissionsStore } from "./in-flight-submissions";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const slot = buildSubmissionSlot({ serverId: "host", draftKey: "new-workspace" });
const isInFlight = () => useInFlightSubmissionsStore.getState().slots.has(slot);

describe("runSlotSubmission", () => {
  it("joins the submission already running for the slot instead of starting another", async () => {
    const first = deferred<string>();
    let starts = 0;
    const a = runSlotSubmission(slot, () => (starts++, first.promise));
    const b = runSlotSubmission(slot, () => (starts++, Promise.resolve("second")));
    first.resolve("first");
    expect(await a).toBe("first");
    expect(await b).toBe("first");
    expect(starts).toBe(1);
  });

  it("marks the slot in flight until the submission settles, success or failure", async () => {
    const ok = deferred<string>();
    const done = runSlotSubmission(slot, () => ok.promise);
    await Promise.resolve();
    expect(isInFlight()).toBe(true);
    ok.resolve("ok");
    await done;
    expect(isInFlight()).toBe(false);

    const bad = deferred<string>();
    const failed = runSlotSubmission(slot, () => bad.promise);
    await Promise.resolve();
    expect(isInFlight()).toBe(true);
    bad.reject(new Error("boom"));
    await expect(failed).rejects.toThrow("boom");
    expect(isInFlight()).toBe(false);
  });

  it("keeps slots on different hosts or drafts independent", async () => {
    const other = buildSubmissionSlot({ serverId: "host", draftKey: "new-workspace:draft:abc" });
    const gate = deferred<string>();
    const first = runSlotSubmission(slot, () => gate.promise);
    expect(await runSlotSubmission(other, async () => "other")).toBe("other");
    gate.resolve("first");
    await first;
  });
});
