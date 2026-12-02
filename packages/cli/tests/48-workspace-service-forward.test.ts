import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createPaseoClient } from "@getpaseo/client";
import { createE2ETestContext } from "./helpers/test-daemon.ts";
import { waitForTerminalOutput } from "./helpers/terminal.ts";

const ctx = await createE2ETestContext();
const sdk = createPaseoClient({ url: `${ctx.wsUrl}/ws`, reconnect: { enabled: false } });
const cli = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsx = fileURLToPath(import.meta.resolve("tsx/cli"));

try {
  await writeFile(
    join(ctx.workDir, "echo.cjs"),
    `
    require("node:net").createServer({ allowHalfOpen: true }, (socket) => {
      const chunks = [];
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

  const args = ["script", "forward", "echo", ...selection, "--host", `127.0.0.1:${ctx.port}`];
  const collision = await ctx.paseo([...args, "--local-port", String(servicePort)]);
  assert.notEqual(collision.exitCode, 0);
  assert.match(collision.stderr, /EADDRINUSE/);

  const child = spawn(process.execPath, [tsx, cli, ...args], {
    env: { ...process.env, PASEO_HOME: ctx.paseoHome },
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
    assert.equal(Buffer.concat(received).toString(), "ACK:after EOF");

    const stopped = await ctx.paseo(["script", "stop", "echo", ...selection]);
    assert.equal(stopped.exitCode, 0, stopped.stderr);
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
    "Workspace forwarding CLI: explicit collision, default fallback, response after EOF, and listener cleanup passed.",
  );
} finally {
  await sdk.close();
  await ctx.stop();
}
