import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:net";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { createTerminalWorkerProcessInspector } from "../terminal/terminal-worker-processes.js";
import { TERMINAL_WORKER_MARKER_ARG } from "../terminal/terminal-worker-record.js";
import { type TerminalWorkerIdentityTarget, waitForProcessExit } from "./process-probe.js";
import { createTempDir } from "./temp-dir.js";

function spawnTestProcess(args: string[]): ChildProcess {
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  onTestFinished(() => terminateChild(child));
  return child;
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill("SIGKILL");
  await waitForProcessExit({ kind: "child-process", child }, { timeoutMs: 5_000 }).catch(() => {});
}

async function createSocketPath(prefix: string): Promise<string> {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${prefix}-${randomUUID()}`;
  }
  const dir = await createTempDir(`${prefix}-`);
  return path.join(dir, "endpoint.sock");
}

function createManagedServer(): Server {
  const server = createServer((socket) => {
    socket.on("error", () => {});
  });
  onTestFinished(async () => {
    if (!server.listening) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });
  return server;
}

async function listenSocketServer(socketPath: string): Promise<Server> {
  const server = createManagedServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

async function listenTcpServer(): Promise<{ server: Server; port: number }> {
  const server = createManagedServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected numeric TCP address");
  }
  return { server, port: address.port };
}

function waitForStdoutLine(child: ChildProcess, expectedLine: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer | string) => {
      buffer += String(chunk);
      if (buffer.includes(expectedLine)) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Process exited before "${expectedLine}" (code=${code}, signal=${signal})`));
    };
    const cleanup = () => {
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
  });
}

function closeAfter(server: Server, delayMs: number): void {
  setTimeout(() => {
    server.close();
  }, delayMs);
}

function killAfter(child: ChildProcess, delayMs: number): void {
  setTimeout(() => {
    child.kill("SIGKILL");
  }, delayMs);
}

async function spawnSocketListenerProcess(
  socketPath: string,
  extraArgs: string[] = [],
): Promise<ChildProcess> {
  const script = `
    const net = require("node:net");
    const server = net.createServer((socket) => socket.on("error", () => {}));
    server.listen(${JSON.stringify(socketPath)}, () => {
      process.stdout.write("ready\\n");
    });
    setInterval(() => {}, 1e9);
  `;
  const child = spawnTestProcess(["-e", script, "--", ...extraArgs]);
  await waitForStdoutLine(child, "ready");
  return child;
}

describe("process-probe", () => {
  describe("child-process", () => {
    test("waits until a real child process exits", async () => {
      const child = spawnTestProcess(["-e", "setTimeout(() => process.exit(0), 100);"]);

      await expect(
        waitForProcessExit({ kind: "child-process", child }, { timeoutMs: 5_000 }),
      ).resolves.toBeUndefined();
      expect(child.exitCode).toBe(0);
    });

    test("resolves immediately when the child process already exited", async () => {
      const child = spawnTestProcess(["-e", "process.exit(0);"]);
      await waitForProcessExit({ kind: "child-process", child }, { timeoutMs: 5_000 });

      await expect(
        waitForProcessExit({ kind: "child-process", child }, { timeoutMs: 0 }),
      ).resolves.toBeUndefined();
    });

    test("times out with target kind and last state when the child keeps running", async () => {
      const child = spawnTestProcess(["-e", "setInterval(() => {}, 1e9);"]);

      await expect(
        waitForProcessExit({ kind: "child-process", child }, { timeoutMs: 120 }),
      ).rejects.toThrow(/child-process .*still running/);
    });
  });

  describe("socket", () => {
    test("waits for an active socket listener to close", async () => {
      const socketPath = await createSocketPath("pp-sock");
      const server = await listenSocketServer(socketPath);

      closeAfter(server, 100);

      await expect(
        waitForProcessExit({ kind: "socket", socketPath }, { timeoutMs: 5_000, intervalMs: 25 }),
      ).resolves.toBeUndefined();
    });

    test("detects exit when a child process listening on a socket is killed", async () => {
      const socketPath = await createSocketPath("pp-child-sock");
      const child = await spawnSocketListenerProcess(socketPath);

      killAfter(child, 100);

      await expect(
        waitForProcessExit({ kind: "socket", socketPath }, { timeoutMs: 5_000, intervalMs: 25 }),
      ).resolves.toBeUndefined();
    });

    test("times out with diagnostic detail when the socket remains accepting", async () => {
      const socketPath = await createSocketPath("pp-sock-open");
      await listenSocketServer(socketPath);

      await expect(
        waitForProcessExit({ kind: "socket", socketPath }, { timeoutMs: 120, intervalMs: 25 }),
      ).rejects.toThrow(/socket .*still accepting connections/);
    });
  });

  describe("tcp", () => {
    test("waits for a TCP listener to close", async () => {
      const { server, port } = await listenTcpServer();

      closeAfter(server, 100);

      await expect(
        waitForProcessExit({ kind: "tcp", port }, { timeoutMs: 5_000, intervalMs: 25 }),
      ).resolves.toBeUndefined();
    });

    test("times out with diagnostic detail when the TCP endpoint stays open", async () => {
      const { port } = await listenTcpServer();

      await expect(
        waitForProcessExit({ kind: "tcp", port }, { timeoutMs: 120, intervalMs: 25 }),
      ).rejects.toThrow(
        /tcp \(127\.0\.0\.1:\d+\) to exit; last observed state: endpoint is still accepting/,
      );
    });

    test("handles synchronous createConnection errors cleanly inside probeSocketConnection", async () => {
      await expect(
        waitForProcessExit({ kind: "tcp", port: -1 }, { timeoutMs: 60, intervalMs: 20 }),
      ).rejects.toThrow(/connect probe error \(ERR_SOCKET_BAD_PORT\)/);
    });
  });

  describe("terminal-worker", () => {
    test("waits for a live terminal worker process to exit", async () => {
      const recordId = `probe-worker-${randomUUID()}`;
      const socketPath = await createSocketPath("pp-worker");
      const child = await spawnSocketListenerProcess(socketPath, [
        TERMINAL_WORKER_MARKER_ARG,
        recordId,
      ]);

      const record: TerminalWorkerIdentityTarget = {
        pid: child.pid!,
        socketPath,
        recordId,
        createdAt: new Date().toISOString(),
      };

      killAfter(child, 100);

      await expect(
        waitForProcessExit(
          { kind: "terminal-worker", record },
          { timeoutMs: 5_000, intervalMs: 25 },
        ),
      ).resolves.toBeUndefined();
    });

    test("treats a live unrelated pid with a closed socket as exited (recycled PID case)", async () => {
      const unrelated = spawnTestProcess(["-e", "setInterval(() => {}, 1e9);"]);
      const closedSocketPath = await createSocketPath("pp-recycled");
      const record: TerminalWorkerIdentityTarget = {
        pid: unrelated.pid!,
        socketPath: closedSocketPath,
        recordId: `missing-worker-${randomUUID()}`,
        createdAt: new Date().toISOString(),
      };

      await expect(
        waitForProcessExit(
          { kind: "terminal-worker", record },
          { timeoutMs: 5_000, intervalMs: 25 },
        ),
      ).resolves.toBeUndefined();
      expect(unrelated.exitCode).toBeNull();
    });

    test("times out reporting stranded state when socket closed but marked worker still runs", async () => {
      const recordId = `stranded-worker-${randomUUID()}`;
      const closedSocketPath = await createSocketPath("pp-stranded");
      const stranded = spawnTestProcess([
        "-e",
        "setInterval(() => {}, 1e9);",
        "--",
        TERMINAL_WORKER_MARKER_ARG,
        recordId,
      ]);
      const record: TerminalWorkerIdentityTarget = {
        pid: stranded.pid!,
        socketPath: closedSocketPath,
        recordId,
        createdAt: new Date().toISOString(),
      };

      await expect(
        waitForProcessExit(
          {
            kind: "terminal-worker",
            record,
            inspector: {
              inspect: async () => ({
                status: "alive",
                snapshot: {
                  pid: stranded.pid!,
                  commandLine: `${process.execPath} -e ... -- ${TERMINAL_WORKER_MARKER_ARG} ${recordId}`,
                  startedAt: null,
                },
              }),
            },
          },
          { timeoutMs: 120, intervalMs: 25 },
        ),
      ).rejects.toThrow(/terminal-worker .*ownership=stranded/);
    });
  });

  describe("process-identity", () => {
    test("waits until a process identified by pid and birth time exits", async () => {
      const child = spawnTestProcess(["-e", "setInterval(() => {}, 1e9);"]);
      const inspector = createTerminalWorkerProcessInspector();
      const inspection = await inspector.inspect(child.pid!);
      expect(inspection.status).toBe("alive");
      if (inspection.status !== "alive" || !inspection.snapshot.startedAt) {
        throw new Error("Expected process inspection to report startedAt");
      }

      const startedAt = inspection.snapshot.startedAt;
      killAfter(child, 100);

      await expect(
        waitForProcessExit(
          { kind: "process-identity", pid: child.pid!, startedAt },
          { timeoutMs: 5_000, intervalMs: 25 },
        ),
      ).resolves.toBeUndefined();
    });

    test("treats a mismatched birth time on a live pid as exited (recycled PID case)", async () => {
      const unrelated = spawnTestProcess(["-e", "setInterval(() => {}, 1e9);"]);
      const staleBirthTime =
        process.platform === "win32" ? "/Date(0)/" : "Thu Jan  1 00:00:00 1970";

      await expect(
        waitForProcessExit(
          { kind: "process-identity", pid: unrelated.pid!, startedAt: staleBirthTime },
          { timeoutMs: 5_000, intervalMs: 25 },
        ),
      ).resolves.toBeUndefined();
      expect(unrelated.exitCode).toBeNull();
    });

    test("times out with diagnostic detail while the matching process keeps running", async () => {
      const child = spawnTestProcess(["-e", "setInterval(() => {}, 1e9);"]);
      const inspector = createTerminalWorkerProcessInspector();
      const inspection = await inspector.inspect(child.pid!);
      expect(inspection.status).toBe("alive");
      if (inspection.status !== "alive" || !inspection.snapshot.startedAt) {
        throw new Error("Expected process inspection to report startedAt");
      }

      await expect(
        waitForProcessExit(
          {
            kind: "process-identity",
            pid: child.pid!,
            startedAt: inspection.snapshot.startedAt,
            inspector: { inspect: async () => inspection },
          },
          { timeoutMs: 120, intervalMs: 25 },
        ),
      ).rejects.toThrow(/process-identity .*still running/);
    });

    test("rejects empty startedAt immediately", async () => {
      await expect(
        waitForProcessExit({ kind: "process-identity", pid: process.pid, startedAt: "   " }),
      ).rejects.toThrow(/non-empty startedAt/);
    });

    test("bounds slow process inspection to the caller's remaining timeout", async () => {
      const neverResolvingInspector = {
        inspect: () => new Promise<never>(() => {}),
      };
      const start = Date.now();
      await expect(
        waitForProcessExit(
          {
            kind: "process-identity",
            pid: 999_999,
            startedAt: "Thu Jan  1 00:00:00 1970",
            inspector: neverResolvingInspector,
          },
          { timeoutMs: 80, intervalMs: 20 },
        ),
      ).rejects.toThrow(/process inspection timed out/);
      expect(Date.now() - start).toBeLessThan(1_000);
    });
  });
});
