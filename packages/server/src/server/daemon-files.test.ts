import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { daemonLogPath, readDaemonConfigSummary, readDaemonInstance } from "./daemon-files.js";
import { currentBootId } from "./pid-lock.js";
import { publishWorkerOwnerEndpoint } from "./worker-owner-endpoint.js";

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

// COMPAT(legacySupervisorOwnerEndpoint): added in v0.22.0, remove after 2027-06-15.
describe("readDaemonInstance under a supervisor that does not publish ownerEndpoint", () => {
  const ownerEndpoint = "/run/user/1000/paseo/owner-0123456789abcdef.sock";

  function writeSupervisorLock(home: string, fields: Record<string, unknown> = {}) {
    const bootId = currentBootId();
    writeFileSync(
      path.join(home, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        hostname: "test",
        uid: 0,
        listen: "127.0.0.1:6767",
        serverId: "srv_a",
        ...(bootId ? { bootId } : {}),
        ...fields,
      }),
    );
  }

  function writeWorkerRecord(home: string, fields: Record<string, unknown>) {
    writeFileSync(
      path.join(home, "worker-owner-endpoint.json"),
      JSON.stringify({
        pid: process.pid,
        supervisorPid: process.pid,
        serverId: "srv_a",
        ownerEndpoint,
        startedAt: new Date().toISOString(),
        ...fields,
      }),
    );
  }

  it("uses the owner endpoint the running worker of this supervisor published", async () => {
    const home = createTempHome();
    writeSupervisorLock(home);
    const withdraw = await publishWorkerOwnerEndpoint(home, {
      ownerEndpoint,
      serverId: "srv_a",
      supervisorPid: process.pid,
    });
    if (process.platform !== "win32") {
      expect(statSync(path.join(home, "worker-owner-endpoint.json")).mode & 0o777).toBe(0o600);
    }

    await expect(readDaemonInstance(home)).resolves.toMatchObject({ ownerEndpoint });

    await withdraw();
    expect(existsSync(path.join(home, "worker-owner-endpoint.json"))).toBe(false);
    expect((await readDaemonInstance(home))?.ownerEndpoint).toBeUndefined();
  });

  it("ignores a record from an exited worker, another server, or another supervisor", async () => {
    const home = createTempHome();
    writeSupervisorLock(home);
    const exitedPid = spawnSync(process.execPath, ["-e", ""]).pid;

    for (const stale of [
      { pid: exitedPid },
      { serverId: "srv_b" },
      { supervisorPid: exitedPid },
      { startedAt: new Date(0).toISOString(), bootId: "previous-boot" },
    ]) {
      writeWorkerRecord(home, stale);
      expect((await readDaemonInstance(home))?.ownerEndpoint).toBeUndefined();
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports an unreadable record instead of treating it as absent",
    async () => {
      const home = createTempHome();
      writeSupervisorLock(home);
      writeWorkerRecord(home, {});
      chmodSync(path.join(home, "worker-owner-endpoint.json"), 0o000);

      await expect(readDaemonInstance(home)).rejects.toMatchObject({ code: "EACCES" });
    },
  );

  it("keeps the supervisor's own owner endpoint and ignores the worker record", async () => {
    const home = createTempHome();
    writeSupervisorLock(home, { ownerEndpoint: "/run/user/1000/paseo/owner-supervisor.sock" });
    writeWorkerRecord(home, {});

    await expect(readDaemonInstance(home)).resolves.toMatchObject({
      ownerEndpoint: "/run/user/1000/paseo/owner-supervisor.sock",
    });
  });

  it("leaves a record published by a later worker when an earlier worker withdraws", async () => {
    const home = createTempHome();
    writeSupervisorLock(home);
    const withdrawEarlier = await publishWorkerOwnerEndpoint(home, {
      ownerEndpoint: "/run/user/1000/paseo/owner-earlier.sock",
      serverId: "srv_a",
      supervisorPid: process.pid,
    });
    // The parent test runner stands in for the running replacement worker.
    writeWorkerRecord(home, { pid: process.ppid });

    await withdrawEarlier();

    await expect(readDaemonInstance(home)).resolves.toMatchObject({ ownerEndpoint });
  });
});
