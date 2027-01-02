// Run with node --import tsx scripts/android-network-lab.mts from a built checkout.
// Loopback only. Fake providers count deliveries without logging the message body.
import { mkdir } from "node:fs/promises";
import { createServer, connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { DaemonClient } from "../packages/server/src/server/test-utils/daemon-client.js";
import { createTestAgentClients } from "../packages/server/src/server/test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../packages/server/src/server/test-utils/paseo-daemon.js";
import pkg from "../package.json" with { type: "json" };

const { version } = pkg;
let turns = 0;
function event(name: string) {
  console.log(Math.round(performance.now()), name);
}
const daemon = await createTestPaseoDaemon({
  daemonVersion: version,
  mcpEnabled: false,
  agentClients: createTestAgentClients({ onStartTurn: () => event(`turn ${++turns}`) }),
});
const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: version });
const links = new Set<() => void>();
let fault = "normal";
let latency = 0;
let sequence = 0;

function forward(from: Socket, to: Socket, direction: string) {
  let deadline = 0;
  from.on("data", (chunk) => {
    if (fault === "blackhole" || fault === "stale" || fault === direction) return;
    // Keep stream ordering even as latency decreases.
    deadline = Math.max(deadline, Date.now() + latency);
    setTimeout(() => {
      if (!to.destroyed && !to.write(chunk)) {
        from.pause();
        to.once("drain", () => from.resume());
      }
    }, deadline - Date.now());
  });
}

const proxy = createServer((phone) => {
  const id = ++sequence;
  if (fault === "stale") fault = "normal";
  event(`open ${id}`);
  const host = connect(daemon.port, "127.0.0.1");
  const cut = () => {
    if (!links.delete(cut)) return;
    event(`close ${id}`);
    phone.destroy();
    host.destroy();
  };
  links.add(cut);
  phone.on("close", cut).on("error", cut);
  host.on("close", cut).on("error", cut);
  forward(phone, host, "up");
  forward(host, phone, "down");
});

try {
  await client.connect();
  await client.fetchAgents();
  const cwd = `${daemon.workDir}/Network lab`;
  await mkdir(cwd);
  const { workspace } = await client.createWorkspace({ source: { kind: "directory", path: cwd } });
  if (!workspace) throw new Error("Missing test workspace");
  const agent = await client.createAgent({
    provider: "codex",
    cwd,
    workspaceId: workspace.id,
    title: "Mobile reliability",
  });
  await client.sendMessage(agent.id, "Ready");
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("Missing proxy port");
  console.log(`adb reverse tcp:${address.port} tcp:${address.port}`);
  console.log(
    `Pair with 127.0.0.1:${address.port}, then open paseo://h/${client.getLastServerInfoMessage()?.serverId}/agent/${agent.id}`,
  );
  console.log(
    "Commands: normal, up, down, stale, blackhole, cut, delay <one-way ms>, message, quit",
  );
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const command = line.trim();
    if (command === "quit") break;
    if (command === "message") {
      await client.sendMessage(agent.id, "Background message");
      continue;
    }
    if (!/^(normal|up|down|stale|blackhole|cut|delay [0-9]{1,4})$/.test(command)) continue;
    event(command);
    latency = Number(command.split(" ")[1] ?? 0);
    fault = command;
    if (command === "cut") {
      fault = "normal";
      for (const cut of links) cut();
    }
  }
} finally {
  proxy.close();
  for (const cut of links) cut();
  await client.close();
  await daemon.close();
}
