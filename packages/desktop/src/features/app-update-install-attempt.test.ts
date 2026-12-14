import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_SILENT_INSTALL_ATTEMPTS,
  createAppUpdateInstallAttempts,
  type AppUpdateInstallAttempt,
  type RecordedInstallAttempt,
} from "./app-update-install-attempt";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

const attempt: AppUpdateInstallAttempt = {
  fromVersion: "1.2.3",
  targetVersion: "1.2.4",
  attemptedAt: Date.parse("2026-04-28T12:00:00.000Z"),
  isSilent: true,
  isForceRunAfter: false,
};

async function createInstall() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-install-attempt-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, "app-update-install-attempt.json");
  const errors: unknown[] = [];
  const failedInstalls: RecordedInstallAttempt[] = [];
  return {
    filePath,
    errors,
    failedInstalls,
    /** Starts the app again, as a new process would, on the given version. */
    launch(version: string) {
      return createAppUpdateInstallAttempts({
        filePath: () => filePath,
        currentVersion: () => version,
        reportFailedInstall: (failed) => failedInstalls.push(failed),
        reportError: (error) => errors.push(error),
      });
    },
  };
}

describe("app update install attempts", () => {
  it("persists the attempt before the installer is launched", async () => {
    const install = await createInstall();

    await install.launch("1.2.3").record(attempt);

    expect(JSON.parse(await readFile(install.filePath, "utf8"))).toEqual({
      ...attempt,
      attempts: 1,
    });
  });

  it("clears the attempt when the app launches on a different version", async () => {
    const install = await createInstall();
    await install.launch("1.2.3").record(attempt);

    const updated = install.launch("1.2.4");
    await updated.start();

    expect(install.failedInstalls).toEqual([]);
    expect(await updated.hasExhaustedSilentInstalls("1.2.4")).toBe(false);
    await expect(readFile(install.filePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports the attempt on every launch that finds the version unchanged", async () => {
    const install = await createInstall();
    await install.launch("1.2.3").record(attempt);
    const first = install.launch("1.2.3");
    await first.start();
    await first.record(attempt);

    await install.launch("1.2.3").start();

    expect(install.failedInstalls).toEqual([
      { ...attempt, attempts: 1 },
      { ...attempt, attempts: 2 },
    ]);
  });

  it("keeps allowing silent installs until the third failed attempt", async () => {
    const install = await createInstall();
    let relaunched = install.launch("1.2.3");
    const results: boolean[] = [];

    for (let failed = 1; failed <= MAX_SILENT_INSTALL_ATTEMPTS; failed += 1) {
      await relaunched.record(attempt);
      relaunched = install.launch("1.2.3");
      await relaunched.start();
      results.push(await relaunched.hasExhaustedSilentInstalls("1.2.4"));
    }

    expect(results).toEqual([false, false, true]);
  });

  it("holds back only the target that kept failing", async () => {
    const install = await createInstall();
    let relaunched = install.launch("1.2.3");
    for (let failed = 1; failed <= MAX_SILENT_INSTALL_ATTEMPTS; failed += 1) {
      await relaunched.record(attempt);
      relaunched = install.launch("1.2.3");
      await relaunched.start();
    }

    expect(await relaunched.hasExhaustedSilentInstalls("1.2.5")).toBe(false);
  });

  it("counts attempts at a different target from one", async () => {
    const install = await createInstall();
    let relaunched = install.launch("1.2.3");
    for (let failed = 1; failed <= MAX_SILENT_INSTALL_ATTEMPTS; failed += 1) {
      await relaunched.record(attempt);
      relaunched = install.launch("1.2.3");
      await relaunched.start();
    }

    await relaunched.record({ ...attempt, targetVersion: "1.2.5" });
    const next = install.launch("1.2.3");
    await next.start();

    expect(await next.hasExhaustedSilentInstalls("1.2.5")).toBe(false);
  });

  it("does not count a discarded attempt and keeps the earlier failures", async () => {
    const install = await createInstall();
    await install.launch("1.2.3").record(attempt);
    const first = install.launch("1.2.3");
    await first.start();

    await first.record(attempt);
    await first.discard();

    const relaunched = install.launch("1.2.3");
    await relaunched.start();
    expect(install.failedInstalls).toEqual([
      { ...attempt, attempts: 1 },
      { ...attempt, attempts: 1 },
    ]);
  });

  it("forgets a discarded first attempt", async () => {
    const install = await createInstall();
    const first = install.launch("1.2.3");
    await first.record(attempt);

    await first.discard();

    const relaunched = install.launch("1.2.3");
    await relaunched.start();
    expect(install.failedInstalls).toEqual([]);
    expect(await relaunched.hasExhaustedSilentInstalls("1.2.4")).toBe(false);
  });

  it("answers that nothing failed on a fresh install", async () => {
    const install = await createInstall();
    const attempts = install.launch("1.2.3");

    await attempts.start();

    expect(install.failedInstalls).toEqual([]);
    expect(install.errors).toEqual([]);
    expect(await attempts.hasExhaustedSilentInstalls("1.2.4")).toBe(false);
  });

  it.each([
    { name: "not JSON", contents: "{not json" },
    { name: "missing fields", contents: JSON.stringify({ fromVersion: "1.2.3" }) },
    { name: "the wrong shape", contents: JSON.stringify(["1.2.3"]) },
    {
      name: "a time no date can hold",
      contents: JSON.stringify({ ...attempt, attempts: 1, attemptedAt: 1e20 }),
    },
  ])("treats a record that is $name as no attempt", async ({ contents }) => {
    const install = await createInstall();
    await writeFile(install.filePath, contents, "utf8");
    const attempts = install.launch("1.2.3");

    await expect(attempts.start()).resolves.toBeUndefined();

    expect(install.failedInstalls).toEqual([]);
    expect(install.errors).toHaveLength(1);
    expect(await attempts.hasExhaustedSilentInstalls("1.2.4")).toBe(false);
    await expect(readFile(install.filePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not reject when the record cannot be written", async () => {
    const install = await createInstall();
    // A directory where the file belongs makes every write fail.
    await mkdir(install.filePath);

    await expect(install.launch("1.2.3").record(attempt)).resolves.toBeUndefined();

    expect(install.errors.length).toBeGreaterThan(0);
  });
});
