import { expect, it } from "vitest";
import { waitForTerminalWorkerRecordRemoval } from "./terminal-worker-record.js";

function accessError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: access`), { code });
}

// Windows fails access() with these while a file is being deleted or replaced. A real filesystem
// cannot produce them on demand, so the probe is passed in.
it.each(["EPERM", "EACCES", "EBUSY"])(
  "keeps waiting while the record access fails with %s",
  async (code) => {
    const outcomes = [accessError(code), accessError(code), accessError("ENOENT")];

    const removed = await waitForTerminalWorkerRecordRemoval({
      recordPath: "worker.json",
      timeoutMs: 5_000,
      checkAccess: () => Promise.reject(outcomes.shift()),
    });

    expect(removed).toBe(true);
    expect(outcomes).toEqual([]);
  },
);

it("reports a record that stays inaccessible until the deadline as still there", async () => {
  const removed = await waitForTerminalWorkerRecordRemoval({
    recordPath: "worker.json",
    timeoutMs: 150,
    checkAccess: () => Promise.reject(accessError("EPERM")),
  });

  expect(removed).toBe(false);
});
