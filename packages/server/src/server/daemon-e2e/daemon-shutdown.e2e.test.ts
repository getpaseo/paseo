import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { expect, test } from "vitest";
import { withTimeout } from "../../utils/promise-timeout.js";

async function withDaemon(run: (listen: string, shutdown: () => Promise<void>) => Promise<void>) {
  const artifacts = fileURLToPath(new URL("../../../../../.artifacts/", import.meta.url));
  await mkdir(artifacts, { recursive: true });
  const home = await mkdtemp(path.join(artifacts, "paseo-shutdown-"));
  const worker = fork(fileURLToPath(new URL("../daemon-worker.ts", import.meta.url)), [], {
    execArgv: ["--import", "tsx"],
    silent: true,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
      ),
      HOME: home,
      USERPROFILE: home,
      PASEO_HOME: home,
      PASEO_LISTEN: "127.0.0.1:0",
      PASEO_RELAY_ENABLED: "false",
      PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
    },
  });
  let output = "";
  worker.stdout?.on("data", (chunk) => {
    output += String(chunk);
  });
  worker.stderr?.on("data", (chunk) => {
    output += String(chunk);
  });
  const closed = once(worker, "close");
  const exited = once(worker, "exit");
  const heartbeat = setInterval(() => {
    if (worker.connected) worker.send({ type: "paseo:supervisor-heartbeat" }, () => {});
  }, 500);

  try {
    const listen = await waitForReady();
    await run(listen, shutdown);
  } finally {
    clearInterval(heartbeat);
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
    await rm(home, { recursive: true, force: true });
  }

  async function waitForReady() {
    const ready = new Promise<string>((resolve, reject) => {
      worker.on("message", (message) => {
        if (message?.type === "paseo:ready" && typeof message.listen === "string") {
          resolve(message.listen);
        }
      });
      void exited.then(([code]) =>
        reject(new Error(`Daemon exited during startup (${code}): ${output}`)),
      );
    });

    return await withTimeout(ready, 30_000, "Daemon did not start");
  }

  async function shutdown() {
    worker.send({ type: "paseo:graceful-shutdown", reason: "test_shutdown" });
    const [code, signal] = await withTimeout(closed, 15_000, "Daemon did not exit");
    expect({ code, signal, forced: output.includes("Forcing shutdown") }).toEqual({
      code: 0,
      signal: null,
      forced: false,
    });
  }
}

async function withPeer(listen: string, run: (socket: WebSocket) => Promise<void>) {
  const socket = new WebSocket(`ws://${listen}/ws`, { handshakeTimeout: 5_000 });
  try {
    await once(socket, "open");
    await run(socket);
  } finally {
    socket.terminate();
  }
}

async function startSession(socket: WebSocket) {
  const status = once(socket, "message");
  socket.send(
    JSON.stringify({
      type: "hello",
      clientId: "shutdown-peer",
      clientType: "browser",
      protocolVersion: 1,
    }),
  );
  const [data] = await withTimeout(status, 5_000, "Daemon did not send server info");
  expect(JSON.parse(String(data))).toMatchObject({
    type: "session",
    message: { type: "status", payload: { status: "server_info" } },
  });
}

test("the daemon exits cleanly and closes a responsive peer", async () => {
  await withDaemon((listen, shutdown) =>
    withPeer(listen, async (socket) => {
      await startSession(socket);
      const closed = once(socket, "close");
      await shutdown();
      const [code] = await withTimeout(closed, 5_000, "Peer did not close");
      expect(code).toBe(1005);
    }),
  );
}, 60_000);

test("the daemon exits cleanly with a silent session", async () => {
  await withDaemon((listen, shutdown) =>
    withPeer(listen, async (socket) => {
      await startSession(socket);
      socket.pause();
      await shutdown();
    }),
  );
}, 60_000);

test("the daemon exits cleanly with a silent peer awaiting hello", async () => {
  await withDaemon((listen, shutdown) =>
    withPeer(listen, async (socket) => {
      socket.pause();
      await shutdown();
    }),
  );
}, 60_000);
