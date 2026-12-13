import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { createHostTransportFactory } from "./transport.js";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close();
});

/**
 * Stand-in for `ssh -W 127.0.0.1:<port> <host>`: relays stdio to the daemon port after a short
 * delay, the way a real SSH hop takes time to carry bytes to the other side.
 */
async function fakeSshEnv(): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-fake-ssh-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "ssh");
  await writeFile(
    script,
    `#!/usr/bin/env node
const net = require("net");
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("-W") + 1].split(":")[1]);
const socket = net.connect(port, "127.0.0.1");
process.stdin.on("data", (chunk) => setTimeout(() => socket.write(chunk), 50));
process.stdin.on("end", () => setTimeout(() => socket.end(), 50));
socket.on("data", (chunk) => process.stdout.write(chunk));
socket.on("close", () => process.exit(0));
socket.on("error", () => process.exit(1));
`,
  );
  await chmod(script, 0o755);
  return { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` };
}

test.skipIf(process.platform === "win32")(
  "a message sent just before close reaches the daemon over an ssh:// host",
  async () => {
    const server = createServer();
    const wss = new WebSocketServer({ server });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(async () => {
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const received: string[] = [];
    wss.on("connection", (socket) => {
      socket.on("message", (data) => received.push(data.toString()));
    });

    const transport = createHostTransportFactory(
      `ssh://fake-host?daemonPort=${address.port}`,
      undefined,
      { sshEnv: await fakeSshEnv() },
    )({ url: "ws://host-connector/ws" });
    transport.onError(() => undefined);
    await new Promise<void>((resolve) => transport.onOpen(resolve));

    transport.send("terminal input");
    transport.close(1000, "Client closed");

    await expect.poll(() => received, { timeout: 3000 }).toEqual(["terminal input"]);
  },
);
