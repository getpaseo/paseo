import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { daemonLogPath, readDaemonConfigSummary } from "./daemon-files.js";

const tempHomes: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-daemon-files-"));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop();
    if (dir === undefined) break;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("daemon-files config readers", () => {
  it("defaults configured listen to 127.0.0.1:6767 only when config.json is missing", async () => {
    const home = createTempHome();
    await expect(readDaemonConfigSummary(home)).resolves.toEqual({
      configuredListen: "127.0.0.1:6767",
      logPath: path.join(home, "daemon.log"),
    });
    await expect(daemonLogPath(home)).resolves.toBe(path.join(home, "daemon.log"));
  });

  it("strips UTF-8 BOM when reading configured listen and log path", async () => {
    const home = createTempHome();
    writeFileSync(
      path.join(home, "config.json"),
      `\uFEFF${JSON.stringify({
        version: 1,
        daemon: { listen: "127.0.0.1:7777, 0.0.0.0:8888" },
        log: { file: { path: "logs/custom.log" } },
      })}`,
    );

    await expect(readDaemonConfigSummary(home)).resolves.toEqual({
      configuredListen: "127.0.0.1:7777",
      logPath: path.join(home, "logs/custom.log"),
    });
    await expect(daemonLogPath(home)).resolves.toBe(path.join(home, "logs/custom.log"));
  });

  it("surfaces malformed or invalid config errors and preserves explicit empty listen strings", async () => {
    const home = createTempHome();

    writeFileSync(path.join(home, "config.json"), "{broken");
    await expect(readDaemonConfigSummary(home)).rejects.toThrow(/Invalid JSON/);

    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ version: 1, daemon: { listen: 1234 } }),
    );
    await expect(readDaemonConfigSummary(home)).rejects.toThrow(/daemon\.listen/);

    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ version: 1, daemon: { listen: "" } }),
    );
    await expect(readDaemonConfigSummary(home)).resolves.toEqual({
      configuredListen: "",
      logPath: path.join(home, "daemon.log"),
    });
  });

  it("ignores log.file.path on rejected non-v1 config versions", async () => {
    const home = createTempHome();
    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        version: 2,
        log: { file: { path: "/tmp/should-not-redirect.log" } },
      }),
    );

    await expect(daemonLogPath(home)).resolves.toBe(path.join(home, "daemon.log"));
    await expect(readDaemonConfigSummary(home)).rejects.toThrow(/Invalid config/);
  });

  it("rejects schema-invalid configs consistently across summary and log path readers", async () => {
    const home = createTempHome();
    writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        daemon: { litsen: "localhost:7654" },
        log: { file: { path: "custom.log" } },
      }),
    );

    await expect(readDaemonConfigSummary(home)).rejects.toThrow(/Invalid config/);
    await expect(daemonLogPath(home)).resolves.toBe(path.join(home, "daemon.log"));
  });
});
