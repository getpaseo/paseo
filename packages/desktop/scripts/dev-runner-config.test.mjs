import { describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  createElectronSpawnOptions,
  killChild,
  registerDevRunnerShutdownSignals,
  resolveChildKillTarget,
} from "./dev-runner-config.mjs";

describe("desktop dev process ownership", () => {
  test("runs the signal-handling runner in the process the workspace shell starts", () => {
    const paseoConfig = JSON.parse(
      readFileSync(new URL("../../../paseo.json", import.meta.url), "utf8"),
    );
    const serviceScript = readFileSync(
      new URL("../../../scripts/dev-service.mjs", import.meta.url),
      "utf8",
    );
    const devScript = readFileSync(new URL("./dev.mjs", import.meta.url), "utf8");

    expect(paseoConfig.scripts.desktop.command).toBe("node ./scripts/dev-service.mjs desktop");
    expect(serviceScript).toContain("await import(launcher.href)");
    expect(devScript).toContain('await import("./dev-runner.mjs")');
  });

  test("keeps Electron in the runner process group", () => {
    const options = createElectronSpawnOptions({
      env: { PATH: "/usr/bin" },
      colorEnv: { FORCE_COLOR: "1" },
      expoDevUrl: "http://localhost:8082",
    });

    expect(options).toMatchObject({
      detached: false,
      env: {
        PATH: "/usr/bin",
        FORCE_COLOR: "1",
        EXPO_DEV_URL: "http://localhost:8082",
      },
    });
  });

  test("targets the whole process group for detached child trees", () => {
    expect(resolveChildKillTarget(42, true)).toBe(-42);
    expect(resolveChildKillTarget(42, false)).toBe(42);
  });

  test("stops a child that owns its tree together with the processes it started", async () => {
    const parent = spawn(
      process.execPath,
      [
        "-e",
        `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
         console.log(child.pid);
         setInterval(() => {}, 1000);`,
      ],
      { detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"] },
    );
    const [output] = await once(parent.stdout, "data");
    const grandchild = Number(String(output).trim());

    killChild({ pid: parent.pid, ownsTree: true }, "SIGTERM");

    await expect.poll(() => isRunning(grandchild), { timeout: 5000 }).toBe(false);
  });

  test("stops children when the owning terminal hangs up", () => {
    const listeners = new Map();
    const receivedSignals = [];

    registerDevRunnerShutdownSignals({
      signalSource: {
        on(signal, listener) {
          listeners.set(signal, listener);
        },
      },
      stop(signal) {
        receivedSignals.push(signal);
      },
    });

    expect(Array.from(listeners.keys())).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
    listeners.get("SIGHUP")();
    expect(receivedSignals).toEqual(["SIGTERM"]);
  });
});

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
