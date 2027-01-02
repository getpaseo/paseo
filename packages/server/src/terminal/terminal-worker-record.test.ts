import { join } from "node:path";
import { expect, it } from "vitest";
import {
  waitForTerminalWorkerRecordRemoval,
  writeTerminalWorkerRecord,
} from "./terminal-worker-record.js";
import { recordAccessError } from "./test-utils/record-access-error.js";
import { createTempDirSync, removeTempDir } from "../test-utils/temp-dir.js";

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

it("refuses to write a worker record containing a non-positive terminal pid", async () => {
  const home = createTempDirSync("paseo-worker-record-test-", { cleanup: "manual" });
  try {
    expect(() =>
      writeTerminalWorkerRecord(home, {
        recordId: "record-invalid-pid",
        pid: process.pid,
        bootId: null,
        createdAt: new Date().toISOString(),
        protocolVersion: 10,
        paseoVersion: "0.0.0-test",
        socketPath: join(home, "worker.sock"),
        secret: "secret",
        terminals: [{ id: "term-slow", pid: 0, startedAt: null }],
      }),
    ).toThrow();
  } finally {
    await removeTempDir(home);
  }
});
