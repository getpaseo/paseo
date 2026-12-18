import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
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
async function fakeSshEnv(): Promise<{
  env: NodeJS.ProcessEnv;
  pidFile: string;
  muteFile: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-fake-ssh-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "ssh");
  const pidFile = join(dir, "pid");
  const muteFile = join(dir, "mute");
  await writeFile(
    script,
    `#!/usr/bin/env node
const net = require("net");
const fs = require("fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("-W") + 1].split(":")[1]);
const socket = net.connect(port, "127.0.0.1");
process.stdin.on("data", (chunk) => setTimeout(() => socket.write(chunk), 50));
const muted = () => fs.existsSync(${JSON.stringify(muteFile)});
process.stdin.on("end", () => { if (!muted()) setTimeout(() => socket.end(), 50); });
socket.on("data", (chunk) => { if (!muted()) process.stdout.write(chunk); });
socket.on("close", () => { if (!muted()) process.exit(0); });
socket.on("error", () => process.exit(1));
`,
  );
  await chmod(script, 0o755);
  return {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    pidFile,
    muteFile,
  };
}

async function openSshTransport() {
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

  const ssh = await fakeSshEnv();
  const transport = createHostTransportFactory(
    `ssh://fake-host?daemonPort=${address.port}`,
    undefined,
    { sshEnv: ssh.env },
  )({ url: "ws://host-connector/ws" });
  transport.onError(() => undefined);
  await new Promise<void>((resolve) => transport.onOpen(resolve));
  const sshPid = Number(await readFile(ssh.pidFile, "utf8"));
  const sshIsRunning = () => {
    try {
      process.kill(sshPid, 0);
      return true;
    } catch {
      return false;
    }
  };
  return { transport, received, sshIsRunning, muteFile: ssh.muteFile };
}

describe.skipIf(process.platform === "win32")("closing an ssh:// host", () => {
  test("a message sent just before close reaches the daemon", async () => {
    const { transport, received } = await openSshTransport();

    transport.send("terminal input");
    transport.close(1000, "Client closed");

    await expect.poll(() => received, { timeout: 3000 }).toEqual(["terminal input"]);
  });

  test("releases the tunnel once the daemon answers the close", async () => {
    const { transport, sshIsRunning } = await openSshTransport();

    transport.close(1000, "Client closed");

    await expect.poll(sshIsRunning, { timeout: 1500 }).toBe(false);
  });

  test("releases the tunnel after the grace period when the daemon never answers", async () => {
    const { transport, sshIsRunning, muteFile } = await openSshTransport();
    await writeFile(muteFile, "");

    transport.close(1000, "Client closed");

    expect(sshIsRunning()).toBe(true);
    await expect.poll(sshIsRunning, { timeout: 4000 }).toBe(false);
  });
});
