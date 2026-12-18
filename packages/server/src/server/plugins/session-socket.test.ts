import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";
import { PluginSessionSocket } from "./session-socket.js";

function forkEchoChild(): ChildProcess {
  return fork(
    fileURLToPath(new URL("./test-fixtures/plugin-session-echo.cjs", import.meta.url)),
    [],
    { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
}

async function waitForSpawn(child: ChildProcess): Promise<number> {
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  if (child.pid === undefined) throw new Error("Child process has no pid");
  return child.pid;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

describe("PluginSessionSocket", () => {
  it("preserves text and binary frame order across IPC", () => {
    const sent: PluginProcessRequest[] = [];
    const socket = new PluginSessionSocket({
      send(message, callback) {
        sent.push(message);
        callback?.(null);
        return true;
      },
    });

    socket.send("first");
    socket.send(new Uint8Array([1, 2, 3]));
    socket.send("last");

    expect(sent).toEqual([
      { type: "paseo_frame", data: "first", isBinary: false },
      { type: "paseo_frame", data: new Uint8Array([1, 2, 3]), isBinary: true },
      { type: "paseo_frame", data: "last", isBinary: false },
    ]);
  });

  it("reports bytes queued in child-process IPC for terminal backpressure", () => {
    const callbacks: Array<(error: Error | null) => void> = [];
    const socket = new PluginSessionSocket({
      send(_message, callback) {
        if (callback) callbacks.push(callback);
        return true;
      },
    });

    socket.send("hello");
    socket.send(new Uint8Array([1, 2, 3]));
    expect(socket.bufferedAmount).toBe(8);

    callbacks[0]?.(null);
    expect(socket.bufferedAmount).toBe(3);
    callbacks[1]?.(null);
    expect(socket.bufferedAmount).toBe(0);
  });
});

describe("PluginSessionSocket child-process transport", () => {
  it("round-trips ordered text and binary frames through a real child process", async () => {
    const child = forkEchoChild();
    const socket = new PluginSessionSocket(child);
    const received: Array<string | Uint8Array> = [];
    socket.on("message", (data) => received.push(data as string | Uint8Array));
    child.on("message", (message: PluginProcessMessage) => {
      if (message.type === "paseo_frame") socket.receive(message.data, message.isBinary);
    });

    try {
      socket.send("first");
      socket.send(new Uint8Array([1, 2, 3]));
      socket.send("last");
      await expect.poll(() => received.length, { timeout: 5_000 }).toBe(3);

      expect(received).toEqual(["first", new Uint8Array([1, 2, 3]), "last"]);
    } finally {
      child.kill();
    }
  });

  it("closes after the child's IPC channel has disconnected", async () => {
    const child = forkEchoChild();
    await waitForSpawn(child);
    const childErrors: unknown[] = [];
    child.on("error", (error) => childErrors.push(error));
    const socket = new PluginSessionSocket(child);
    let closed = false;
    socket.on("close", () => {
      closed = true;
    });
    const disconnected = new Promise<void>((resolve) => child.once("disconnect", () => resolve()));

    child.kill("SIGKILL");
    await disconnected;
    socket.close();
    await settle();

    expect(child.connected).toBe(false);
    expect(closed).toBe(true);
    expect(childErrors).toEqual([]);
  });
});
