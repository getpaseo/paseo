import { once } from "node:events";
import { createServer } from "node:http";
import path from "node:path";

import { expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import { AppServerSocket, localEndpoint } from "./app-server-socket.js";

it("connects to a Unix socket path verbatim", () => {
  expect(localEndpoint("unix:///tmp/with space/中文.sock")).toEqual({
    url: "ws://localhost/",
    socketPath: "/tmp/with space/中文.sock",
  });
});

it.each(["ws://example.com:80", "ws://127.0.0.1:80@remote", "unix://relative", "unix:///", ""])(
  "rejects invalid or non-local endpoint %s",
  (url) => {
    expect(() => localEndpoint(url)).toThrow();
  },
);

it.skipIf(process.platform === "win32").each(["plain.sock", "with space.sock", "中文.sock"])(
  "exchanges messages over a Unix socket named %s",
  async (name) => {
    const dir = await createTempDir("app-server-socket-");
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => ws.on("message", (data) => ws.send(data.toString())));
    server.listen(path.join(dir, name));
    await once(server, "listening");
    const socket = new AppServerSocket(`unix://${path.join(dir, name)}`);
    try {
      const reply = once(socket.stdout, "data");
      socket.stdin.write('{"id":1}\n');
      expect(String((await reply)[0])).toBe('{"id":1}\n');
    } finally {
      socket.disconnect();
      for (const client of wss.clients) client.terminate();
      server.close();
      await removeTempDir(dir);
    }
  },
);
