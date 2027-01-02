import { resolveDaemonVersion } from "../daemon-version.js";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, expect, onTestFinished, test } from "vitest";
import { createPaseoClient, type PaseoClient, type PaseoTerminal } from "@getpaseo/client";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { runPaseoCli } from "../test-utils/cli.js";
import { readStoredWorkspaces } from "../test-utils/workspace-registry.js";

let daemon: TestPaseoDaemon;
let client: DaemonClient;
let cwd: string;
let sdk: PaseoClient;

beforeEach(async () => {
  cwd = await createTempDir("terminal-workspace-sdk-");
  const nextDaemon = await createTestPaseoDaemon();
  onTestFinished(() => nextDaemon.close());
  daemon = nextDaemon;

  const nextClient = new DaemonClient({ url: `ws://127.0.0.1:${nextDaemon.port}/ws` });
  onTestFinished(() => nextClient.close());
  await nextClient.connect();
  client = nextClient;

  const nextSdk = createPaseoClient({ url: `ws://127.0.0.1:${nextDaemon.port}/ws` });
  onTestFinished(() => nextSdk.close());
  await nextSdk.connect();
  sdk = nextSdk;
});

async function createQuietTerminal() {
  const workspaceId = await createWorkspace("CLI capture");
  return sdk.terminals.create({
    workspaceId,
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
    size: { rows: 10, cols: 40 },
  });
}

test.each([
  ["--end", "4503599627370496.5"],
  ["--start", "1.0000000000000001"],
  ["--end", "4.5035996273704965e15"],
  ["--end", "1e-324"],
  ["--end", "10e-1"],
  ["--start", "1.5"],
  ["--end", "1.5"],
  ["--start", "1abc"],
  ["--end", "1abc"],
  ["--start", ""],
  ["--end", ""],
  ["--start", "9007199254740993"],
  ["--end", "9007199254740993"],
])("CLI terminal capture rejects %s %j", async (flag, value) => {
  const terminal = await createQuietTerminal();
  try {
    const result = await runPaseoCli({
      daemon,
      args: ["terminal", "capture", terminal.id, flag, value, "--json"],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: {
        code: "INVALID_LINE_NUMBER",
        message: `Invalid ${flag} value: ${value}`,
        details: "Use an integer line number.",
      },
    });
  } finally {
    await terminal.kill();
  }
});

test.each([
  { args: [], lineCount: 10 },
  { args: ["--start", "0", "--end", "1"], lineCount: 2 },
  { args: ["--start", "-2", "--end", "-1"], lineCount: 2 },
  { args: ["--scrollback", "--start", "7", "--end", "1"], lineCount: 2 },
])("CLI terminal capture preserves valid ranges $args", async ({ args, lineCount }) => {
  const terminal = await createQuietTerminal();
  try {
    const result = await runPaseoCli({
      daemon,
      args: ["terminal", "capture", terminal.id, ...args, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      terminalId: terminal.id,
      lines: Array.from({ length: lineCount }, () => ""),
      totalLines: 10,
    });
  } finally {
    await terminal.kill();
  }
});

// A running process retitles its terminal whenever it likes, so ownership is compared without it.
function identity(terminal: PaseoTerminal | null) {
  if (!terminal) return terminal;
  const { title: _title, ...rest } = terminal;
  return rest;
}

test("SDK and workspace handles preserve ownership and actual process directories", async () => {
  const first = await createWorkspace("main");
  const second = await createWorkspace("feature-work");
  const nested = path.join(cwd, "nested");
  await mkdir(nested);
  const a = await sdk.terminals.create({ workspaceId: first, name: "Main" });
  const b = await sdk.workspaces.ref(second).terminals.create({ name: "Feature", cwd: nested });
  const c = await sdk.terminals.create({
    workspaceId: second,
    cwd: daemon.workDir,
    name: "Outside",
  });
  expect(identity(a.current())).toEqual({ id: a.id, workspaceId: first, cwd, name: "Main" });
  expect(identity(b.current())).toEqual({
    id: b.id,
    workspaceId: second,
    cwd: nested,
    name: "Feature",
  });
  expect(identity(c.current())).toEqual({
    id: c.id,
    workspaceId: second,
    cwd: daemon.workDir,
    name: "Outside",
  });
  const result = await sdk.workspaces.ref(second).terminals.list({ requestId: "feature-list" });
  expect(result.requestId).toBe("feature-list");
  expect(result.entries.map(identity)).toEqual(
    expect.arrayContaining([identity(b.current()), identity(c.current())]),
  );
  expect(result.entries).toHaveLength(2);
  expect((await sdk.terminals.list()).entries).toHaveLength(3);
  expect((await sdk.terminals.list({ cwd })).entries.map(identity)).toEqual([
    identity(a.current()),
    identity(b.current()),
  ]);
  const ref = sdk.terminals.ref(b.id);
  expect(ref.current()).toBeNull();
  expect(identity(await ref.refresh())).toEqual(identity(b.current()));
  await ref.kill();
  expect(await ref.refresh()).toBeNull();
  expect((await sdk.terminals.list({ workspaceId: second })).entries.map(identity)).toEqual([
    identity(c.current()),
  ]);
  expect((await sdk.terminals.list({ workspaceId: first })).entries.map(identity)).toEqual([
    identity(a.current()),
  ]);
});

test("SDK creates a command terminal and sends literal input and key tokens", async () => {
  const workspaceId = await createWorkspace("Input");
  const terminal = await sdk.terminals.create({
    workspaceId,
    command: process.execPath,
    args: [
      "-e",
      "process.stdin.setRawMode(true); process.stdin.resume(); console.log('READY'); let hex = ''; process.stdin.on('data', data => { hex += data.toString('hex'); console.log('HEX:' + hex); });",
    ],
    size: { rows: 35, cols: 120 },
  });
  const screen = async () => (await terminal.capture({ stripAnsi: true })).lines.join("\n");
  await expect.poll(screen).toContain("READY");
  expect(terminal.write("Enter")).toBe(5);
  await expect.poll(screen).toContain("HEX:456e746572");
  expect(terminal.sendKeys(["Enter", "Tab", "Escape", "C-c"])).toBe(4);
  await expect.poll(screen).toContain("HEX:456e7465720d091b03");
  const capture = await terminal.capture({
    start: 0,
    end: 0,
    stripAnsi: true,
    requestId: "capture-first",
  });
  expect(capture).toMatchObject({ terminalId: terminal.id, requestId: "capture-first" });
  expect(capture.lines).toHaveLength(1);
  await terminal.kill();
  expect(terminal.current()).toBeNull();
  expect((await sdk.terminals.list({ workspaceId })).entries).toEqual([]);
});

test("terminal creation rejects unknown and archived owners, including explicit cwd overrides", async () => {
  const workspaceId = await createWorkspace("Archived");
  await sdk.workspaces.ref(workspaceId).archive();
  for (const id of [workspaceId, "wks_missing"]) {
    await expect(sdk.terminals.create({ workspaceId: id })).rejects.toThrow(/not active/);
    await expect(sdk.terminals.create({ workspaceId: id, cwd })).rejects.toThrow(/not active/);
    const raw = await client.createTerminal(cwd, undefined, undefined, { workspaceId: id });
    expect(raw).toMatchObject({
      terminal: null,
      error: `Workspace ${id} is not active or does not exist`,
    });
  }
  expect((await sdk.terminals.list()).entries).toEqual([]);
  expect((await client.fetchWorkspaces()).entries).toEqual([]);
});

test("plugin handlers operate terminals through their host-owned Paseo API", async () => {
  const workspaceId = await createWorkspace("Plugin workspace");
  const pluginDirectory = path.join(cwd, "plugin");
  await mkdir(pluginDirectory);
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: "terminal-sdk",
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
const operate = defineRpc({ name: "operate", input: z.object({ workspaceId: z.string(), command: z.string() }), output: z.object({ workspaceIds: z.array(z.string()), lines: z.array(z.string()), remaining: z.number() }) });
async function waitForTerminalOutput(terminal, text) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const capture = await terminal.capture({ stripAnsi: true });
    if (capture.lines.some(line => line.includes(text))) return capture.lines;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for plugin terminal output: " + text);
}
export default function contribute(server) {
  server.handle(operate, async ({ workspaceId, command }, { paseo }) => {
    const workspace = paseo.workspaces.ref(workspaceId);
    const terminal = await workspace.terminals.create({ command, args: ["-e", "process.stdin.setRawMode(true); process.stdin.resume(); console.log('PLUGIN READY'); let hex = ''; process.stdin.on('data', data => { hex += data.toString('hex'); console.log('PLUGIN:' + hex); });"] });
    try {
      await waitForTerminalOutput(terminal, "PLUGIN READY");
      terminal.write("Enter");
      await waitForTerminalOutput(terminal, "PLUGIN:456e746572");
      terminal.sendKeys(["Enter"]);
      const lines = await waitForTerminalOutput(terminal, "PLUGIN:456e7465720d");
      const listed = await workspace.terminals.list();
      await paseo.terminals.ref(terminal.id).kill();
      return { workspaceIds: listed.entries.map(entry => entry.workspaceId), lines, remaining: (await workspace.terminals.list()).entries.length };
    } finally {
      await terminal.kill();
    }
  });
  return () => {};
}`,
  );
  await client.patchDaemonConfig({ pluginsEnabled: true });
  await client.installDirectoryPlugin(pluginDirectory);
  try {
    const result = await client.invokePluginRpc("terminal-sdk", "operate", {
      workspaceId,
      command: process.execPath,
    });
    expect(result).toMatchObject({
      workspaceIds: [workspaceId],
      remaining: 0,
      lines: expect.arrayContaining([expect.stringContaining("PLUGIN:456e7465720d")]),
    });
  } finally {
    await client.removePlugin("terminal-sdk");
  }
}, 30_000);

async function createWorkspace(title: string): Promise<string> {
  const result = await client.createWorkspace({ source: { kind: "directory", path: cwd }, title });
  if (!result.workspace) throw new Error(result.error ?? "Workspace creation failed");
  return result.workspace.id;
}

test("listing by workspace ID keeps terminals in a shared directory separate", async () => {
  const first = await createWorkspace("main");
  const second = await createWorkspace("feature-work");
  await client.createTerminal(cwd, "main terminal", undefined, { workspaceId: first });
  const created = await client.createTerminal(cwd, "feature terminal", undefined, {
    workspaceId: second,
  });
  expect(created.error).toBeNull();

  const result = await client.listTerminals(undefined, undefined, { workspaceId: second });
  expect(result.terminals).toEqual([
    expect.objectContaining({ id: created.terminal?.id, workspaceId: second, cwd }),
  ]);
});

test("script status started and stopped by one client reaches every subscribed client", async () => {
  await writeFile(
    path.join(cwd, "paseo.json"),
    JSON.stringify({
      scripts: {
        sleeper: {
          type: "script",
          command: `node -e "require('node:fs').writeFileSync('sleeper.pid', String(process.pid)); setInterval(() => {}, 60000)"`,
        },
      },
    }),
  );
  const observer = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const bystander = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await observer.connect();
    await bystander.connect();
    const bystanderEvents: string[] = [];
    bystander.subscribeRawMessages((message) => bystanderEvents.push(message.type));
    const opened = await client.openProject(cwd);
    expect(opened.error).toBeNull();
    const workspaceId = opened.workspace!.id;
    const actorSeen = await observeScriptLifecycles(client, "sleeper");
    const observerSeen = await observeScriptLifecycles(observer, "sleeper");

    expect((await client.startWorkspaceScript(workspaceId, "sleeper")).error).toBeNull();
    await expect.poll(() => actorSeen.at(-1)).toBe("running");
    await expect.poll(() => observerSeen.at(-1)).toBe("running");
    const pidFile = path.join(cwd, "sleeper.pid");
    await expect
      .poll(async () => Number(await readFile(pidFile, "utf8").catch(() => "0")), {
        timeout: 10_000,
      })
      .toBeGreaterThan(0);
    const pid = Number(await readFile(pidFile, "utf8"));

    expect((await client.stopWorkspaceScript(workspaceId, "sleeper")).error).toBeNull();
    await expect.poll(() => actorSeen.at(-1)).toBe("stopped");
    await expect.poll(() => observerSeen.at(-1)).toBe("stopped");
    // On Windows the PTY kill ends the shell at once and the script's own process a moment
    // later, while it still holds cwd; the stop is complete once the program has exited.
    await expect.poll(() => isFixtureProcessRunning(pid), { timeout: 15_000 }).toBe(false);
    expect(bystanderEvents).not.toContain("script_status_update");
  } finally {
    await observer.close();
    await bystander.close();
  }
}, 60_000);

test("concurrent launches from two clients start one terminal and stop reaches it without orphans", async () => {
  await writeFile(
    path.join(cwd, "paseo.json"),
    JSON.stringify({
      scripts: {
        sleeper: {
          type: "script",
          command: `node -e "require('node:fs').appendFileSync('launches.log', process.pid + '\\n'); setInterval(() => {}, 60000)"`,
        },
      },
    }),
  );
  const secondClient = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await secondClient.connect();
    const opened = await client.openProject(cwd);
    expect(opened.error).toBeNull();
    const workspaceId = opened.workspace!.id;

    const [firstResult, secondResult] = await Promise.all([
      client.startWorkspaceScript(workspaceId, "sleeper"),
      secondClient.startWorkspaceScript(workspaceId, "sleeper"),
    ]);
    const succeeded = [firstResult, secondResult].filter((r) => r.error === null);
    const rejected = [firstResult, secondResult].filter((r) => r.error !== null);
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.error).toContain("Script 'sleeper' is already running");

    const terminals = await client.listTerminals(undefined, undefined, { workspaceId });
    expect(terminals.terminals).toHaveLength(1);
    expect(terminals.terminals[0]?.id).toBe(succeeded[0]?.terminalId);

    const logFile = path.join(cwd, "launches.log");
    await expect
      .poll(
        async () => {
          const lines = (await readFile(logFile, "utf8").catch(() => ""))
            .trim()
            .split("\n")
            .filter(Boolean);
          return lines.length;
        },
        { timeout: 10_000 },
      )
      .toBe(1);
    const pid = Number((await readFile(logFile, "utf8")).trim());

    expect((await secondClient.stopWorkspaceScript(workspaceId, "sleeper")).error).toBeNull();
    await expect.poll(() => isFixtureProcessRunning(pid), { timeout: 15_000 }).toBe(false);
    expect((await readFile(logFile, "utf8")).trim().split("\n").filter(Boolean)).toHaveLength(1);
  } finally {
    await secondClient.close();
  }
}, 60_000);

async function observeScriptLifecycles(
  daemonClient: DaemonClient,
  scriptName: string,
): Promise<string[]> {
  const lifecycles: string[] = [];
  const subscription = daemonClient.observeEvents(["script_status_update"]);
  subscription.subscribe({
    snapshot: () => {},
    update: (message) => {
      if (message.type !== "script_status_update") return;
      const script = message.payload.scripts.find((entry) => entry.scriptName === scriptName);
      if (script) lifecycles.push(script.lifecycle);
    },
  });
  await subscription.ready;
  return lifecycles;
}

test.runIf(process.platform !== "win32")(
  "a missing command fails creation without leaving a terminal listed",
  async () => {
    const workspaceId = await createWorkspace("Missing command");
    await expect(
      sdk.terminals.create({
        workspaceId,
        name: "Missing command",
        command: "paseo-test-absent-terminal-command",
      }),
    ).rejects.toThrow("paseo-test-absent-terminal-command: command not found");
    expect((await sdk.terminals.list({ workspaceId })).entries).toEqual([]);
    const control = await sdk.terminals.create({
      workspaceId,
      command: process.execPath,
      args: ["-e", "process.stdin.resume()"],
    });
    expect((await sdk.terminals.list({ workspaceId })).entries.map((entry) => entry.id)).toEqual([
      control.id,
    ]);
    await control.kill();
    expect((await sdk.terminals.list({ workspaceId })).entries).toEqual([]);
  },
);

test("host-wide terminal observation tracks every workspace, metadata and release", async () => {
  const first = await createWorkspace("Observe first");
  const second = await createWorkspace("Observe second");
  expect(client.getLastServerInfoMessage()?.features?.terminalCollection).toBe(true);
  const observation = client.observeTerminals({});
  let terminals = (await observation.ready).terminals;
  const update = observation.subscribe({
    snapshot: (value) => {
      terminals = value.terminals;
    },
    update: (message) => {
      if (message.type === "terminals_changed") terminals = message.payload.terminals;
    },
  });
  try {
    expect(terminals).toEqual([]);
    const scoped = client.observeTerminals({ workspaceId: first });
    const scopedSnapshot = await scoped.ready;
    let owned = scopedSnapshot.terminals;
    const releaseScoped = scoped.subscribe({
      snapshot: (value) => {
        owned = value.terminals;
      },
      update: (message) => {
        if (message.type === "terminals_changed") owned = message.payload.terminals;
      },
    });
    // Use a controlled process: interactive shells publish their own OSC title on startup.
    const command = {
      command: process.execPath,
      args: ["-e", "console.log('READY'); process.stdin.resume()"],
    };
    const a = await sdk.terminals.create({
      workspaceId: first,
      name: "First terminal",
      ...command,
    });
    const b = await sdk.terminals.create({
      workspaceId: second,
      name: "Second terminal",
      ...command,
    });
    await expect
      .poll(async () => (await a.capture({ stripAnsi: true })).lines.join("\n"))
      .toContain("READY");
    await expect
      .poll(async () => (await b.capture({ stripAnsi: true })).lines.join("\n"))
      .toContain("READY");
    await expect.poll(() => terminals.map((item) => item.id).sort()).toEqual([a.id, b.id].sort());
    expect(terminals.every((item) => item.cwd === cwd && item.createdAt && !item.isScript)).toBe(
      true,
    );
    expect(terminals.map((item) => item.workspaceId).sort()).toEqual([first, second].sort());
    await expect.poll(() => owned.map((item) => item.id)).toEqual([a.id]);
    releaseScoped();
    await scoped.release();
    await client.renameTerminal({ terminalId: a.id, title: "Renamed terminal" });
    await expect
      .poll(() => terminals.find((item) => item.id === a.id)?.title)
      .toBe("Renamed terminal");
    await b.kill();
    await expect.poll(() => terminals.map((item) => item.id)).toEqual([a.id]);
    await a.kill();
    await expect.poll(() => terminals).toEqual([]);
  } finally {
    update();
    await observation.release();
  }
}, 60_000);

test("terminal collection reports workspace script ownership after runtime registration", async () => {
  await writeFile(
    path.join(cwd, "paseo.json"),
    JSON.stringify({
      scripts: {
        sleeper: {
          type: "script",
          command: `node -e "const fs = require('node:fs'); fs.writeFileSync('sleeper.pid', String(process.pid)); setInterval(() => { if (fs.existsSync('finish-sleeper')) process.exit(0); }, 50)"`,
        },
      },
    }),
  );
  const workspaceId = await createWorkspace("Script observation");
  const observation = client.observeTerminals({});
  let terminals = (await observation.ready).terminals;
  const release = observation.subscribe({
    snapshot: (value) => {
      terminals = value.terminals;
    },
    update: (message) => {
      if (message.type === "terminals_changed") terminals = message.payload.terminals;
    },
  });
  try {
    const started = await client.startWorkspaceScript(workspaceId, "sleeper");
    expect(started.error).toBeNull();
    const terminalId = started.terminalId;
    await expect
      .poll(
        () =>
          terminals.map((terminal) => ({
            id: terminal.id,
            workspaceId: terminal.workspaceId,
            isScript: terminal.isScript,
          })),
        { timeout: 10_000 },
      )
      .toContainEqual({ id: terminalId, workspaceId, isScript: true });
    const pidFile = path.join(cwd, "sleeper.pid");
    await expect
      .poll(async () => Number(await readFile(pidFile, "utf8")), { timeout: 10_000 })
      .toBeGreaterThan(0);
    const pid = Number(await readFile(pidFile, "utf8"));
    await writeFile(path.join(cwd, "finish-sleeper"), "done");
    await expect.poll(() => isFixtureProcessRunning(pid), { timeout: 10_000 }).toBe(false);
    // The program has exited; now close its interactive shell as well.
    await sdk.terminals.ref(terminalId).kill();
    await expect
      .poll(() => terminals.filter((terminal) => terminal.workspaceId === workspaceId))
      .toEqual([]);
  } finally {
    release();
    await observation.release();
  }
}, 60_000);

function isFixtureProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function observeWorkspaceScriptNames(
  daemonClient: DaemonClient,
): Promise<Map<string, string[]>> {
  const scriptNames = new Map<string, string[]>();
  daemonClient.subscribe((event) => {
    if (event.type !== "workspace_update" || event.payload.kind !== "upsert") return;
    const names = event.payload.workspace.scripts.map((script) => script.scriptName);
    scriptNames.set(event.workspaceId, names);
  });
  await daemonClient.fetchWorkspaces({ subscribe: {} });
  return scriptNames;
}

test("editing paseo.json refreshes every subscribed client for each workspace sharing a directory", async () => {
  const first = await createWorkspace("First workspace");
  const second = await createWorkspace("Second workspace");
  const originalRegistry = readStoredWorkspaces(daemon.paseoHome);
  expect(originalRegistry.map((workspace) => workspace.workspaceId)).toEqual(
    expect.arrayContaining([first, second]),
  );
  const observer = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await observer.connect();
  try {
    const seen = await Promise.all([client, observer].map(observeWorkspaceScriptNames));
    const expectScripts = (names: string[]) =>
      expect
        .poll(() => seen.map((scriptNames) => [scriptNames.get(first), scriptNames.get(second)]), {
          timeout: 10_000,
        })
        .toEqual([
          [names, names],
          [names, names],
        ]);

    await writeFile(
      path.join(cwd, "paseo.json"),
      JSON.stringify({ scripts: { build: { command: "npm run build" } } }),
    );
    await expectScripts(["build"]);
    await rm(path.join(cwd, "paseo.json"));
    await expectScripts([]);
    expect(readStoredWorkspaces(daemon.paseoHome)).toEqual(originalRegistry);
    expect((await client.listTerminals()).terminals).toEqual([]);
  } finally {
    await observer.close();
  }
});

// A terminal under an id the client chose. Creates without one are what the rest of this file does.
const echoProgram = {
  command: process.execPath,
  args: ["-e", "process.stdin.on('data', (chunk) => process.stdout.write('echo:' + chunk))"],
};

function createEchoTerminal(input: { workspaceId: string; terminalId: string; name?: string }) {
  const { workspaceId, terminalId, name } = input;
  return client.createTerminal(cwd, name, undefined, { ...echoProgram, workspaceId, terminalId });
}

/** Subscribes, types `input` and waits for the program to answer it. */
async function expectEcho(terminalId: string, input: string): Promise<void> {
  let output = "";
  const unsubscribe = client.onTerminalStreamEvent((event) => {
    if (event.terminalId === terminalId && event.type === "output") {
      output += new TextDecoder().decode(event.data);
    }
  });
  try {
    await client.subscribeTerminal(terminalId);
    client.sendTerminalInput(terminalId, { type: "input", data: `${input}\r` });
    await expect.poll(() => output, { timeout: 10_000 }).toContain(`echo:${input}`);
  } finally {
    unsubscribe();
  }
}

test.each([
  ["a UUID", randomUUID()],
  ["an opaque string", "term_custom_1"],
])(
  "a terminal created with %s as its id is listed, subscribed to and killed under it",
  async (_, terminalId) => {
    expect(client.getLastServerInfoMessage()?.features?.terminalCreateWithId).toBe(true);
    const workspaceId = await createWorkspace("Client-chosen id");

    const created = await createEchoTerminal({ workspaceId, terminalId });

    expect(created.error).toBeNull();
    expect(created.terminal?.id).toBe(terminalId);
    const listed = await client.listTerminals(cwd);
    expect(listed.terminals.map((terminal) => terminal.id)).toEqual([terminalId]);
    await expectEcho(terminalId, "ping");
    expect((await client.killTerminal(terminalId)).success).toBe(true);
    await expect.poll(async () => (await client.listTerminals(cwd)).terminals).toEqual([]);
  },
);

test("a create without a terminal id is given a trm_ id", async () => {
  const workspaceId = await createWorkspace("Host-chosen id");

  const created = await client.createTerminal(cwd, undefined, undefined, {
    ...echoProgram,
    workspaceId,
  });

  expect(created.terminal?.id).toMatch(/^trm_[0-9a-f]{16}$/);
});

test("a second create with a taken terminal id is refused and leaves the first running", async () => {
  const workspaceId = await createWorkspace("Taken id");
  const terminalId = "my-opaque-id";
  await createEchoTerminal({ workspaceId, terminalId, name: "First" });

  const second = await createEchoTerminal({ workspaceId, terminalId, name: "Second" });

  expect(second).toMatchObject({ terminal: null, error: "terminal_id_in_use" });
  const listed = await client.listTerminals(cwd);
  expect(listed.terminals.map((terminal) => [terminal.id, terminal.name])).toEqual([
    [terminalId, "First"],
  ]);
  await expectEcho(terminalId, "still-here");
});

test("concurrent creates with one terminal id start exactly one terminal", async () => {
  const workspaceId = await createWorkspace("Concurrent id");
  const terminalId = "term_custom_2";

  const results = await Promise.all([
    createEchoTerminal({ workspaceId, terminalId }),
    createEchoTerminal({ workspaceId, terminalId }),
  ]);

  expect(results.map((result) => result.error).sort()).toEqual([null, "terminal_id_in_use"]);
  const listed = await client.listTerminals(cwd);
  expect(listed.terminals.map((terminal) => terminal.id)).toEqual([terminalId]);
  await expectEcho(terminalId, "one");
});

test("a blank terminal id is refused and starts nothing", async () => {
  const workspaceId = await createWorkspace("Blank id");

  await expect(createEchoTerminal({ workspaceId, terminalId: "   " })).rejects.toThrow(
    "terminalId",
  );

  expect((await client.listTerminals(cwd)).terminals).toEqual([]);
});
