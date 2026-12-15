import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createPaseoClient } from "@getpaseo/client";
import { WebSocket, WebSocketServer } from "ws";
import { createE2ETestContext } from "./helpers/test-daemon.ts";
import { waitForTerminalOutput } from "./helpers/terminal.ts";

const password = "workspace-forward-fixture";
const forwardEnv = { PASEO_PASSWORD: password };
const ctx = await createE2ETestContext({ env: forwardEnv });
const sdk = createPaseoClient({ url: `${ctx.wsUrl}/ws`, password, reconnect: { enabled: false } });
const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));

async function verifyPendingHandshakeCancellation(args: string[]): Promise<void> {
  const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const hello = Promise.withResolvers<void>();
  proxy.on("connection", (socket) => {
    const upstream = new WebSocket(`${ctx.wsUrl}/ws`);
    upstream.on("error", () => socket.terminate());
    socket.on("error", () => upstream.terminate());
    socket.once("close", () => upstream.terminate());
    upstream.once("close", () => socket.terminate());
    upstream.on("message", (data, binary) => socket.send(data, { binary }));
    socket.on("message", (data, binary) => {
      if (!binary && JSON.parse(data.toString()).type === "tunnel_hello") {
        hello.resolve();
        return;
      }
      const send = () => upstream.send(data, { binary });
      if (upstream.readyState === WebSocket.CONNECTING) upstream.once("open", send);
      else send();
    });
  });
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  const child = spawn(
    process.execPath,
    ["--import", "tsx", cli, ...args, "--host", `127.0.0.1:${address.port}`],
    {
      env: { ...process.env, ...forwardEnv, PASEO_HOME: ctx.paseoHome },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const exited = once(child, "close");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  try {
    await Promise.race([
      hello.promise,
      exited.then(([code]) => {
        throw new Error(`Forward exited before tunnel_hello (${code}): ${stderr}`);
      }),
      once(AbortSignal.timeout(15_000), "abort").then(() => {
        throw new Error("Timed out waiting for tunnel_hello");
      }),
    ]);
    assert.equal(proxy.clients.size, 2);
    const deadline = AbortSignal.timeout(5_000);
    const closed = [...proxy.clients].map((socket) => once(socket, "close", { signal: deadline }));
    assert.ok(child.kill("SIGTERM"));
    await Promise.all(closed);
    const [code, signal] = await Promise.race([
      exited,
      once(deadline, "abort").then(() => {
        throw new Error("Forward did not exit after SIGTERM");
      }),
    ]);
    assert.equal(code, 0, stderr);
    assert.equal(signal, null);
    assert.equal(stdout, "");
    assert.equal(stderr, "");
    console.log("SIGTERM canceled the pending tunnel handshake and closed both CLI connections.");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    for (const socket of proxy.clients) socket.terminate();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
}

try {
  await writeFile(
    join(ctx.workDir, "echo.cjs"),
    `
    require("node:net").createServer({ allowHalfOpen: true }, (socket) => {
      const chunks = [];
      socket.write("!");
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => socket.end("ACK:" + Buffer.concat(chunks).toString()));
    }).listen(Number(process.env.PASEO_PORT), "127.0.0.1", () => console.log("LISTENING"));
  `,
  );
  await writeFile(
    join(ctx.workDir, "paseo.json"),
    JSON.stringify({
      scripts: { echo: { type: "service", command: "node echo.cjs" } },
    }),
  );
  await sdk.connect();
  const workspace = await sdk.workspaces.create({
    source: { kind: "directory", path: ctx.workDir },
    title: "Forward smoke",
  });
  const selection = ["--workspace", workspace.id];
  const started = await ctx.paseo(["script", "start", "echo", ...selection, "--json"]);
  assert.equal(started.exitCode, 0, started.stderr);
  const { port: servicePort, terminalId } = JSON.parse(started.stdout);
  await waitForTerminalOutput(ctx.paseo, terminalId, "LISTENING");

  const command = ["script", "forward", "echo", ...selection];
  if (process.platform !== "win32") await verifyPendingHandshakeCancellation(command);
  const args = [...command, "--host", `127.0.0.1:${ctx.port}`];
  const collision = await ctx.paseo([...args, "--local-port", String(servicePort)], {
    env: forwardEnv,
  });
  assert.notEqual(collision.exitCode, 0);
  assert.match(collision.stderr, /EADDRINUSE/);

  const child = spawn(process.execPath, [tsx, cli, ...args], {
    env: { ...process.env, ...forwardEnv, PASEO_HOME: ctx.paseoHome },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "close");
  const output = createInterface({ input: child.stdout });
  try {
    const [address] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(15_000) }),
      exited.then(([code]) => {
        throw new Error(`Forward exited before listening with code ${code}`);
      }),
    ]);
    const forwardedPort = Number(/\(127\.0\.0\.1:(\d+)\)/.exec(address)?.[1]);
    assert.ok(forwardedPort > 0, address);
    assert.notEqual(forwardedPort, servicePort);

    const socket = net.connect({ port: forwardedPort, host: "127.0.0.1" });
    socket.setTimeout(5_000, () =>
      socket.destroy(new Error("Timed out receiving the service response")),
    );
    socket.end("after EOF");
    const received: Buffer[] = [];
    for await (const chunk of socket) received.push(chunk);
    assert.equal(Buffer.concat(received).toString(), "!ACK:after EOF");

    const activeSocket = net.connect(forwardedPort, "127.0.0.1");
    try {
      const [greeting] = await once(activeSocket, "data", { signal: AbortSignal.timeout(5_000) });
      assert.equal(greeting.toString(), "!");
      const streamClosed = once(activeSocket, "close", { signal: AbortSignal.timeout(10_000) });
      const [stopped] = await Promise.all([
        ctx.paseo(["script", "stop", "echo", ...selection]),
        streamClosed,
      ]);
      assert.equal(stopped.exitCode, 0, stopped.stderr);
    } finally {
      activeSocket.destroy();
    }
    const [code] = await Promise.race([
      exited,
      once(AbortSignal.timeout(10_000), "abort").then(() => {
        throw new Error("Forward did not exit after the service stopped");
      }),
    ]);
    assert.equal(code, 0);
    const closedSocket = net.connect(forwardedPort, "127.0.0.1");
    try {
      const [error] = await once(closedSocket, "error", { signal: AbortSignal.timeout(5000) });
      assert.equal(error.code, "ECONNREFUSED");
    } finally {
      closedSocket.destroy();
    }
  } finally {
    output.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
  console.log(
    "Workspace forwarding CLI: explicit collision, default fallback, response after EOF, and stream and listener cleanup passed.",
  );
} finally {
  await sdk.close();
  await ctx.stop();
}
