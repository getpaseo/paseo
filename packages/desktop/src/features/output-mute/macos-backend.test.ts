import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMacOsOutputMuteBackend } from "./macos-backend";

const helperSources = path.resolve(__dirname, "../../../native/output-mute");

// Windows has no backend, and cannot run the stand-in helper's shebang.
describe.skipIf(process.platform === "win32")("createMacOsOutputMuteBackend", () => {
  let directory: string;
  const helpers: ChildProcessWithoutNullStreams[] = [];
  const startHelper = (helperPath: string) => {
    const helper = spawn(helperPath, [], { stdio: "pipe" });
    helpers.push(helper);
    return helper;
  };
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "paseo-output-mute-"));
  });
  afterEach(async () => {
    for (const helper of helpers.splice(0)) {
      const isRunning =
        helper.pid !== undefined && helper.exitCode === null && helper.signalCode === null;
      if (!isRunning) continue;
      const exited = once(helper, "exit");
      helper.stdin.end();
      await exited;
    }
    rmSync(directory, { recursive: true, force: true });
  });

  /** A real child process that speaks the helper's protocol. `onLine` sees `id`, `state` and `starts`. */
  function createBackend(onLine: string, { timeoutMs = 10_000 } = {}) {
    const helperPath = path.join(directory, "helper");
    const journalPath = path.join(directory, "journal");
    writeFileSync(
      helperPath,
      `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const journal = (line) => appendFileSync(${JSON.stringify(journalPath)}, line + "\\n");
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
journal("start");
const starts = readFileSync(${JSON.stringify(journalPath)}, "utf8").split("start").length - 1;
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const [, id, state] = line.split(" ");
  journal(state);
  ${onLine}
});
`,
    );
    chmodSync(helperPath, 0o755);
    const logged: string[] = [];
    const backend = createMacOsOutputMuteBackend({
      helperPath,
      startHelper,
      timeoutMs,
      log: { info: (message) => logged.push(message), warn: (message) => logged.push(message) },
    });
    const journal = () =>
      existsSync(journalPath) ? readFileSync(journalPath, "utf8").trim().split("\n") : [];
    return { backend, logged, journal };
  }

  const SETTLE = `send({ type: "settled", id: Number(id) });`;

  it("keeps one helper across dictations and starts it only when something needs muting", async () => {
    const { backend, journal } = createBackend(SETTLE);
    await backend.setDesiredMuted(false);
    expect(journal()).toEqual([]);
    await backend.setDesiredMuted(true);
    await backend.setDesiredMuted(false);
    await backend.setDesiredMuted(true);
    expect(journal()).toEqual(["start", "muted", "unmuted", "muted"]);
  });

  it("logs the helper's transitions", async () => {
    const transition = {
      desiredMuted: true,
      deviceId: 73,
      profileKey: "73@16000/1",
      observedMuted: false,
      ownedProfiles: ["73@16000/1"],
    };
    const { backend, logged } = createBackend(
      `send({ type: "transition", action: "mute", ...${JSON.stringify(transition)} }); ${SETTLE}`,
    );
    await backend.setDesiredMuted(true);
    expect(logged).toEqual([`[output-mute] mute ${JSON.stringify(transition)}`]);
  });

  it("fails the request when the helper dies, and starts another for the next one", async () => {
    const { backend, journal } = createBackend(`if (starts === 1) process.exit(3); ${SETTLE}`);
    await expect(backend.setDesiredMuted(true)).rejects.toThrow("exited");
    await backend.setDesiredMuted(false);
    await backend.setDesiredMuted(true);
    expect(journal().filter((line) => line === "start")).toHaveLength(2);
  });

  it("fails the request when the helper does not answer in time", async () => {
    const { backend } = createBackend("", { timeoutMs: 50 });
    await expect(backend.setDesiredMuted(true)).rejects.toThrow("did not respond");
  });

  it("fails without crashing when there is no helper", async () => {
    const backend = createMacOsOutputMuteBackend({
      helperPath: path.join(directory, "missing"),
      startHelper,
      log: { info: () => {}, warn: () => {} },
    });
    await expect(backend.setDesiredMuted(true)).rejects.toThrow("ENOENT");
    await backend.setDesiredMuted(false);
  });

  it("keeps a Bluetooth headset's profiles apart (native simulator)", () => {
    const simulator = path.join(directory, "simulator");
    execFileSync("c++", [
      "-std=c++17",
      "-Wall",
      "-Wextra",
      path.join(helperSources, "src/output_mute_machine.cpp"),
      path.join(helperSources, "test/output_mute_machine_test.cpp"),
      "-o",
      simulator,
    ]);
    const output = execFileSync(simulator, { encoding: "utf8" });
    expect(output).toContain("ok muteAndUnmuteByDeviceInverts");
    expect(output).not.toContain("FAILED");
  }, 60_000);

  it.runIf(process.platform === "darwin")(
    "drives the real CoreAudio helper",
    async () => {
      const helperPath = path.join(directory, "paseo-output-mute");
      execFileSync(process.execPath, [
        path.resolve(__dirname, "../../../scripts/build-output-mute-helper.mjs"),
        "--output",
        helperPath,
      ]);
      const warnings: string[] = [];
      const backend = createMacOsOutputMuteBackend({
        helperPath,
        startHelper,
        log: { info: () => {}, warn: (message) => warnings.push(message) },
      });
      // Settles whether or not this machine has an output that can be muted.
      await backend.setDesiredMuted(true);
      await backend.setDesiredMuted(false);
      expect(warnings).toEqual([]);
    },
    120_000,
  );
});
