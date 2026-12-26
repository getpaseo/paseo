import { expect, it } from "vitest";
import { waitForTerminalWorkerRecordRemoval } from "./terminal-worker-record.js";
import { recordAccessError } from "./test-utils/record-access-error.js";

// Windows fails access() with these while a file is being deleted or replaced. A real filesystem
// cannot produce them on demand, so the probe is passed in.
it.each(["EPERM", "EACCES", "EBUSY"])(
  "keeps waiting while the record access fails with %s",
  async (code) => {
    const outcomes = [
      recordAccessError(code),
      recordAccessError(code),
      recordAccessError("ENOENT"),
    ];

    const removed = await waitForTerminalWorkerRecordRemoval({
      recordPath: "worker.json",
      timeoutMs: 5_000,
      checkRecordAccess: () => Promise.reject(outcomes.shift()),
    });

    expect(removed).toBe(true);
    expect(outcomes).toEqual([]);
  },
);

it("reports a record that stays inaccessible until the deadline as still there", async () => {
  const removed = await waitForTerminalWorkerRecordRemoval({
    recordPath: "worker.json",
    timeoutMs: 150,
    checkRecordAccess: () => Promise.reject(recordAccessError("EPERM")),
  });

  expect(removed).toBe(false);
});
