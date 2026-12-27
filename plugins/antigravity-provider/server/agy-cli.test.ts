import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { inspectAgyLaunch, readAgyVersion } from "./agy-cli.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

it("includes launch.env.PATH in the version cache key", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-agy-cli-"));
  directories.push(directory);
  const binA = path.join(directory, "bin-a");
  const binB = path.join(directory, "bin-b");
  await mkdir(binA);
  await mkdir(binB);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(
    cli,
    `
    const path = process.env.PATH || "";
    console.log(path.includes("bin-a") ? "1.5.21" : "1.6.4");
    `,
  );
  const launchA = { command: process.execPath, args: [cli, "acp"], env: { PATH: binA } };
  const launchB = { command: process.execPath, args: [cli, "acp"], env: { PATH: binB } };
  expect(await readAgyVersion(launchA)).toBe("1.5.21");
  expect(await readAgyVersion(launchB)).toBe("1.6.4");
});

it("does not let one caller's AbortSignal cancel a shared in-flight version probe", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-agy-cli-"));
  directories.push(directory);
  const started = path.join(directory, "started");
  const release = path.join(directory, "release");
  const calls = path.join(directory, "calls");
  const cli = path.join(directory, "cli.cjs");
  await writeFile(
    cli,
    `
    const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
    appendFileSync(${JSON.stringify(calls)}, "1\\n");
    writeFileSync(${JSON.stringify(started)}, "ready");
    const timer = setInterval(() => {
      if (existsSync(${JSON.stringify(release)})) {
        clearInterval(timer);
        console.log("1.6.4");
        process.exit(0);
      }
    }, 20);
    `,
  );
  const launch = { command: process.execPath, args: [cli, "acp"], env: {} };
  const controllerA = new AbortController();
  const promiseA = readAgyVersion(launch, controllerA.signal);
  const promiseB = readAgyVersion(launch);

  await expect
    .poll(async () => {
      try {
        return await readFile(started, "utf8");
      } catch {
        return "";
      }
    })
    .toBe("ready");

  controllerA.abort(new Error("caller A cancelled"));
  await expect(promiseA).rejects.toThrow("caller A cancelled");

  await writeFile(release, "go");
  expect(await promiseB).toBe("1.6.4");
  expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
});

it("rejects immediately when given an already-aborted signal", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-agy-cli-"));
  directories.push(directory);
  const calls = path.join(directory, "calls");
  const cli = path.join(directory, "cli.cjs");
  await writeFile(
    cli,
    `
    const { appendFileSync } = require("node:fs");
    appendFileSync(${JSON.stringify(calls)}, "1\\n");
    console.log("1.6.4");
    `,
  );
  const controller = new AbortController();
  controller.abort(new Error("already aborted"));
  await expect(
    readAgyVersion({ command: process.execPath, args: [cli, "acp"], env: {} }, controller.signal),
  ).rejects.toThrow("already aborted");
  await expect(readFile(calls, "utf8")).rejects.toThrow();
});

it("returns the runtime cacheKey from inspectAgyLaunch even when version probing fails", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-agy-cli-"));
  directories.push(directory);
  const cli = path.join(directory, "cli.cjs");
  await writeFile(cli, `process.exit(1);`);
  const inspection = await inspectAgyLaunch({
    command: process.execPath,
    args: [cli, "acp"],
    env: { PATH: directory },
  });
  expect(inspection.cacheKey).toBeTruthy();
  expect(inspection.version).toBeUndefined();
  expect(inspection.prefix).toEqual([cli]);
  expect(inspection.error).toBeDefined();
});
