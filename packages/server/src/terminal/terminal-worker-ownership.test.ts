import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { spawn } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { deserialize as v8Deserialize, serialize as v8Serialize } from "node:v8";
import { describe, expect, it } from "vitest";
import type {
  ManagedProcessCommandRunner,
  ManagedProcessInspection,
  ManagedProcessTable,
} from "../server/managed-processes/managed-processes.js";
import {
  authorizeTerminalWorkerTermination,
  classifyTerminalProgramProcess,
  identifyTerminalWorker,
} from "./terminal-worker-ownership.js";
import { createTerminalWorkerProcessInspector } from "./terminal-worker-processes.js";
import { TERMINAL_WORKER_MARKER_ARG, type TerminalWorkerRecord } from "./terminal-worker-record.js";

const BIRTH = "Wed Oct 21 18:12:49 2026";
const OTHER_BIRTH = "Wed Oct 21 18:13:02 2026";
const RECORD_ID = "a2150ec8-8414-4b1e-abe9-b3976cf419c7";
const ABSENT_SOCKET =
  process.platform === "win32"
    ? `\\\\.\\pipe\\paseo-absent-ownership-test-${RECORD_ID}`
    : `/tmp/paseo-absent-ownership-test-${RECORD_ID}.sock`;
const LEGACY_ABSENT_SOCKET =
  process.platform === "win32"
    ? "\\\\.\\pipe\\paseo-absent-legacy-ownership-test"
    : "/tmp/paseo-absent-legacy-ownership-test.sock";

function alive(startedAt: string | null, commandLine: string | null): ManagedProcessInspection {
  return { status: "alive", snapshot: { pid: 4242, startedAt, commandLine } };
}

function inspectorReturning(inspection: ManagedProcessInspection): ManagedProcessTable & {
  inspectedPids: number[];
} {
  const inspectedPids: number[] = [];
  return {
    inspectedPids,
    inspect: async (pid) => {
      inspectedPids.push(pid);
      return inspection;
    },
  };
}

function workerRecord(overrides: Partial<TerminalWorkerRecord> = {}): TerminalWorkerRecord {
  return {
    recordId: RECORD_ID,
    pid: process.pid,
    bootId: null,
    createdAt: new Date().toISOString(),
    protocolVersion: 5,
    paseoVersion: "0.21.1",
    socketPath: ABSENT_SOCKET,
    secret: "test-secret",
    terminals: [],
    ...overrides,
  };
}

function handleLegacyAuthSocket(socket: Socket): void {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 4) return;
    const len = buf.readUInt32BE(0);
    if (buf.length < 4 + len) return;
    const payload = buf.subarray(4, 4 + len);
    expect(payload[0]).toBe(0xff);
    const msg = v8Deserialize(payload) as { type: string; secret: string };
    if (msg.type === "hello" && msg.secret === "legacy-secret") {
      const ack = v8Serialize({ type: "helloAck", pid: process.pid, protocolVersion: 5 });
      const hdr = Buffer.allocUnsafe(4);
      hdr.writeUInt32BE(ack.length, 0);
      socket.write(Buffer.concat([hdr, ack]));
    }
  });
}

function listenLegacyAuthServer(socketPath: string): Promise<Server> {
  const server = createServer(handleLegacyAuthSocket);
  return new Promise((resolve) => server.listen(socketPath, () => resolve(server)));
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid!;
}

describe("terminal program ownership", () => {
  it("owns a program that ran exec: same pid and birth time, new command line", () => {
    expect(
      classifyTerminalProgramProcess({ startedAt: BIRTH }, alive(BIRTH, "sleep 100000")),
    ).toEqual({ status: "owned" });
  });

  it("treats a reused pid with the same command line but another birth time as unrelated", () => {
    expect(
      classifyTerminalProgramProcess({ startedAt: BIRTH }, alive(OTHER_BIRTH, "/bin/zsh -l")),
    ).toMatchObject({ status: "unrelated" });
  });

  it("never owns a process without a birth time on either side, whatever its command", () => {
    expect(
      classifyTerminalProgramProcess({ startedAt: BIRTH }, alive(null, "/bin/zsh -l")),
    ).toMatchObject({ status: "unknown" });
    expect(
      classifyTerminalProgramProcess({ startedAt: null }, alive(BIRTH, "/bin/zsh -l")),
    ).toMatchObject({ status: "unknown" });
  });

  it("reports an inspection error as unknown, not gone", () => {
    expect(
      classifyTerminalProgramProcess(
        { startedAt: BIRTH },
        { status: "error", error: new Error("ps failed") },
      ),
    ).toMatchObject({ status: "unknown", reason: expect.stringContaining("ps failed") });
  });

  it("reports a missing process as gone", () => {
    expect(classifyTerminalProgramProcess({ startedAt: BIRTH }, { status: "not-found" })).toEqual({
      status: "gone",
    });
  });
});

describe("terminal worker ownership", () => {
  it("identifies a live worker with an accepting socket as owned without inspecting the process", async () => {
    const inspector = inspectorReturning({
      status: "error",
      error: new Error("should not inspect when socket accepts"),
    });

    expect(
      await identifyTerminalWorker(workerRecord(), {
        inspector,
        probeSocket: async () => "accepting",
      }),
    ).toEqual({ status: "owned" });
    expect(inspector.inspectedPids).toEqual([]);
  });

  it("identifies a live owned worker with a refused socket as stranded via its worker marker", async () => {
    const inspector = inspectorReturning(
      alive(
        BIRTH,
        `"D:\\Paseo\\Paseo.exe" "C:\\Users\\User\\.paseo\\terminal-worker\\terminal-worker.mjs" "${TERMINAL_WORKER_MARKER_ARG}" "${RECORD_ID}" --paseo-home "C:\\Users\\User\\.paseo"`,
      ),
    );
    const record = workerRecord();

    expect(
      await identifyTerminalWorker(record, {
        inspector,
        probeSocket: async () => "refused",
      }),
    ).toEqual({ status: "stranded" });
    expect(inspector.inspectedPids).toEqual([process.pid]);

    expect(
      await authorizeTerminalWorkerTermination(record, {
        inspector,
        probeSocket: async () => "refused",
      }),
    ).toEqual({ status: "stranded" });
  });

  it("authorizes termination for a legacy socket path when process identity proves a stranded worker", async () => {
    const inspector = inspectorReturning(
      alive(BIRTH, `node terminal-worker.mjs ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`),
    );
    const record = workerRecord({
      socketPath: LEGACY_ABSENT_SOCKET,
      identity: {
        startedAt: BIRTH,
        commandLine: `node terminal-worker.mjs ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`,
      },
    });

    expect(
      await authorizeTerminalWorkerTermination(record, {
        inspector,
        probeSocket: async () => "refused",
      }),
    ).toEqual({ status: "stranded" });
  });

  it("classifies a live unrelated or reused pid with a refused socket as unrelated", async () => {
    const unrelatedInspector = inspectorReturning(alive(BIRTH, "node unrelated-app.js"));
    expect(
      await identifyTerminalWorker(workerRecord(), {
        inspector: unrelatedInspector,
        probeSocket: async () => "refused",
      }),
    ).toMatchObject({ status: "unrelated" });

    const otherWorkerInspector = inspectorReturning(
      alive(BIRTH, `node terminal-worker.mjs ${TERMINAL_WORKER_MARKER_ARG} another-record-id`),
    );
    expect(
      await identifyTerminalWorker(workerRecord(), {
        inspector: otherWorkerInspector,
        probeSocket: async () => "refused",
      }),
    ).toMatchObject({ status: "unrelated" });

    const mismatchedBirthInspector = inspectorReturning(
      alive(OTHER_BIRTH, `node terminal-worker.mjs ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`),
    );
    expect(
      await identifyTerminalWorker(
        workerRecord({
          identity: {
            startedAt: BIRTH,
            commandLine: `node terminal-worker.mjs ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`,
          },
        }),
        {
          inspector: mismatchedBirthInspector,
          probeSocket: async () => "refused",
        },
      ),
    ).toMatchObject({ status: "unrelated" });

    // Windows elevated/SYSTEM process reusing the pid: CommandLine is null, CreationDate is newer than record.createdAt.
    const recordCreatedMs = Date.parse("2026-10-21T18:12:50.000Z");
    expect(
      await identifyTerminalWorker(
        workerRecord({ createdAt: new Date(recordCreatedMs).toISOString() }),
        {
          inspector: inspectorReturning(alive(`/Date(${recordCreatedMs + 15_000})/`, null)),
          probeSocket: async () => "refused",
        },
      ),
    ).toMatchObject({
      status: "unrelated",
      reason: expect.stringContaining("after worker record was created"),
    });

    // POSIX EPERM proves another user owns the pid without probing the socket or inspecting.
    const epermInspector = inspectorReturning({
      status: "error",
      error: new Error("should not inspect after POSIX EPERM"),
    });
    let probed = false;
    expect(
      await identifyTerminalWorker(workerRecord(), {
        inspector: epermInspector,
        platform: "linux",
        checkPid: () => "eperm",
        probeSocket: async () => {
          probed = true;
          return "refused";
        },
      }),
    ).toMatchObject({ status: "unrelated", reason: expect.stringContaining("another user") });
    expect(probed).toBe(false);
    expect(epermInspector.inspectedPids).toEqual([]);
  });

  it("classifies a live pid with a refused socket as unverified when ownership cannot be proven", async () => {
    const recordCreatedAt = "2026-10-21T18:12:50.000Z";
    const earlierBirth = `/Date(${Date.parse(recordCreatedAt) - 10_000})/`;

    // Process inspection unavailable (e.g. broken PowerShell on Windows).
    expect(
      await identifyTerminalWorker(workerRecord({ createdAt: recordCreatedAt }), {
        inspector: inspectorReturning({
          status: "error",
          error: new Error("powershell unavailable"),
        }),
        probeSocket: async () => "refused",
      }),
    ).toMatchObject({
      status: "unverified",
      reason: expect.stringContaining("powershell unavailable"),
    });

    // Live process whose command line cannot be read and whose birth time predates the record.
    expect(
      await identifyTerminalWorker(workerRecord({ createdAt: recordCreatedAt }), {
        inspector: inspectorReturning(alive(earlierBirth, null)),
        probeSocket: async () => "refused",
      }),
    ).toMatchObject({ status: "unverified", reason: "command line unavailable" });

    // Legacy record with recorded birth time when inspection omits birth time.
    expect(
      await identifyTerminalWorker(
        workerRecord({
          createdAt: recordCreatedAt,
          identity: {
            startedAt: BIRTH,
            commandLine: `node terminal-worker.mjs ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`,
          },
        }),
        {
          inspector: inspectorReturning(
            alive(null, `node terminal-worker.mjs ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`),
          ),
          probeSocket: async () => "refused",
        },
      ),
    ).toMatchObject({ status: "unverified", reason: "birth time unavailable" });
  });

  it("keeps an inconclusive socket probe as unknown without running process inspection", async () => {
    const inspector = inspectorReturning({
      status: "error",
      error: new Error("should not inspect on inconclusive socket probe"),
    });

    expect(
      await identifyTerminalWorker(workerRecord(), {
        inspector,
        probeSocket: async () => "unknown",
      }),
    ).toEqual({ status: "unknown", reason: "worker socket probe inconclusive" });
    expect(inspector.inspectedPids).toEqual([]);
  });

  it("reports a dead pid (ESRCH) as gone without probing the socket or inspecting the process", async () => {
    const pid = await deadPid();
    let probed = false;
    const inspector = inspectorReturning({
      status: "error",
      error: new Error("should not inspect a dead pid"),
    });

    expect(
      await identifyTerminalWorker(workerRecord({ pid }), {
        inspector,
        probeSocket: async () => {
          probed = true;
          return "refused";
        },
      }),
    ).toEqual({ status: "gone" });
    expect(probed).toBe(false);
    expect(inspector.inspectedPids).toEqual([]);
  });

  it("reports gone when a live pid vanishes before process inspection completes", async () => {
    const inspector = inspectorReturning({ status: "not-found" });

    expect(
      await identifyTerminalWorker(workerRecord(), {
        inspector,
        probeSocket: async () => "refused",
      }),
    ).toEqual({ status: "gone" });
  });

  it("inspects Windows worker processes via the process table without enabling program birth times", async () => {
    const commands: Array<{ command: string; args: string[] }> = [];
    const commandRunner: ManagedProcessCommandRunner = {
      exec: async (command, args) => {
        commands.push({ command, args });
        return {
          stdout: JSON.stringify({
            ProcessId: 28608,
            CommandLine: `"D:\\Paseo\\Paseo.exe" "C:\\Users\\User\\.paseo\\terminal-worker\\terminal-worker.mjs" ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`,
            CreationDate: "/Date(1781951440000)/",
          }),
          stderr: "",
        };
      },
    };
    const inspector = createTerminalWorkerProcessInspector({
      platform: "win32",
      commandRunner,
    });

    expect(inspector.reportsBirthTimes).toBe(false);
    expect(inspector.reportsSessions).toBe(false);
    expect(await inspector.listProcesses()).toEqual([]);
    expect(commands).toEqual([]);

    const inspection = await inspector.inspect(28608);
    expect(inspection).toEqual({
      status: "alive",
      snapshot: {
        pid: 28608,
        commandLine: `"D:\\Paseo\\Paseo.exe" "C:\\Users\\User\\.paseo\\terminal-worker\\terminal-worker.mjs" ${TERMINAL_WORKER_MARKER_ARG} ${RECORD_ID}`,
        startedAt: "/Date(1781951440000)/",
      },
    });
    expect(commands).toHaveLength(1);
  });

  it("treats a Windows stderr-only query failure as unverified rather than gone", async () => {
    const inspector = createTerminalWorkerProcessInspector({
      platform: "win32",
      commandRunner: {
        exec: async () => ({
          stdout: "",
          stderr: "Get-CimInstance : Invalid class",
        }),
      },
    });

    expect(
      await identifyTerminalWorker(workerRecord(), {
        inspector,
        probeSocket: async () => "refused",
      }),
    ).toMatchObject({
      status: "unverified",
      reason: expect.stringContaining("Get-CimInstance"),
    });
  });

  it("authenticates an accepting legacy socket over legacy v8 framing before forced termination", async () => {
    const dir = createTempDirSync("tw-legacy-auth-", { cleanup: "manual" });
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-legacy-auth-${Date.now()}`
        : path.join(dir, "legacy-worker.sock");
    const server = await listenLegacyAuthServer(socketPath);
    try {
      const record = workerRecord({
        protocolVersion: 5,
        socketPath,
        secret: "legacy-secret",
      });
      const ownership = await authorizeTerminalWorkerTermination(record, {
        inspector: inspectorReturning({
          status: "error",
          error: new Error("should not inspect"),
        }),
        probeSocket: async () => "accepting",
      });
      expect(ownership).toEqual({ status: "owned" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeTempDirSync(dir);
    }
  });
});
