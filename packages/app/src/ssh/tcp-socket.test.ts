import { describe, expect, it } from "vitest";
import { fromBase64, toBase64 } from "./base64";
import { createTcpConnector, TcpSocketError, type TcpSocketModule } from "./tcp-socket";

/** The native module's contract in memory: sockets connect, and the test plays the network. */
function createFakeTcpSocketModule() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const writes: { id: string; data: string }[] = [];
  const resumed: string[] = [];
  let opened = 0;

  function emit(eventName: "data" | "closed", event: unknown): void {
    for (const listener of listeners.get(eventName) ?? []) listener(event);
  }

  const module: TcpSocketModule = {
    async connect(host) {
      if (host === "unreachable.example.com") throw new Error("Connection refused");
      opened += 1;
      return `socket-${opened}`;
    },
    resume: (id) => resumed.push(id),
    write: (id, data) => writes.push({ id, data }),
    close: (id) => emit("closed", { id, error: null }),
    addListener(eventName, listener) {
      const set = listeners.get(eventName) ?? new Set();
      set.add(listener);
      listeners.set(eventName, set);
      return { remove: () => set.delete(listener) };
    },
  };
  return { module, emit, writes, resumed };
}

const encoder = new TextEncoder();

describe("TCP sockets from the native module", () => {
  it("starts reading only once the stream exists, and carries bytes both ways", async () => {
    const fake = createFakeTcpSocketModule();
    const socket = await createTcpConnector(fake.module)("build.example.com", 22);
    expect(fake.resumed).toEqual(["socket-1"]);

    fake.emit("data", {
      id: "socket-1",
      data: toBase64(encoder.encode("SSH-2.0-OpenSSH_9.9\r\n")),
    });
    fake.emit("data", { id: "socket-2", data: toBase64(encoder.encode("someone else's")) });
    const { value } = await socket.readable.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("SSH-2.0-OpenSSH_9.9\r\n");

    await socket.writable.getWriter().write(encoder.encode("SSH-2.0-undershell\r\n"));
    expect(fake.writes).toHaveLength(1);
    expect(new TextDecoder().decode(fromBase64(fake.writes[0].data))).toBe(
      "SSH-2.0-undershell\r\n",
    );
  });

  it("ends the stream on a clean close and fails it with the reason otherwise", async () => {
    const fake = createFakeTcpSocketModule();
    const connect = createTcpConnector(fake.module);
    const clean = await connect("build.example.com", 22);
    const broken = await connect("build.example.com", 22);

    await clean.close();
    expect(await clean.readable.getReader().read()).toEqual({ done: true, value: undefined });

    fake.emit("closed", { id: "socket-2", error: "Connection reset by peer" });
    await expect(broken.readable.getReader().read()).rejects.toThrow("Connection reset by peer");
  });

  it("takes a close without an error field as clean, as the iOS bridge may send nil", async () => {
    const fake = createFakeTcpSocketModule();
    const socket = await createTcpConnector(fake.module)("build.example.com", 22);

    fake.emit("closed", { id: "socket-1" });
    expect(await socket.readable.getReader().read()).toEqual({ done: true, value: undefined });
  });

  it("reports a connection that fails as a TcpSocketError naming the host", async () => {
    const fake = createFakeTcpSocketModule();

    const failure = createTcpConnector(fake.module)("unreachable.example.com", 2222);
    await expect(failure).rejects.toBeInstanceOf(TcpSocketError);
    await expect(failure).rejects.toThrow(
      "Cannot connect to unreachable.example.com port 2222: Connection refused",
    );
  });
});
