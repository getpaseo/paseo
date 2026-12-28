import { TerminalInputModeTracker } from "@getpaseo/protocol/terminal-input-mode";
import { encodeTerminalKeyInput } from "@getpaseo/protocol/terminal-key-input";
import type { SubscribeTerminalRequest } from "@getpaseo/protocol/messages";
import { TerminalSessionController } from "./terminal-session-controller.js";
import { createTerminalWorkerPool } from "./terminal-worker-pool.js";
import { SessionDelivery } from "../server/session/owned-subscriptions/index.js";
import {
  decodeTerminalStreamFrame,
  TerminalStreamOpcode,
  type TerminalStreamFrame,
} from "@getpaseo/protocol/binary-frames/index";
import type { SessionOutboundMessage } from "../server/messages.js";
import { createConnection } from "node:net";
import { attachFramedSocket } from "./terminal-worker-frames.js";
import xterm from "@xterm/headless";
import { afterEach, expect, it } from "vitest";
import { isPlatform } from "../test-utils/platform.js";
import { EventEmitter } from "node:events";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { access } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import pino from "pino";
import {
  createWorkerTerminalManager,
  startWorkerTerminalManager,
  type DaemonTerminalManager,
} from "./worker-terminal-manager.js";
import type {
  TerminalActivityTransitionEvent,
  TerminalWorkspaceContributionChangedEvent,
} from "./terminal-manager.js";
import {
  resolvePaseoCliBinDir,
  resolvePaseoCliExecutablePath,
  type TerminalExitInfo,
  type TerminalSession,
} from "./terminal.js";
import type { TerminalState } from "@getpaseo/protocol/messages";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import type {
  TerminalWorkerRequest,
  WorkerListedTerminal,
  WorkerTerminalState,
  TerminalWorkerToParentMessage,
} from "./terminal-worker-protocol.js";
import { identifyTerminalWorker } from "./terminal-worker-ownership.js";
import { createTerminalWorkerProcessInspector } from "./terminal-worker-processes.js";
import { waitForProcessExit, type ProcessExitTarget } from "../test-utils/process-probe.js";
import {
  buildTcpTestProgramScript,
  probeTcpPort,
  stopTcpTestProgramByPortFile,
  waitForTcpPortFile,
} from "../test-utils/tcp-test-program.js";
import { createTempDirSync, removeTempDir } from "../test-utils/temp-dir.js";
import { recordAccessError } from "./test-utils/record-access-error.js";
import { prepareTerminalWorkerRuntime } from "./terminal-worker-runtime.js";
import { makeTerminalWorkerSources } from "./test-utils/terminal-worker-sources.js";
import { TerminalCleanupNotConfirmedError } from "./terminal-cleanup-error.js";
import { readUnconfirmedTerminalCleanup, reapTerminalWorkers } from "./terminal-worker-reaper.js";
import {
  listTerminalWorkerRecords,
  readTerminalWorkerRecord,
  terminalWorkerDirectory,
  terminalWorkerRecordPath,
  writeTerminalWorkerRecord,
  writeTerminalCleanupRecord,
  type TerminalWorkerRecord,
} from "./terminal-worker-record.js";
import {
  TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV,
  TERMINAL_WORKER_PROTOCOL_VERSION,
} from "./terminal-worker-protocol.js";
import {
  NoTerminalWorkerAvailableError,
  TerminalWorkerIncompatibleError,
} from "./terminal-worker-pool.js";
import { connectTerminalWorker } from "./terminal-worker-client.js";
import { launchTerminalWorker, TerminalWorkerLaunchError } from "./terminal-worker-launch.js";
import { currentBootId } from "../server/pid-lock.js";
import { spawn } from "node:child_process";

type TerminalRow = TerminalState["grid"][number];

function nodeTerminalCommand(script: string): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: ["-e", script],
  };
}

const terminalStopFile = ".test-terminal-stop";
const terminalStopDirectories = new Set<string>();
const terminalStopPortFiles = new Set<string>();
let terminalStopSequence = 0;

function terminalCommandWithStopFile(cwd: string, script = "") {
  terminalStopDirectories.add(cwd);
  terminalStopSequence += 1;
  const portFile = join(cwd, `.test-terminal-port-${terminalStopSequence}`);
  terminalStopPortFiles.add(portFile);
  return nodeTerminalCommand(
    buildTcpTestProgramScript(portFile, {
      body: `
        ${script}
        setInterval(() => {
          if (fs.existsSync(${JSON.stringify(terminalStopFile)})) process.exit(0);
        }, 50);
      `,
    }),
  );
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 25,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function collectUnhandledRejections(): { reasons: unknown[]; stop: () => void } {
  const reasons: unknown[] = [];
  const collect = (reason: unknown) => reasons.push(reason);
  process.on("unhandledRejection", collect);
  return { reasons, stop: () => process.off("unhandledRejection", collect) };
}

async function readReplay(manager: DaemonTerminalManager, id: string) {
  const chunks: Uint8Array[] = [];
  const metadata = await manager.replayTerminal(id, undefined, (event) => {
    if (event.type === "data") chunks.push(event.data);
  });
  if (!metadata) return null;
  const terminal = new xterm.Terminal({
    rows: metadata.rows,
    cols: metadata.cols,
    scrollback: 1000,
    allowProposedApi: true,
  });
  await new Promise<void>((resolve) => terminal.write(Buffer.concat(chunks), resolve));
  const buffer = terminal.buffer.active;
  const rows = Array.from({ length: buffer.length }, (_, i) => {
    const line = buffer.getLine(i)!;
    return Array.from({ length: metadata.cols }, (_cell, col) => ({
      char: line.getCell(col)?.getChars() || " ",
    }));
  });
  const state: TerminalState = {
    rows: metadata.rows,
    cols: metadata.cols,
    scrollback: rows.slice(0, buffer.baseY),
    grid: rows.slice(buffer.baseY),
    cursor: { row: buffer.cursorY, col: buffer.cursorX },
  };
  terminal.dispose();
  return { state, revision: metadata.revision };
}

function rowToText(row: TerminalRow): string {
  return row
    .map((cell) => cell.char)
    .join("")
    .trimEnd();
}

function getVisibleTextFromState(state: TerminalState): string {
  return state.grid.map(rowToText).join("\n");
}

function getRenderedTextFromState(state: TerminalState): string {
  return [...state.scrollback, ...state.grid].map(rowToText).join("\n");
}

function readRenderedTokenIndexesFromState(state: TerminalState): number[] {
  const indexes: number[] = [];
  for (const match of getRenderedTextFromState(state).matchAll(/\[(\d+)\]/g)) {
    const value = match[1];
    if (value !== undefined) {
      indexes.push(Number(value));
    }
  }
  return indexes;
}

function createTerminalState(): WorkerTerminalState {
  return { rows: 1, cols: 1, hasOutput: false };
}

class FakeTerminalWorker extends EventEmitter {
  connected = true;
  readonly workerPid = 1;
  readonly sentMessages: TerminalWorkerRequest[] = [];

  // Given a listing, the fake answers listTerminals on receipt, as a worker does.
  constructor(
    private readonly listing?: WorkerListedTerminal[],
    readonly protocolVersion: number = TERMINAL_WORKER_PROTOCOL_VERSION,
  ) {
    super();
  }

  send(message: TerminalWorkerRequest, callback: (error: Error | null) => void): boolean {
    this.sentMessages.push(message);
    callback(null);
    if (message.type === "listTerminals" && this.listing) {
      this.emitWorkerMessage({
        type: "response",
        requestId: message.requestId,
        ok: true,
        result: this.listing,
      });
    }
    return true;
  }

  disconnect(): void {
    this.connected = false;
    this.emit("close");
  }

  emitWorkerMessage(message: TerminalWorkerToParentMessage): void {
    this.emit("message", message);
  }

  /**
   * Answers the latest create the way a worker that started the terminal does. A reconnected
   * worker answers a create that was sent on its previous connection.
   */
  completeCreate(sentOn: FakeTerminalWorker = this) {
    const request = sentOn.sentMessages.findLast((message) => message.type === "createTerminal");
    if (!request) throw new Error("createTerminal request not sent");
    const { id, cwd, workspaceId } = request.options;
    if (!id || !workspaceId) throw new Error("createTerminal request has no id or workspace");
    const terminal = { id, name: "Shell", cwd, workspaceId, activity: null };
    const state = createTerminalState();
    this.emitWorkerMessage({ type: "terminalCreated", terminal, state });
    this.emitWorkerMessage({
      type: "response",
      requestId: request.requestId,
      ok: true,
      result: { terminal, state },
    });
    return request;
  }
}

let manager: DaemonTerminalManager | null = null;
const temporaryDirs: string[] = [];

// A real detached worker in a throwaway home; afterEach closes its terminals and the worker.
async function startRealWorkerManager(
  options: {
    requestTimeoutMs?: number;
    paseoHome?: string;
  } = {},
): Promise<DaemonTerminalManager> {
  const { paseoHome = createTemporaryHome(), ...rest } = options;
  const started = await startWorkerTerminalManager({
    paseoHome,
    paseoVersion: "0.0.0-test",
    logger: pino({ level: "silent" }),
    ...rest,
  });
  await started.launchWorker();
  return started;
}

function createTrackedTempDir(prefix: string): string {
  const dir = createTempDirSync(prefix, { cleanup: "manual" });
  temporaryDirs.push(dir);
  return dir;
}

function createTemporaryHome(): string {
  return createTrackedTempDir("worker-terminal-manager-home-");
}
const terminalSessions: TerminalSession[] = [];

function trackTerminal(session: TerminalSession): TerminalSession {
  terminalSessions.push(session);
  return session;
}

// A forcibly stopped worker can leave a terminal program alive with a temporary
// directory as its cwd. Remember the worker/process targets until teardown confirms they exited.
const crashedWorkerTargets: ProcessExitTarget[] = [];

function crashWorker(record: TerminalWorkerRecord): void {
  crashedWorkerTargets.push({ kind: "terminal-worker", record });
  for (const terminal of record.terminals) {
    if (terminal.startedAt) {
      crashedWorkerTargets.push({
        kind: "process-identity",
        pid: terminal.pid,
        startedAt: terminal.startedAt,
      });
    }
  }
  process.kill(record.pid, "SIGKILL");
}

afterEach(async () => {
  const sessions = terminalSessions.splice(0);
  await Promise.all(
    sessions.map((session) =>
      session
        .killAndWait({
          gracefulTimeoutMs: 1000,
          forceTimeoutMs: 500,
        })
        .catch(() => {}),
    ),
  );
  await manager?.closeTerminals();
  manager = null;
  // The stop file reaches fixtures even if the worker and its PTY connection are gone.
  for (const cwd of terminalStopDirectories) {
    writeFileSync(join(cwd, terminalStopFile), "");
  }
  terminalStopDirectories.clear();
  const stopPortFiles = [...terminalStopPortFiles];
  terminalStopPortFiles.clear();
  await Promise.all(
    stopPortFiles.map((portFile) => stopTcpTestProgramByPortFile(portFile).catch(() => {})),
  );
  const crashed = crashedWorkerTargets.splice(0);
  await Promise.all(
    crashed.map((target) => waitForProcessExit(target, { timeoutMs: 10_000 }).catch(() => {})),
  );
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) {
      await removeTempDir(dir);
    }
  }
});

it("keeps a completed retained terminal in the detached worker until it is dismissed", async () => {
  const paseoHome = createTemporaryHome();
  manager = await startRealWorkerManager({ paseoHome });
  const terminal = await manager.createTerminal({
    workspaceId: "ws-retained",
    cwd: paseoHome,
    retainOnExit: true,
    ...nodeTerminalCommand("process.stdout.write('launch failed'); process.exit(17)"),
  });
  const exitInfo = await new Promise<TerminalExitInfo>((resolve) => terminal.onExit(resolve));

  expect(exitInfo.exitCode).toBe(17);
  expect(manager.getTerminal(terminal.id)).toBe(terminal);
  const replay = await readReplay(manager, terminal.id);
  expect(replay).not.toBeNull();
  expect(getRenderedTextFromState(replay!.state)).toContain("launch failed");

  manager.killTerminal(terminal.id);
  expect(manager.getTerminal(terminal.id)).toBeUndefined();
}, 30000);

it("adopts the exit of a retained terminal that completed without a daemon controller", async () => {
  const paseoHome = createTemporaryHome();
  const exitRequestPath = join(paseoHome, "exit-requested");
  const exitObservedPath = join(paseoHome, "exit-observed");
  const first = await startRealWorkerManager({ paseoHome });
  const terminal = await first.createTerminal({
    workspaceId: "ws-retained-disconnected-exit",
    cwd: paseoHome,
    retainOnExit: true,
    ...nodeTerminalCommand(`
      const { existsSync, writeFileSync } = require("node:fs");
      const timer = setInterval(() => {
        if (!existsSync(${JSON.stringify(exitRequestPath)})) return;
        clearInterval(timer);
        writeFileSync(${JSON.stringify(exitObservedPath)}, "");
        process.exit(17);
      }, 10);
    `),
  });

  await first.detach();
  writeFileSync(exitRequestPath, "");
  await waitForCondition(() => existsSync(exitObservedPath), 10000);
  manager = await startRealWorkerManager({ paseoHome });

  const adopted = manager.getTerminal(terminal.id);
  expect(adopted).toBeDefined();
  await waitForCondition(() => adopted?.getExitInfo() !== null, 10000);
  expect(adopted?.getExitInfo()).toMatchObject({ exitCode: 17 });
}, 30000);

it("teardown stops a terminal fixture without a worker connection", async () => {
  const cwd = createTemporaryHome();
  // Bound the child lifetime if teardown fails to deliver the stop file.
  const command = terminalCommandWithStopFile(
    cwd,
    "process.send('ready'); setTimeout(() => process.exit(0), 15000);",
  );
  const child = spawn(command.command, command.args, {
    cwd,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  await new Promise<void>((resolve, reject) => {
    child.once("message", () => resolve());
    child.once("error", reject);
    child.once("exit", (code) =>
      reject(new Error(`Terminal fixture exited before ready: ${code}`)),
    );
  });
  crashedWorkerTargets.push({ kind: "child-process", child });
});

it("retires a killed worker's sessions and shares one replacement across concurrent creates", async () => {
  const paseoHome = createTemporaryHome();
  manager = await startRealWorkerManager({ paseoHome });
  manager.registerCwdEnv({ cwd: paseoHome, env: { QA_RECOVERY_ENV: "retained" } });
  const terminal = await manager.createTerminal({
    workspaceId: "ws-recovery",
    cwd: paseoHome,
    ...terminalCommandWithStopFile(
      paseoHome,
      "process.stdin.on('data', chunk => process.stdout.write('echo:' + process.env.QA_RECOVERY_ENV + ':' + chunk));",
    ),
  });
  const records = await listTerminalWorkerRecords(paseoHome);
  const file = records.find((entry) => !("error" in entry));
  if (!file || "error" in file) throw new Error("Missing worker record");
  const changes: string[][] = [];
  manager.subscribeTerminalsChanged((event) =>
    changes.push(event.terminals.map((item) => item.id)),
  );
  const exits: unknown[] = [];
  terminal.onExit((info) => exits.push(info));
  await expectEcho(terminal, "echo:retained:", "first");
  crashWorker(file.record);
  await waitForCondition(() => manager!.getTerminal(terminal.id) === undefined, 10000);
  expect(changes).toContainEqual([]);
  expect(exits).toHaveLength(1);
  const sessions = await Promise.all(
    Array.from({ length: 4 }, () =>
      manager!.createTerminal({
        workspaceId: "ws-recovery",
        cwd: paseoHome,
        ...nodeTerminalCommand(
          "process.stdin.on('data', chunk => process.stdout.write('echo:' + process.env.QA_RECOVERY_ENV + ':' + chunk)); setInterval(() => {}, 1000)",
        ),
      }),
    ),
  );
  for (const session of sessions) {
    const output: string[] = [];
    session.subscribe((message) => {
      if (message.type === "output") output.push(message.data);
    });
    session.send({ type: "input", data: "recovered\r" });
    await waitForCondition(() => output.join("").includes("echo:retained:recovered"), 10000);
  }
  expect(await manager.getTerminals(paseoHome)).toHaveLength(4);
  const remaining = (await listTerminalWorkerRecords(paseoHome)).filter(
    (entry) => !("error" in entry),
  );
  expect(remaining).toHaveLength(1);
}, 30000);

it.each(["detach", "closeTerminals"] as const)(
  "does not replace a failed worker during %s",
  async (operation) => {
    const paseoHome = createTemporaryHome();
    manager = await startRealWorkerManager({ paseoHome });
    await manager.createTerminal({
      workspaceId: "ws-stop-recovery",
      cwd: paseoHome,
      ...terminalCommandWithStopFile(paseoHome),
    });
    const [record] = await workerRecords(paseoHome);
    crashWorker(record!);
    await manager[operation]();
    await expect(
      manager.createTerminal({ workspaceId: "ws-stop-recovery", cwd: paseoHome }),
    ).rejects.toBeInstanceOf(NoTerminalWorkerAvailableError);
    await manager.closeTerminals();
    expect(await workerRecords(paseoHome)).toEqual([]);
  },
  30000,
);

it.each(["detach", "closeTerminals"] as const)(
  "does not leak a replacement stopped during launch by %s",
  async (operation) => {
    const paseoHome = createTemporaryHome();
    manager = await startRealWorkerManager({ paseoHome });
    const terminal = await manager.createTerminal({
      workspaceId: "ws-launch-race",
      cwd: paseoHome,
      ...terminalCommandWithStopFile(paseoHome),
    });
    const [record] = await workerRecords(paseoHome);
    crashWorker(record!);
    await waitForCondition(() => !manager!.getTerminal(terminal.id), 10000);
    const creating = manager.createTerminal({ workspaceId: "ws-launch-race", cwd: paseoHome });
    const rejected = expect(creating).rejects.toBeInstanceOf(NoTerminalWorkerAvailableError);
    await manager[operation]();
    await rejected;
    await waitForCondition(async () => (await workerRecords(paseoHome)).length === 0, 10000);
    expect(await manager.getTerminals(paseoHome)).toEqual([]);
  },
  30000,
);

it.each(["current", "draining"] as const)(
  "keeps the peer usable when the %s worker dies",
  async (target) => {
    const paseoHome = createTemporaryHome();
    const seeds = [
      await launchDetachedWorkerWithTerminal(paseoHome),
      await launchDetachedWorkerWithTerminal(paseoHome),
    ];
    // Exercise an existing seed adopted as current; launch age does not imply draining ownership.
    const [firstAdopted] = await workerRecords(paseoHome);
    const seed = seeds.find((candidate) => candidate.workerPid === firstAdopted!.pid)!;
    manager = await startRealWorkerManager({ paseoHome });
    const added = await manager.createTerminal({
      workspaceId: "ws-peer",
      cwd: seed.cwd,
      ...terminalCommandWithStopFile(seed.cwd),
    });
    const records = await workerRecords(paseoHome);
    const current = records.find((record) =>
      record.terminals.some((terminal) => terminal.id === added.id),
    )!;
    const draining = records.find((record) => record.pid !== current.pid)!;
    const drainingId = draining.terminals[0]!.id;
    const deadId = target === "current" ? added.id : drainingId;
    const healthyId = target === "current" ? drainingId : added.id;
    const healthy = manager.getTerminal(healthyId);
    expect(healthy).toBeDefined();
    crashWorker(target === "current" ? current : draining);
    await waitForCondition(() => !manager!.getTerminal(deadId), 10000);
    expect(manager.getTerminal(healthyId)).toBe(healthy);
    expect(await readReplay(manager, healthyId)).not.toBeNull();
    await manager.createTerminal({
      workspaceId: "ws-peer",
      cwd: seed.cwd,
      ...nodeTerminalCommand("setInterval(() => {}, 1000)"),
    });
    expect((await workerRecords(paseoHome)).length).toBeLessThanOrEqual(2);
  },
  30000,
);

it("delivers rapid small writes complete and in order through worker coalescing", async () => {
  const cwd = createTrackedTempDir("worker-terminal-manager-coalesce-");
  const burstGatePath = join(cwd, "burst-ready");
  manager = await startRealWorkerManager();
  // The file gate starts the burst after this test subscribes without depending
  // on platform-specific PTY input echo/canonical-mode behavior.
  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      env: { PASEO_TERMINAL_BURST_GATE: burstGatePath },
      ...nodeTerminalCommand(`
      const fs = require("node:fs");
      const gatePath = process.env.PASEO_TERMINAL_BURST_GATE;
      const gate = setInterval(() => {
        if (!gatePath || !fs.existsSync(gatePath)) {
          return;
        }
        clearInterval(gate);
        for (let i = 0; i < 500; i++) {
          process.stdout.write("[" + i + "]\\n");
        }
      }, 10);
      setInterval(() => {}, 1000);
    `),
    }),
  );

  const events: Array<{ type: string; data?: string }> = [];
  session.subscribe((message) => {
    if (message.type === "output") {
      events.push({ type: "output", data: message.data });
    } else if (message.type === "snapshotReady") {
      events.push({ type: message.type });
    }
  });

  // Let readiness settle, then trigger the burst.
  await new Promise((resolve) => setTimeout(resolve, 100));
  writeFileSync(burstGatePath, "go");

  const expected = Array.from({ length: 500 }, (_, index) => index);
  let received: number[] = [];
  await waitForCondition(async () => {
    const snapshot = await readReplay(manager!, session.id);
    received = snapshot ? readRenderedTokenIndexesFromState(snapshot.state) : [];
    return expected.every((value, index) => received[index] === value);
  }, 10000);

  expect(received).toEqual(expected);

  await waitForCondition(() => events.some((event) => event.type === "output"), 10000);

  // Readiness precedes the ordered live stream.
  const firstOutputIndex = events.findIndex((event) => event.type === "output");
  expect(firstOutputIndex).toBeGreaterThanOrEqual(0);
  const readinessAfterOutput = events
    .slice(firstOutputIndex + 1)
    .find((event) => event.type === "snapshotReady");
  expect(readinessAfterOutput).toBeUndefined();
});

// Windows ConPTY normalizes away the kitty keyboard escape the child writes, so it
// never reaches the worker's input-mode tracker and the preamble stays empty. The
// preamble-caching contract is verified on Linux/macOS; the daemon's input-mode
// handling runs identically on every platform once the escape is observed.
it.skipIf(isPlatform("win32"))(
  "caches input modes from worker output independently of replay capture",
  async () => {
    const cwd = createTrackedTempDir("worker-terminal-manager-preamble-");
    manager = await startRealWorkerManager();
    // \x1b[>1u pushes kitty keyboard flag 1, which the worker's input-mode
    // tracker records and reflects in its replay preamble (\x1b[=1;1u).
    const session = trackTerminal(
      await manager.createTerminal({
        workspaceId: "ws-test",
        cwd,
        ...nodeTerminalCommand(`
      process.stdout.write("\\u001b[>1u");
      setInterval(() => {}, 1000);
    `),
      }),
    );

    await waitForCondition(() => session.getReplayPreamble() === "\x1b[=1;1u", 10000);
    // Initial shared modes must be ready without a replay response repairing the cache.
    expect(session.getReplayPreamble()).toBe("\x1b[=1;1u");
    expect(await readReplay(manager!, session.id)).not.toBeNull();
    expect(session.getReplayPreamble()).toBe("\x1b[=1;1u");
  },
);

it("refreshes cached terminal title after worker title changes", async () => {
  const cwd = createTrackedTempDir("worker-terminal-manager-title-");
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      ...nodeTerminalCommand(`
      process.stdout.write("\\u001b]0;Build Output\\u0007");
      setTimeout(() => {}, 2000);
    `),
    }),
  );

  await waitForCondition(() => session.getTitle() === "Build Output", 10000);

  expect(session.getTitle()).toBe("Build Output");
});

it.skipIf(isPlatform("win32"))(
  "propagates OSC 7501 activity transitions from a real worker PTY",
  async () => {
    const cwd = createTrackedTempDir("worker-terminal-manager-osc7501-");
    const gatePath = join(cwd, "osc7501-gate");
    manager = await startRealWorkerManager();
    const session = trackTerminal(
      await manager.createTerminal({
        workspaceId: "ws-test",
        cwd,
        env: { PASEO_OSC7501_GATE: gatePath },
        ...nodeTerminalCommand(`
          const fs = require("node:fs");
          const gatePath = process.env.PASEO_OSC7501_GATE;
          const gate = setInterval(() => {
            if (!gatePath || !fs.existsSync(gatePath)) return;
            clearInterval(gate);
            process.stdout.write("\\u001b]7501;state=working:app=test\\u001b\\\\");
            process.stdout.write("\\u001b]7501;state=blocked:kind=permission:app=test\\u001b\\\\");
            process.stdout.write("\\u001b]7501;state=done:app=test\\u001b\\\\");
            process.stdout.write("\\u001b]7501;state=clear\\u001b\\\\");
          }, 10);
          setInterval(() => {}, 1000);
        `),
      }),
    );

    const transitions: Array<{ state: string | null; attentionReason: string | null }> = [];
    session.onActivityChange(({ activity }) => {
      transitions.push({
        state: activity?.state ?? null,
        attentionReason: activity?.attentionReason ?? null,
      });
    });

    writeFileSync(gatePath, "go");
    await waitForCondition(() => transitions.length >= 4, 10000);

    expect(transitions.slice(0, 4)).toEqual([
      { state: "working", attentionReason: null },
      { state: "idle", attentionReason: "needs_input" },
      { state: "idle", attentionReason: "finished" },
      { state: null, attentionReason: null },
    ]);
    expect(session.getActivity()).toBeNull();
  },
);

it("acknowledges a terminal rename only after the worker confirms it", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({ worker });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-rename",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      title: "Original",
      activity: null,
    },
    state: createTerminalState(),
  });
  const viewers = terminalViewers(manager, "terminal-rename");
  const source = {};
  viewers.delivery.attach(source, true);
  const request = {
    type: "terminal.rename.request" as const,
    requestId: "rename-title",
    terminalId: "terminal-rename",
    title: "User title",
  };
  const rename = viewers.delivery.request(source, request, async () => {
    await viewers.controller.dispatch(request, viewers.delivery);
  });
  try {
    expect(viewers.messages).toEqual([]);
    expect(manager.getTerminal(request.terminalId)?.getTitle()).toBe("Original");
    const mutation = worker.sentMessages.find((message) => message.type === "setTitle");
    if (!mutation) throw new Error("Worker title mutation was not sent");
    worker.emitWorkerMessage({
      type: "terminalTitleChange",
      terminalId: request.terminalId,
      title: request.title,
    });
    worker.emitWorkerMessage({
      type: "response",
      requestId: mutation.requestId,
      ok: true,
      result: true,
    });
    await rename;
    expect(viewers.messages).toEqual([
      {
        source,
        message: {
          type: "terminal.rename.response",
          payload: { requestId: request.requestId, success: true, error: null },
        },
      },
    ]);
    expect(manager.getTerminal(request.terminalId)?.getTitle()).toBe("User title");
  } finally {
    await manager.detach();
    await rename;
    await viewers.delivery.close();
  }
});

it.each([
  { outcome: "rejected", error: "Unable to rename terminal" },
  { outcome: "missing", error: "Terminal not found" },
  { outcome: "disconnected", error: "Unable to rename terminal" },
] as const)(
  "reports $outcome terminal renames without publishing an unconfirmed title",
  async ({ outcome, error }) => {
    const worker = new FakeTerminalWorker();
    manager = createWorkerTerminalManager({ worker });
    worker.emitWorkerMessage({
      type: "terminalCreated",
      terminal: {
        id: "terminal-rename-failure",
        name: "Shell",
        cwd: "/workspace",
        workspaceId: "ws-test",
        title: "Original",
        activity: null,
      },
      state: createTerminalState(),
    });
    const viewers = terminalViewers(manager, "terminal-rename-failure");
    const source = {};
    viewers.delivery.attach(source, true);
    const request = {
      type: "terminal.rename.request" as const,
      requestId: "failed-rename",
      terminalId: "terminal-rename-failure",
      title: "Unconfirmed title",
    };
    const rename = viewers.delivery.request(source, request, async () => {
      await viewers.controller.dispatch(request, viewers.delivery);
    });
    try {
      expect(viewers.messages).toEqual([]);
      const mutation = worker.sentMessages.find((message) => message.type === "setTitle");
      if (!mutation) throw new Error("Worker title mutation was not sent");
      if (outcome === "rejected") {
        worker.emitWorkerMessage({
          type: "response",
          requestId: mutation.requestId,
          ok: false,
          error: "Worker refused the title",
        });
      } else if (outcome === "missing") {
        worker.emitWorkerMessage({
          type: "response",
          requestId: mutation.requestId,
          ok: true,
          result: false,
        });
      } else {
        worker.disconnect();
      }
      await rename;
      expect(viewers.messages).toEqual([
        {
          source,
          message: {
            type: "terminal.rename.response",
            payload: { requestId: request.requestId, success: false, error },
          },
        },
      ]);
      expect(manager.getTerminal(request.terminalId)?.getTitle()).toBe("Original");
    } finally {
      await manager.detach();
      await rename;
      await viewers.delivery.close();
    }
  },
);

it.skipIf(isPlatform("win32"))("keeps a manual title when bash sets a title after cd", async () => {
  const cwd = createTrackedTempDir("worker-terminal-manager-manual-title-");
  // Bash reports the resolved path (e.g. /private/var on macOS) in $PWD.
  const shellCwd = realpathSync(cwd);
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      command: "bash",
      args: ["--noprofile", "--norc"],
    }),
  );

  const write = (data: string) => session.send({ type: "input", data });
  write('PROMPT_COMMAND=\'printf "\\033]0;shell:%s\\007prompt:%s\\n" "$PWD" "$PWD"\'\r');
  await waitForCondition(() => session.getTitle() === "shell:" + shellCwd, 10000);

  expect(await manager.setTerminalTitle(session.id, "ci")).toBe(true);
  expect(session.getTitle()).toBe("ci");
  write("cd /\r");
  await waitForCondition(async () => {
    const snapshot = await readReplay(manager!, session.id);
    return (
      snapshot !== null &&
      getVisibleTextFromState(snapshot.state)
        .split("\n")
        .some((line) => line.trim() === "prompt:/")
    );
  }, 10000);
  // A later automatic title on the same worker must pass through the debounce first.
  const automatic = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      command: "bash",
      args: ["--noprofile", "--norc"],
    }),
  );
  automatic.send({ type: "input", data: "printf '\\033]0;ready\\007'\r" });
  await waitForCondition(() => automatic.getTitle() === "ready", 10000);
  expect(session.getTitle()).toBe("ci");
  await manager.adoptTerminals();
  expect(session.getTitle()).toBe("ci");
});

it("does not surface fire-and-forget send timeouts as unhandled rejections", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 5,
    worker,
  });

  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-1",
      name: "Terminal",
      cwd: "/tmp",
      workspaceId: "ws-test",
      activity: { state: "idle", changedAt: 0 },
    },
    state: createTerminalState(),
  });
  const session = manager.getTerminal("terminal-1");
  expect(session).toBeDefined();

  const rejections = collectUnhandledRejections();
  try {
    session?.send({ type: "input", data: "x" });
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    rejections.stop();
  }

  expect(worker.sentMessages.some((message) => message.type === "send")).toBe(true);
  expect(rejections.reasons).toEqual([]);
});

it("injects terminal id and Paseo CLI PATH without legacy hook env vars", async () => {
  const cwd = createTrackedTempDir("worker-terminal-manager-activity-env-");
  const envPath = join(cwd, "activity-env.json");
  manager = await startRealWorkerManager();

  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      ...nodeTerminalCommand(`
        const { writeFileSync, renameSync } = require("node:fs");
        const envPath = ${JSON.stringify(envPath)};
        const pendingPath = envPath + ".tmp";
        // Publish the file only after the parent can read complete JSON.
        writeFileSync(
          pendingPath,
          JSON.stringify({
            terminalId: process.env.PASEO_TERMINAL_ID,
            token: process.env.PASEO_ACTIVITY_TOKEN,
            url: process.env.PASEO_TERMINAL_ACTIVITY_URL,
            hookCli: process.env.PASEO_HOOK_CLI,
            path: process.env.PATH ?? process.env.Path,
          }),
        );
        renameSync(pendingPath, envPath);
        setInterval(() => {}, 1000);
      `),
    }),
  );

  await waitForCondition(() => existsSync(envPath), 10000);

  const env = JSON.parse(readFileSync(envPath, "utf8")) as {
    terminalId?: string;
    token?: string;
    url?: string;
    hookCli?: string;
    path?: string;
  };
  const paseoCliBinDir = resolvePaseoCliBinDir();
  const paseoCliPath = resolvePaseoCliExecutablePath();
  expect(paseoCliBinDir).not.toBeNull();
  expect(paseoCliPath).not.toBeNull();
  expect(env.terminalId).toBe(session.id);
  expect(env.token).toBeUndefined();
  expect(env.url).toBeUndefined();
  expect(env.hookCli).toBeUndefined();
  await expect(manager.setTerminalActivity(session.id, "attention")).resolves.toBe(true);
  expect(env.path?.split(delimiter)[0]).toBe(paseoCliBinDir);
});

it("adopts a detached worker's terminals and keeps them usable", async () => {
  const paseoHome = createTemporaryHome();
  const cwd = createTrackedTempDir("worker-terminal-manager-adopt-");
  const envPath = join(cwd, "adopt-env.json");
  const workspaceLaunch = {
    launchName: "dev",
    command: "./bin/dev",
    portBase: 42000,
    portCount: 8,
  };
  const first = await startRealWorkerManager({ paseoHome });
  manager = first;
  const created = await first.createTerminal({
    workspaceId: "ws-adopt",
    workspaceLaunch,
    cwd,
    ...nodeTerminalCommand(`
      const { writeFileSync, renameSync } = require("node:fs");
      const envPath = ${JSON.stringify(envPath)};
      const pendingPath = envPath + ".tmp";
      // Publish the file only after the parent can read complete JSON.
      writeFileSync(pendingPath, JSON.stringify({ terminalId: process.env.PASEO_TERMINAL_ID }));
      renameSync(pendingPath, envPath);
      process.stdin.on("data", (chunk) => {
        process.stdout.write("adopted-output:" + chunk.toString());
      });
      setInterval(() => {}, 1000);
    `),
  });
  await waitForCondition(() => existsSync(envPath), 10000);
  const { terminalId } = JSON.parse(readFileSync(envPath, "utf8")) as { terminalId: string };
  expect(terminalId).toBe(created.id);

  await first.detach();
  manager = await startRealWorkerManager({ paseoHome });

  const adopted = manager.getTerminal(created.id);
  expect(adopted?.workspaceId).toBe("ws-adopt");
  expect(adopted?.workspaceLaunch).toEqual(workspaceLaunch);
  expect(await manager.getTerminals(cwd)).toHaveLength(1);
  const [record, ...others] = await workerRecords(paseoHome);
  expect(others).toEqual([]);
  // A connection with the wrong secret is refused and leaves the terminals alone.
  await expect(
    connectTerminalWorker({ socketPath: record!.socketPath, secret: "not-the-secret" }),
  ).rejects.toThrow();
  const messages: string[] = [];
  adopted?.subscribe((message) => {
    if (message.type === "output") messages.push(message.data);
  });
  adopted?.send({ type: "input", data: "after-adopt\r" });
  await waitForCondition(() => messages.join("").includes("adopted-output:after-adopt"), 10000);
  // The worker records its programs, and no process identity for itself.
  expect(record!.identity).toBeUndefined();
  expect(record!.terminals).toEqual([
    {
      id: created.id,
      pid: expect.any(Number),
      startedAt: process.platform === "win32" ? null : expect.any(String),
    },
  ]);
});

it("retains an ordinary script's port-block ownership when adopting its detached worker", async () => {
  const paseoHome = createTemporaryHome();
  const cwd = createTrackedTempDir("worker-script-block-adopt-");
  const first = await startRealWorkerManager({ paseoHome });
  const workspacePortBlock = { portBase: 42000, portCount: 4 };
  const created = await first.createTerminal({
    cwd,
    workspaceId: "script-block-owner",
    workspacePortBlock,
    workspaceScriptName: "dev",
    ...nodeTerminalCommand("setInterval(() => {}, 1000)"),
  });
  expect(created.workspacePortBlock).toEqual(workspacePortBlock);
  expect(created.workspaceScriptName).toBe("dev");
  await first.detach();
  manager = await startRealWorkerManager({ paseoHome });
  const adopted = manager.getTerminal(created.id);
  expect(adopted?.workspacePortBlock).toEqual(workspacePortBlock);
  expect(adopted?.workspaceScriptName).toBe("dev");
  expect(adopted?.workspaceLaunch).toBeUndefined();
  expect(adopted?.workspaceId).toBe("script-block-owner");
});

it.each([9, TERMINAL_WORKER_PROTOCOL_VERSION])(
  "retains a selected service port when adopting a protocol %s worker",
  async (protocolVersion) => {
    const paseoHome = createTemporaryHome();
    const cwd = createTrackedTempDir("worker-service-port-adopt-");
    const first = await startManagerWithWorkerProtocol(paseoHome, protocolVersion);
    const created = await first.createTerminal({
      cwd,
      workspaceId: "service-port-owner",
      workspaceScriptName: "api",
      workspaceServicePort: 43000,
      ...nodeTerminalCommand("setInterval(() => {}, 1000)"),
    });
    expect(created.workspaceServicePort).toBe(43000);
    await first.detach();
    manager = await startRealWorkerManager({ paseoHome });
    const adopted = manager.getTerminal(created.id);
    expect(adopted?.workspaceServicePort).toBe(43000);
    expect(adopted?.workspaceScriptName).toBe("api");
    expect(adopted?.workspacePortBlock).toBeUndefined();
  },
);

// The terminals the worker itself recorded, read from its own record file.
async function recordedTerminalPids(paseoHome: string): Promise<Map<string, number>> {
  const pids = new Map<string, number>();
  const directory = terminalWorkerDirectory(paseoHome);
  for (const name of readdirSync(directory).filter((entry) => /^\d+\.json$/.test(entry))) {
    for (const entry of (await readTerminalWorkerRecord(join(directory, name))).terminals) {
      pids.set(entry.id, entry.pid);
    }
  }
  return pids;
}

it("never adopts a closing worker's terminals even once it rewrites its record", async () => {
  const paseoHome = createTemporaryHome();
  const cwd = createTrackedTempDir("worker-terminal-manager-unfinished-kill-");
  const first = await startRealWorkerManager({ paseoHome });
  manager = first;
  const exitRequestPath = join(cwd, "exit-requested");
  const exitObservedPath = join(cwd, "exit-observed");
  const endingPortPath = join(cwd, "ending.port");
  const remainingPortPath = join(cwd, "remaining.port");
  const ending = await first.createTerminal({
    workspaceId: "ws-unfinished-kill",
    cwd,
    ...nodeTerminalCommand(
      buildTcpTestProgramScript(endingPortPath, {
        body: `
            setInterval(() => {
              if (fs.existsSync(${JSON.stringify(exitRequestPath)})) {
                fs.writeFileSync(${JSON.stringify(exitObservedPath)}, "");
                process.exit(0);
              }
            }, 25);
          `,
      }),
    ),
  });
  const remaining = await first.createTerminal({
    workspaceId: "ws-unfinished-kill",
    cwd,
    ...nodeTerminalCommand(buildTcpTestProgramScript(remainingPortPath)),
  });
  const endingPort = await waitForTcpPortFile(endingPortPath);
  const remainingPort = await waitForTcpPortFile(remainingPortPath);
  const [record] = await workerRecords(paseoHome);

  // Seed a retained cleanup through the same record interface the reaper writes. Windows
  // does not read program birth times, so a process-table failure cannot create this state.
  await writeTerminalCleanupRecord(paseoHome, {
    ...record!,
    closing: {
      unresolved: [
        {
          pid: record!.pid,
          role: "worker",
          reason: "still alive",
          detail: "shutdown was not confirmed",
        },
      ],
    },
  });
  expect((await readUnconfirmedTerminalCleanup(paseoHome)).length).toBeGreaterThan(0);

  // Keep an ordinary reader open until the worker delivers the terminal exit.
  // Windows cannot replace the record while this handle is open. The exit must
  // still reach the controller, and publication must recover after release.
  const recordFd = openSync(terminalWorkerRecordPath(paseoHome, record!.pid), "r");
  try {
    writeFileSync(exitRequestPath, "");
    await waitForCondition(() => first.getTerminal(ending.id) === undefined, 10000);
    expect(existsSync(exitObservedPath)).toBe(true);
    // Exit delivery does not reserve the PID. Wait for the original process's loopback
    // listener to close, allowing Windows to reuse its PID just as in the restart check below.
    await waitForProcessExit({ kind: "tcp", port: endingPort }, { timeoutMs: 10_000 });
  } finally {
    closeSync(recordFd);
  }
  await waitForCondition(
    async () => !(await recordedTerminalPids(paseoHome)).has(ending.id),
    10000,
  );
  expect((await readUnconfirmedTerminalCleanup(paseoHome)).length).toBeGreaterThan(0);

  await first.detach();
  manager = await startRealWorkerManager({ paseoHome });

  expect(manager.getTerminal(remaining.id)).toBeUndefined();
  expect(await manager.getTerminals(cwd)).toEqual([]);
  expect(await readUnconfirmedTerminalCleanup(paseoHome)).toEqual([]);
  // Startup can launch a new worker after cleanup and Windows can reuse the old PID.
  // Require the original process's loopback listener to close, not the PID to remain unused.
  await waitForProcessExit({ kind: "tcp", port: remainingPort }, { timeoutMs: 10_000 });
});

// The worker's own `ps`, delayed: a program that exits while the worker reads its birth time
// lands its exit in the middle of creation. Only the worker launched while this PATH is set sees
// the shim; the PATH is restored as soon as it is up.
async function startWorkerWithSlowProcessTable(
  delaySeconds: number,
  options: { paseoHome?: string; requestTimeoutMs?: number } = {},
): Promise<DaemonTerminalManager> {
  const realPs = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, "ps"))
    .find((candidate) => existsSync(candidate));
  if (!realPs) throw new Error("ps not found on PATH");
  const shimDir = createTemporaryHome();
  writeFileSync(join(shimDir, "ps"), `#!/bin/sh\nsleep ${delaySeconds}\nexec ${realPs} "$@"\n`, {
    mode: 0o755,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = `${shimDir}${delimiter}${originalPath ?? ""}`;
  try {
    return await startRealWorkerManager(options);
  } finally {
    process.env.PATH = originalPath;
  }
}

async function expectCompletedShortCommand(
  terminalManager: DaemonTerminalManager,
  script: string,
): Promise<void> {
  const cwd = createTrackedTempDir("worker-terminal-manager-short-");

  const session = await terminalManager.createTerminal({
    workspaceId: "ws-test",
    cwd,
    command: "/bin/sh",
    args: ["-c", script],
  });

  await waitForCondition(() => session.getExitInfo() !== null, 10000);
  expect(session.getExitInfo()?.exitCode).toBe(0);
  expect(terminalManager.getTerminal(session.id)).toBeUndefined();
  expect(await terminalManager.getTerminals(cwd)).toEqual([]);
  expect(await readReplay(terminalManager, session.id)).toBeNull();
}

it.skipIf(isPlatform("win32"))(
  "creates a short command that finishes before creation returns, with its exit",
  async () => {
    manager = await startRealWorkerManager();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expectCompletedShortCommand(manager, "echo short; exit 0");
    }
  },
);

it.skipIf(isPlatform("win32"))(
  "publishes the creation before an exit that arrives while the program is being recorded",
  async () => {
    manager = await startWorkerWithSlowProcessTable(0.3);
    await expectCompletedShortCommand(manager, "sleep 0.1; echo short; exit 0");
  },
);

it("starts the default shell through the worker and accepts quoted commands", async () => {
  manager = await startRealWorkerManager();
  const cwd = createTrackedTempDir("worker-terminal-manager-shell-");
  const markerPath = join(cwd, "shell quoted marker.txt");
  const session = trackTerminal(await manager.createTerminal({ cwd, workspaceId: "ws-test" }));
  const command = [
    "node",
    "-e",
    `"require('node:fs').writeFileSync('shell quoted marker.txt','shell-ok')"`,
  ].join(" ");

  session.send({ type: "input", data: `${command}\r` });

  await expect.poll(() => readFileSync(markerPath, "utf8"), { timeout: 10000 }).toBe("shell-ok");
});

it("lists terminals locally without waiting on the worker", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 5,
    worker,
  });

  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-root",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: { state: "idle", changedAt: 0 },
    },
    state: createTerminalState(),
  });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-subdir",
      name: "Shell",
      cwd: "/workspace/apps/mobile",
      workspaceId: "ws-test",
      activity: { state: "idle", changedAt: 0 },
    },
    state: createTerminalState(),
  });

  // The fake worker never answers requests, so a round-trip would reject at the
  // 5ms timeout. A local mirror read must resolve regardless.
  const terminals = await manager.getTerminals("/workspace");

  expect(terminals.map((terminal) => terminal.id).sort()).toEqual([
    "terminal-root",
    "terminal-subdir",
  ]);
  expect(worker.sentMessages.some((message) => message.type === "getTerminals")).toBe(false);
});

it("includes only stamped terminals in workspace-scoped local reads", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 5,
    worker,
  });

  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-legacy",
      name: "Legacy",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
    },
    state: createTerminalState(),
  });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-owned",
      name: "Owned",
      cwd: "/workspace",
      workspaceId: "ws-owned",
      activity: null,
    },
    state: createTerminalState(),
  });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-sibling",
      name: "Sibling",
      cwd: "/workspace",
      workspaceId: "ws-sibling",
      activity: null,
    },
    state: createTerminalState(),
  });

  const scoped = await manager.getTerminals("/workspace", { workspaceId: "ws-owned" });
  const unscoped = await manager.getTerminals("/workspace");

  expect(scoped.map((terminal) => terminal.id)).toEqual(["terminal-owned"]);
  expect(unscoped.map((terminal) => terminal.id)).toEqual([
    "terminal-legacy",
    "terminal-owned",
    "terminal-sibling",
  ]);
});

it("rejects non-absolute cwd in getTerminals", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 5,
    worker,
  });

  await expect(manager.getTerminals("relative/path")).rejects.toThrow("cwd must be absolute path");
});

it("surfaces worker activity changes via getActivity, onActivityChange, and terminalsChanged", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });

  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: { state: "idle", changedAt: 0 },
    },
    state: createTerminalState(),
  });

  const session = manager.getTerminal("terminal-a");
  expect(session).toBeDefined();
  expect(session!.getActivity()).toEqual({ state: "idle", changedAt: 0 });

  const activityChanges: Array<{
    activity: TerminalActivity | null;
    previous: TerminalActivity | null;
  }> = [];
  const activityTransitions: TerminalActivityTransitionEvent[] = [];
  const terminalsChangedCwds: string[] = [];
  session!.onActivityChange((transition) => {
    activityChanges.push(transition);
  });
  manager.subscribeTerminalActivity((event) => {
    activityTransitions.push(event);
  });
  manager.subscribeTerminalsChanged((event) => {
    terminalsChangedCwds.push(event.cwd);
  });

  const workingActivity = { state: "working" as const, changedAt: 1000 };
  const idleActivity = { state: "idle" as const, changedAt: 0 };
  worker.emitWorkerMessage({
    type: "terminalActivityChange",
    terminalId: "terminal-a",
    activity: workingActivity,
    previous: idleActivity,
  });

  expect(session!.getActivity()).toEqual(workingActivity);
  expect(activityChanges).toEqual([{ activity: workingActivity, previous: idleActivity }]);
  expect(activityTransitions).toEqual([
    {
      terminalId: "terminal-a",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: workingActivity,
      previous: idleActivity,
    },
  ]);
  expect(terminalsChangedCwds).toContain("/workspace");
});

it("sets terminal activity through a worker request", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
    },
    state: createTerminalState(),
  });

  const result = manager.setTerminalActivity("terminal-a", "attention");
  const request = worker.sentMessages.find((message) => message.type === "setActivity");
  expect(request).toMatchObject({
    type: "setActivity",
    terminalId: "terminal-a",
    state: "attention",
  });
  if (!request) {
    throw new Error("setActivity request not sent");
  }
  worker.emitWorkerMessage({ type: "response", requestId: request.requestId, ok: true });

  await expect(result).resolves.toBe(true);
});

it("clears terminal attention through a worker request", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: { state: "idle", attentionReason: "finished", changedAt: 1000 },
    },
    state: createTerminalState(),
  });

  const result = manager.clearTerminalAttention("terminal-a");
  const request = worker.sentMessages.find((message) => message.type === "clearAttention");
  expect(request).toMatchObject({
    type: "clearAttention",
    terminalId: "terminal-a",
  });
  if (!request) {
    throw new Error("attention clear request not sent");
  }
  worker.emitWorkerMessage({ type: "response", requestId: request.requestId, ok: true });

  await expect(result).resolves.toBe(true);
});

it("clears finished attention on a real terminal", async () => {
  const cwd = createTrackedTempDir("worker-terminal-manager-attention-");
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      ...nodeTerminalCommand("setInterval(() => {}, 1000);"),
    }),
  );

  // A working -> idle transition is how the real tracker records a "finished"
  // attention: { state: "idle", attentionReason: "finished" }. The state is
  // never literally "attention", so a clear that checks state === "attention"
  // would never fire — the bug this reproduces.
  await manager.setTerminalActivity(session.id, "working");
  await manager.setTerminalActivity(session.id, "idle");
  await waitForCondition(
    () => manager?.getTerminal(session.id)?.getActivity()?.attentionReason === "finished",
    5000,
  );

  const cleared = await manager.clearTerminalAttention(session.id);

  expect(cleared).toBe(true);
  await waitForCondition(
    () => manager?.getTerminal(session.id)?.getActivity()?.attentionReason == null,
    5000,
  );
  expect(manager.getTerminal(session.id)?.getActivity()).toEqual({
    state: "idle",
    changedAt: expect.any(Number),
  });
});

it("removes worker terminals after killAndWait", async () => {
  const cwd = createTrackedTempDir("worker-terminal-manager-kill-");
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      ...nodeTerminalCommand("setInterval(() => {}, 1000);"),
    }),
  );

  await manager.killTerminalAndWait(session.id, {
    gracefulTimeoutMs: 1000,
    forceTimeoutMs: 500,
  });
  terminalSessions.splice(terminalSessions.indexOf(session), 1);

  await waitForCondition(() => manager?.getTerminal(session.id) === undefined, 5000);

  expect(manager.getTerminal(session.id)).toBeUndefined();
  expect(manager.listDirectories()).not.toContain(cwd);
});

it("produces one terminals-changed snapshot per title change", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });

  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
    },
    state: createTerminalState(),
  });

  const snapshots: Array<{ cwd: string; terminalIds: string[] }> = [];
  manager.subscribeTerminalsChanged((event) => {
    snapshots.push({ cwd: event.cwd, terminalIds: event.terminals.map((t) => t.id) });
  });

  worker.emitWorkerMessage({
    type: "terminalTitleChange",
    terminalId: "terminal-a",
    title: "Updated",
  });

  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]).toEqual({
    cwd: "/workspace",
    terminalIds: ["terminal-a"],
  });
});

it("produces one terminals-changed snapshot and one contribution event per activity change", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });

  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
    },
    state: createTerminalState(),
  });

  const snapshots: Array<{ cwd: string; terminalIds: string[] }> = [];
  manager.subscribeTerminalsChanged((event) => {
    snapshots.push({ cwd: event.cwd, terminalIds: event.terminals.map((t) => t.id) });
  });
  const contributions: TerminalWorkspaceContributionChangedEvent[] = [];
  manager.subscribeTerminalWorkspaceContributionChanged((event) => {
    contributions.push(event);
  });

  const workingActivity = { state: "working" as const, changedAt: 1000 };
  worker.emitWorkerMessage({
    type: "terminalActivityChange",
    terminalId: "terminal-a",
    activity: workingActivity,
    previous: null,
  });

  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]).toEqual({
    cwd: "/workspace",
    terminalIds: ["terminal-a"],
  });
  expect(contributions).toEqual([
    {
      terminalId: "terminal-a",
      cwd: "/workspace",
      workspaceId: "ws-test",
    },
  ]);
});

it("removes a killed worker terminal from terminalExit without duplicate snapshots", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });
  const workingActivity = { state: "working" as const, changedAt: 1000 };

  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Shell",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: workingActivity,
    },
    state: createTerminalState(),
  });

  const snapshots: Array<{ cwd: string; terminalIds: string[] }> = [];
  manager.subscribeTerminalsChanged((event) => {
    snapshots.push({ cwd: event.cwd, terminalIds: event.terminals.map((terminal) => terminal.id) });
  });
  const contributions: TerminalWorkspaceContributionChangedEvent[] = [];
  manager.subscribeTerminalWorkspaceContributionChanged((event) => {
    contributions.push(event);
  });

  manager.killTerminal("terminal-a");
  const request = worker.sentMessages.find(
    (message) => message.type === "killTerminalAndWait" && message.terminalId === "terminal-a",
  );
  if (!request) {
    throw new Error("killTerminal request not sent");
  }
  worker.emitWorkerMessage({ type: "response", requestId: request.requestId, ok: true });

  worker.emitWorkerMessage({
    type: "terminalExit",
    terminalId: "terminal-a",
    info: {
      exitCode: null,
      signal: null,
      lastOutputLines: [],
    },
  });

  expect(manager.getTerminal("terminal-a")).toBeUndefined();
  expect(snapshots).toEqual([{ cwd: "/workspace", terminalIds: [] }]);
  expect(contributions).toEqual([
    {
      terminalId: "terminal-a",
      cwd: "/workspace",
      workspaceId: "ws-test",
    },
  ]);
});

it("retains hidden block owners after exit and failed stop until a retry confirms closure", async () => {
  const worker = new FakeTerminalWorker();
  const ownedManager = createWorkerTerminalManager({ worker, requestTimeoutMs: 1000 });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "closing-script",
      name: "Script",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
    },
    state: {
      ...createTerminalState(),
      workspacePortBlock: { portBase: 42000, portCount: 4 },
      workspaceScriptName: "dev",
    },
  });
  const drained: number[] = [];
  const pool = createTerminalWorkerPool({
    current: null,
    draining: [
      {
        manager: ownedManager,
        workerPid: 1,
        exited: new Promise<void>(() => {}),
        ready: async () => true,
        stopRecovery() {},
      },
    ],
    incompatible: null,
    closeAll: () => ownedManager.closeTerminals(),
    onDrained: (member) => drained.push(member.workerPid),
  });
  manager = pool;
  const session = ownedManager.getTerminal("closing-script");
  if (!session) throw new Error("Expected script terminal");
  const closingAtRemoval: string[][] = [];
  ownedManager.subscribeTerminalsChanged(() => {
    closingAtRemoval.push((ownedManager.getClosingTerminals?.() ?? []).map((entry) => entry.id));
  });
  pool.killTerminal(session.id);
  expect(closingAtRemoval).toEqual([[session.id]]);
  expect(ownedManager.getTerminal(session.id)).toBeUndefined();
  expect(ownedManager.listDirectories()).toEqual([]);
  expect(pool.getClosingTerminals?.()).toEqual([session]);
  expect(drained).toEqual([]);
  expect(worker.connected).toBe(true);
  const initialStop = worker.sentMessages.at(-1);
  if (!initialStop || initialStop.type !== "killTerminalAndWait")
    throw new Error("Expected confirmed stop request");
  worker.emitWorkerMessage({
    type: "terminalExit",
    terminalId: session.id,
    info: { exitCode: 0, signal: null, lastOutputLines: [] },
  });
  expect(ownedManager.getClosingTerminals?.()).toEqual([session]);
  worker.emitWorkerMessage({
    type: "response",
    requestId: initialStop.requestId,
    ok: false,
    error: "Stop unconfirmed",
  });
  const retry = pool.killTerminalAndWait(session.id);
  const retryRequest = worker.sentMessages.at(-1);
  if (!retryRequest || retryRequest.type !== "killTerminalAndWait")
    throw new Error("Expected stop retry");
  expect(ownedManager.getClosingTerminals?.()).toEqual([session]);
  worker.emitWorkerMessage({ type: "response", requestId: retryRequest.requestId, ok: true });
  await retry;
  expect(ownedManager.getClosingTerminals?.()).toEqual([]);
  expect(closingAtRemoval).toEqual([[session.id], []]);
  await ownedManager.detach({ afterPendingRequests: true });
  expect(worker.connected).toBe(false);
});

it("retries hidden terminal closes after reconnect and releases the drained worker", async () => {
  const worker = new FakeTerminalWorker();
  const recovered = new FakeTerminalWorker();
  const ownedManager = createWorkerTerminalManager({
    worker,
    reconnect: async () => recovered,
    requestTimeoutMs: 1000,
  });
  const terminal = {
    id: "pending-close",
    name: "Launch",
    cwd: "/workspace",
    workspaceId: "ws-reconnect",
    activity: null,
  };
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal,
    state: createTerminalState(),
  });
  const drained: number[] = [];
  const pool = createTerminalWorkerPool({
    current: null,
    draining: [
      {
        manager: ownedManager,
        workerPid: 1,
        exited: new Promise<void>(() => {}),
        ready: async () => true,
        stopRecovery() {},
      },
    ],
    incompatible: null,
    closeAll: () => ownedManager.closeTerminals(),
    onDrained: (member) => drained.push(member.workerPid),
  });
  manager = pool;
  pool.killTerminal(terminal.id);
  worker.disconnect();
  await waitForCondition(
    () => recovered.sentMessages.some((request) => request.type === "listTerminals"),
    1000,
  );
  const listing = recovered.sentMessages.find((request) => request.type === "listTerminals")!;
  recovered.emitWorkerMessage({
    type: "response",
    requestId: listing.requestId,
    ok: true,
    result: [],
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(pool.getClosingTerminals?.().map(({ id }) => id)).toEqual([terminal.id]);
  expect(drained).toEqual([]);
  const retry = recovered.sentMessages.find((request) => request.type === "killTerminalAndWait");
  expect(retry).toMatchObject({ terminalId: terminal.id });
  if (!retry) throw new Error("Expected a retry after reconnect");
  recovered.emitWorkerMessage({ type: "response", requestId: retry.requestId, ok: true });
  await waitForCondition(() => drained.length === 1, 1000);
  expect(pool.getClosingTerminals?.()).toEqual([]);
  expect(drained).toEqual([1]);
  expect(recovered.connected).toBe(false);
});

it("delivers missed exits for hidden closes during adoption or confirmed retry exactly once", async () => {
  const worker = new FakeTerminalWorker();
  const ownedManager = createWorkerTerminalManager({ worker, requestTimeoutMs: 1000 });
  manager = ownedManager;
  function createClosingLaunch(id: string) {
    const info = {
      id,
      name: id,
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
      retainOnExit: true,
    };
    const state = {
      ...createTerminalState(),
      workspaceLaunch: { launchName: id, command: "./bin/dev", portBase: 42000, portCount: 4 },
    };
    worker.emitWorkerMessage({ type: "terminalCreated", terminal: info, state });
    const session = ownedManager.getTerminal(id);
    if (!session) throw new Error("Expected launch terminal");
    const exits: TerminalExitInfo[] = [];
    session.onExit((exit) => exits.push(exit));
    ownedManager.killTerminal(id);
    return { info, state, exits, session };
  }
  const viaConfirmation = createClosingLaunch("via-confirmation");
  const viaAdoption = createClosingLaunch("via-adoption");
  const observed = createClosingLaunch("observed-exit");
  const observedExit = { exitCode: 17, signal: null, lastOutputLines: ["failed"] };
  worker.emitWorkerMessage({
    type: "terminalExit",
    terminalId: observed.info.id,
    info: observedExit,
  });
  const initialStops = worker.sentMessages.filter(
    (request) => request.type === "killTerminalAndWait",
  );
  expect(initialStops).toHaveLength(3);
  for (const request of initialStops) {
    worker.emitWorkerMessage({
      type: "response",
      requestId: request.requestId,
      ok: false,
      error: "IPC outage",
    });
  }
  const adoption = ownedManager.adoptTerminals();
  const listing = worker.sentMessages.at(-1);
  if (!listing || listing.type !== "listTerminals") throw new Error("Expected recovery listing");
  worker.emitWorkerMessage({
    type: "response",
    requestId: listing.requestId,
    ok: true,
    result: [
      {
        terminal: viaConfirmation.info,
        state: viaConfirmation.state,
        replayPreamble: "",
      },
    ],
  });
  await adoption;
  const unknownExit = { exitCode: null, signal: null, lastOutputLines: [] };
  expect(viaConfirmation.exits).toEqual([]);
  expect(viaAdoption.exits).toEqual([unknownExit]);
  expect(ownedManager.getClosingTerminals?.()).toHaveLength(3);
  expect(observed.session.getExitInfo()).toEqual(observedExit);

  const retries = [
    ownedManager.killTerminalAndWait(viaConfirmation.info.id),
    ownedManager.killTerminalAndWait(viaAdoption.info.id),
    ownedManager.killTerminalAndWait(observed.info.id),
  ];
  for (const request of worker.sentMessages.slice(-3)) {
    if (request.type !== "killTerminalAndWait") throw new Error("Expected close retry");
    worker.emitWorkerMessage({ type: "response", requestId: request.requestId, ok: true });
  }
  await Promise.all(retries);
  expect(viaConfirmation.exits).toEqual([unknownExit]);
  expect(viaAdoption.exits).toEqual([unknownExit]);
  expect(observed.exits).toEqual([observedExit]);
  expect(ownedManager.getClosingTerminals?.()).toEqual([]);
  expect(ownedManager.getTerminal(viaConfirmation.info.id)).toBeUndefined();
  expect(ownedManager.getTerminal(viaAdoption.info.id)).toBeUndefined();
});

it("keeps a retained worker terminal available after it exits", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Launch",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
      retainOnExit: true,
    },
    state: createTerminalState(),
  });
  const session = manager.getTerminal("terminal-a");
  if (!session) {
    throw new Error("Expected retained terminal");
  }
  const exitInfo = { exitCode: 17, signal: null, lastOutputLines: ["launch failed"] };

  worker.emitWorkerMessage({
    type: "terminalExit",
    terminalId: "terminal-a",
    info: exitInfo,
  });

  expect(manager.getTerminal("terminal-a")).toBe(session);
  expect(session.getExitInfo()).toEqual(exitInfo);
  expect(await manager.getTerminals("/workspace")).toEqual([session]);

  manager.killTerminal("terminal-a");
  expect(manager.getTerminal("terminal-a")).toBeUndefined();
});

it.each(["working", "attention"] as const)(
  "clears %s activity while keeping completed launch output available",
  async (state) => {
    const worker = new FakeTerminalWorker();
    manager = createWorkerTerminalManager({ requestTimeoutMs: 50, worker });
    const activity = { state, changedAt: 1000 };
    worker.emitWorkerMessage({
      type: "terminalCreated",
      terminal: {
        id: "retained-launch",
        name: "Launch",
        cwd: "/workspace",
        workspaceId: "ws-test",
        activity,
        retainOnExit: true,
      },
      state: createTerminalState(),
    });
    const session = manager.getTerminal("retained-launch")!;
    const contributions: TerminalWorkspaceContributionChangedEvent[] = [];
    manager.subscribeTerminalWorkspaceContributionChanged((event) => contributions.push(event));
    const transitions: unknown[] = [];
    session.onActivityChange((transition) => transitions.push(transition));

    worker.emitWorkerMessage({
      type: "terminalExit",
      terminalId: session.id,
      info: { exitCode: 17, signal: null, lastOutputLines: ["failed"] },
    });
    // Buffered activity arriving after exit must not revive workspace status.
    worker.emitWorkerMessage({
      type: "terminalActivityChange",
      terminalId: session.id,
      activity,
      previous: null,
    });

    expect(session.getActivity()).toBeNull();
    expect(transitions).toEqual([{ activity: null, previous: activity }]);
    expect(contributions).toEqual([
      { terminalId: session.id, cwd: "/workspace", workspaceId: "ws-test" },
    ]);
    expect(await manager.getTerminals("/workspace")).toEqual([session]);
    expect(session.getExitInfo()?.exitCode).toBe(17);
  },
);

it("removes a running retained worker terminal when explicitly killed", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-a",
      name: "Launch",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
      retainOnExit: true,
    },
    state: createTerminalState(),
  });
  const session = manager.getTerminal("terminal-a");
  if (!session) {
    throw new Error("Expected retained terminal");
  }
  const exits: TerminalExitInfo[] = [];
  session.onExit((info) => exits.push(info));

  manager.killTerminal("terminal-a");

  expect(manager.getTerminal("terminal-a")).toBeUndefined();
  expect(await manager.getTerminals("/workspace")).toEqual([]);
  expect(worker.sentMessages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "killTerminalAndWait", terminalId: "terminal-a" }),
    ]),
  );

  const exitInfo = { exitCode: null, signal: 15, lastOutputLines: [] };
  worker.emitWorkerMessage({
    type: "terminalExit",
    terminalId: "terminal-a",
    info: exitInfo,
  });

  expect(exits).toEqual([exitInfo]);
  expect(manager.getTerminal("terminal-a")).toBeUndefined();
});

it("keeps a terminal available to retry when kill-and-wait fails", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({ requestTimeoutMs: 50, worker });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "terminal-retry",
      name: "Launch",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
    },
    state: createTerminalState(),
  });
  const session = manager.getTerminal("terminal-retry");
  if (!session) throw new Error("Expected terminal");

  const failedStop = manager.killTerminalAndWait(session.id);
  const failedRequest = worker.sentMessages[worker.sentMessages.length - 1];
  if (!failedRequest || failedRequest.type !== "killTerminalAndWait") {
    throw new Error("Expected kill-and-wait request");
  }
  worker.emitWorkerMessage({
    type: "response",
    requestId: failedRequest.requestId,
    ok: false,
    error: "worker did not confirm process exit",
  });
  await expect(failedStop).rejects.toThrow("worker did not confirm process exit");
  expect(manager.getTerminal(session.id)).toBe(session);

  const retry = manager.killTerminalAndWait(session.id);
  const retryRequest = worker.sentMessages[worker.sentMessages.length - 1];
  if (!retryRequest || retryRequest.type !== "killTerminalAndWait") {
    throw new Error("Expected retry kill-and-wait request");
  }
  worker.emitWorkerMessage({
    type: "response",
    requestId: retryRequest.requestId,
    ok: true,
  });
  await expect(retry).resolves.toBeUndefined();
  expect(manager.getTerminal(session.id)).toBeUndefined();
});

it("preserves retained terminal output when stopping its foreground process", async () => {
  const cwd = createTrackedTempDir("worker-terminal-manager-preserve-stop-");
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-test",
      cwd,
      ...nodeTerminalCommand("console.log('launch-stop-output'); setInterval(() => {}, 1000);"),
      retainOnExit: true,
    }),
  );

  await waitForCondition(async () => {
    const replay = await readReplay(manager!, session.id);
    return replay !== null && getRenderedTextFromState(replay.state).includes("launch-stop-output");
  }, 10_000);

  await manager.killTerminalAndWait(session.id, {
    gracefulTimeoutMs: 1000,
    forceTimeoutMs: 500,
    preserveSession: true,
  });

  expect(manager.getTerminal(session.id)).toBe(session);
  expect(session.getExitInfo()).not.toBeNull();
  const replay = await readReplay(manager, session.id);
  expect(replay && getRenderedTextFromState(replay.state)).toContain("launch-stop-output");

  await manager.killTerminalAndWait(session.id);
  terminalSessions.splice(terminalSessions.indexOf(session), 1);
  expect(manager.getTerminal(session.id)).toBeUndefined();
});

it.each([undefined, true])(
  "stops a draining worker terminal according to its retainOnExit setting (%s)",
  async (retainOnExit) => {
    const worker = new FakeTerminalWorker(undefined, 9);
    manager = createWorkerTerminalManager({ requestTimeoutMs: 50, worker });
    worker.emitWorkerMessage({
      type: "terminalCreated",
      terminal: {
        id: "terminal-previous",
        name: "Launch",
        cwd: "/workspace",
        workspaceId: "ws-test",
        activity: null,
        retainOnExit,
      },
      state: createTerminalState(),
    });

    const stop = manager.killTerminalAndWait("terminal-previous", { preserveSession: true });
    const request = worker.sentMessages.at(-1);
    if (!request || request.type !== "killTerminalAndWait") {
      throw new Error("Expected kill-and-wait request");
    }
    expect(request.options?.preserveSession).toBe(retainOnExit);
    worker.emitWorkerMessage({ type: "response", requestId: request.requestId, ok: true });
    await expect(stop).resolves.toBeUndefined();
    expect(manager.getTerminal("terminal-previous") !== undefined).toBe(retainOnExit === true);
  },
);

it("does not resurrect a terminal that exited before its create response was handled", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });

  const snapshots: Array<{ cwd: string; terminalIds: string[] }> = [];
  manager.subscribeTerminalsChanged((event) => {
    snapshots.push({ cwd: event.cwd, terminalIds: event.terminals.map((terminal) => terminal.id) });
  });

  const created = manager.createTerminal({
    id: "terminal-a",
    cwd: "/workspace",
    workspaceId: "ws-test",
  });
  const exitInfo = { exitCode: 0, signal: null, lastOutputLines: [] };
  // The worker delivers all three messages in one tick, so the awaiting
  // createTerminal continuation resumes only after the exit was processed.
  worker.completeCreate();
  worker.emitWorkerMessage({ type: "terminalExit", terminalId: "terminal-a", info: exitInfo });

  const session = await created;

  expect(manager.getTerminal("terminal-a")).toBeUndefined();
  expect(await manager.getTerminals("/workspace")).toEqual([]);
  expect(session.getExitInfo()).toEqual(exitInfo);
  expect(snapshots).toEqual([
    { cwd: "/workspace", terminalIds: ["terminal-a"] },
    { cwd: "/workspace", terminalIds: [] },
  ]);
});

it("replays the exit to a listener attached after a create that lost the race", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });

  const created = manager.createTerminal({
    id: "terminal-a",
    cwd: "/workspace",
    workspaceId: "ws-test",
  });
  const exitInfo = { exitCode: 0, signal: null, lastOutputLines: [] };
  worker.completeCreate();
  worker.emitWorkerMessage({ type: "terminalExit", terminalId: "terminal-a", info: exitInfo });

  const session = await created;

  // The session controller subscribes only after createTerminal resolves; that
  // subscription is what turns into a terminal_exit for the client.
  const observedExits: Array<{ exitCode: number | null }> = [];
  session.onExit((info) => {
    observedExits.push({ exitCode: info.exitCode });
  });
  await new Promise((resolve) => setImmediate(resolve));

  expect(observedExits).toEqual([{ exitCode: 0 }]);
});

it("rejects createTerminal and registers nothing when the worker cannot start the command", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 50,
    worker,
  });

  const snapshots: Array<{ cwd: string; terminalIds: string[] }> = [];
  manager.subscribeTerminalsChanged((event) => {
    snapshots.push({ cwd: event.cwd, terminalIds: event.terminals.map((terminal) => terminal.id) });
  });

  const created = manager.createTerminal({
    id: "terminal-a",
    cwd: "/workspace",
    workspaceId: "ws-test",
    command: "paseo-qa-absent-codex",
  });
  const request = worker.sentMessages.find((message) => message.type === "createTerminal");
  if (!request) {
    throw new Error("createTerminal request not sent");
  }
  worker.emitWorkerMessage({
    type: "response",
    requestId: request.requestId,
    ok: false,
    error: "paseo-qa-absent-codex: command not found",
  });

  await expect(created).rejects.toThrow("paseo-qa-absent-codex: command not found");
  expect(manager.getTerminal("terminal-a")).toBeUndefined();
  expect(await manager.getTerminals("/workspace")).toEqual([]);
  expect(snapshots).toEqual([]);
});

// The daemon refuses the id itself: a worker started by an older Paseo would overwrite it.
it("refuses a create for an id in use without asking the worker", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({ requestTimeoutMs: 50, worker });
  const options = { id: "terminal-a", cwd: "/workspace", workspaceId: "ws-test" };

  const created = manager.createTerminal(options);
  await expect(manager.createTerminal(options)).rejects.toThrow("terminal_id_in_use");

  expect(worker.sentMessages).toHaveLength(1);
  worker.completeCreate();
  const session = await created;

  await expect(manager.createTerminal(options)).rejects.toThrow("terminal_id_in_use");

  expect(worker.sentMessages).toHaveLength(1);
  expect(manager.getTerminal("terminal-a")).toBe(session);
});

it("keeps the id of a timed-out create until the worker answers for it", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({ requestTimeoutMs: 20, worker });
  const options = { id: "terminal-a", cwd: "/workspace", workspaceId: "ws-test" };
  await expect(manager.createTerminal(options)).rejects.toThrow("request timed out");

  await expect(manager.createTerminal(options)).rejects.toThrow("terminal_id_in_use");
  expect(worker.sentMessages).toHaveLength(1);

  worker.completeCreate();

  expect(manager.getTerminal("terminal-a")).toBeDefined();
});

it("frees the id of a timed-out create once the worker reports that it failed", async () => {
  const worker = new FakeTerminalWorker();
  manager = createWorkerTerminalManager({ requestTimeoutMs: 20, worker });
  const options = { id: "terminal-a", cwd: "/workspace", workspaceId: "ws-test" };
  await expect(manager.createTerminal(options)).rejects.toThrow("request timed out");
  worker.emitWorkerMessage({
    type: "response",
    requestId: worker.sentMessages[0]!.requestId,
    ok: false,
    error: "command not found",
  });

  const retried = manager.createTerminal(options);
  worker.completeCreate();

  await expect(retried).resolves.toMatchObject({ id: "terminal-a" });
});

// The worker answers listTerminals ahead of its create queue, so adoption misses a queued create.
it("keeps the id of an unfinished create across a reconnect to the same worker", async () => {
  const worker = new FakeTerminalWorker();
  // Another terminal in the listing shows when adoption has finished.
  const reconnected = new FakeTerminalWorker([
    {
      terminal: {
        id: "terminal-b",
        name: "Shell",
        cwd: "/workspace",
        workspaceId: "ws-test",
        activity: null,
      },
      state: createTerminalState(),
      replayPreamble: "",
    },
  ]);
  manager = createWorkerTerminalManager({
    requestTimeoutMs: 20,
    worker,
    reconnect: async () => reconnected,
  });
  const options = { id: "terminal-a", cwd: "/workspace", workspaceId: "ws-test" };
  await expect(manager.createTerminal(options)).rejects.toThrow("request timed out");
  worker.disconnect();
  await expect.poll(() => manager?.getTerminal("terminal-b"), { timeout: 10_000 }).toBeDefined();

  await expect(manager.createTerminal(options)).rejects.toThrow("terminal_id_in_use");

  reconnected.completeCreate(worker);
  expect(manager.getTerminal("terminal-a")).toBeDefined();
});

it("refuses an id that a draining worker's terminal holds", async () => {
  const paseoHome = createTemporaryHome();
  const draining = await launchDetachedWorkerWithTerminal(
    paseoHome,
    TERMINAL_WORKER_PROTOCOL_VERSION - 1,
  );
  manager = await startRealWorkerManager({ paseoHome });
  const held = manager.getTerminal(draining.terminalId);

  await expect(
    manager.createTerminal({
      id: draining.terminalId,
      workspaceId: "ws-detached",
      cwd: draining.cwd,
    }),
  ).rejects.toThrow("terminal_id_in_use");

  expect(manager.getTerminal(draining.terminalId)).toBe(held);
  expect(await manager.getTerminals(draining.cwd)).toEqual([held]);
}, 30000);

// The live worker records in a home, by worker pid.
async function workerRecords(paseoHome: string): Promise<TerminalWorkerRecord[]> {
  return (await listTerminalWorkerRecords(paseoHome)).flatMap((file) =>
    "record" in file && !file.record.closing ? [file.record] : [],
  );
}

// A worker launched while the override is set reports that protocol version; the variable is
// restored as soon as it is up, so later workers report the build's own.
async function startManagerWithWorkerProtocol(
  paseoHome: string,
  protocolVersion: number,
): Promise<DaemonTerminalManager> {
  const previous = process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV];
  process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV] = String(protocolVersion);
  try {
    return await startRealWorkerManager({ paseoHome });
  } finally {
    if (previous === undefined) delete process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV];
    else process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV] = previous;
  }
}

// Whether the program still accepts connections on its socket. Unlike its pid, which Windows
// hands to another process as soon as the program ends and records without a birth time, the
// socket closes with the program and nothing else answers on it.
async function programListens(socketPath: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

// A terminal running an idle program in a worker that reports `protocolVersion`, left running
// after its daemon lets go (stop --keep-terminals). The program listens on `programSocket`.
async function leaveWorkerWithTerminal(
  paseoHome: string,
  protocolVersion: number,
): Promise<{
  terminalId: string;
  programPid: number;
  programSocket: string;
  workerPid: number;
  cwd: string;
}> {
  const cwd = createTrackedTempDir("worker-terminal-manager-protocol-");
  const programSocket =
    process.platform === "win32"
      ? `\\\\.\\pipe\\paseo-test-program-${basename(cwd)}`
      : join(cwd, "program.sock");
  const previous = await startManagerWithWorkerProtocol(paseoHome, protocolVersion);
  const session = await previous.createTerminal({
    workspaceId: "ws-protocol",
    cwd,
    ...nodeTerminalCommand(
      `require("node:net").createServer().listen(${JSON.stringify(programSocket)}); setInterval(() => {}, 1000);`,
    ),
  });
  await waitForCondition(() => programListens(programSocket), 10000);
  const [record] = await workerRecords(paseoHome);
  await previous.detach();
  return {
    terminalId: session.id,
    programPid: (await recordedTerminalPids(paseoHome)).get(session.id)!,
    programSocket,
    workerPid: record!.pid,
    cwd,
  };
}

it("sends persistent renames to an upstream protocol 9 worker", async () => {
  const worker = new FakeTerminalWorker(undefined, 9);
  manager = createWorkerTerminalManager({ requestTimeoutMs: 50, worker });
  worker.emitWorkerMessage({
    type: "terminalCreated",
    terminal: {
      id: "upstream-v9-terminal",
      name: "Terminal",
      cwd: "/workspace",
      workspaceId: "ws-test",
      activity: null,
    },
    state: createTerminalState(),
  });
  expect(manager.getTerminal("upstream-v9-terminal")?.mayBeUnstampedWorkspaceScript).toBe(true);

  const rename = manager.setTerminalTitle("upstream-v9-terminal", "User title");
  const request = worker.sentMessages.at(-1);
  if (!request || request.type !== "setTitle") throw new Error("Expected a worker title request");
  expect(request.title).toBe("User title");
  worker.emitWorkerMessage({
    type: "response",
    requestId: request.requestId,
    ok: true,
    result: true,
  });
  await expect(rename).resolves.toBe(true);
});

it("keeps protocol 9 terminals usable while draining beside a protocol 10 worker", async () => {
  const paseoHome = createTemporaryHome();
  const old = await leaveWorkerWithTerminal(paseoHome, 9);
  manager = await startRealWorkerManager({ paseoHome });
  const terminal = manager.getTerminal(old.terminalId);
  if (!terminal) throw new Error("Previous worker terminal was not adopted");
  terminal.send({ type: "resize", rows: 6, cols: 40 });
  expect(await readReplay(manager, terminal.id)).toMatchObject({ state: { rows: 6, cols: 40 } });
  expect(terminal.getSize()).toMatchObject({ rows: 6, cols: 40 });

  const current = trackTerminal(
    await manager.createTerminal({
      workspaceId: "ws-protocol",
      cwd: old.cwd,
      title: "Current",
      ...nodeTerminalCommand("process.stdin.resume();"),
    }),
  );
  expect(await manager.setTerminalTitle(current.id, "Current renamed")).toBe(true);
  expect(current.getTitle()).toBe("Current renamed");
  const workers = await workerRecords(paseoHome);
  expect(workers).toHaveLength(2);
  expect(
    workers.map((record) => ({
      protocolVersion: record.protocolVersion,
      terminalIds: record.terminals.map((entry) => entry.id),
    })),
  ).toEqual(
    expect.arrayContaining([
      { protocolVersion: 9, terminalIds: [old.terminalId] },
      { protocolVersion: TERMINAL_WORKER_PROTOCOL_VERSION, terminalIds: [current.id] },
    ]),
  );
  await manager.killTerminalAndWait(old.terminalId);
  await waitForCondition(
    async () => (await workerRecords(paseoHome)).every((record) => record.pid !== old.workerPid),
    10000,
  );
  expect(await manager.adoptTerminals()).toBe(1);
  expect(manager.getTerminal(current.id)).toBe(current);
  expect(current.getTitle()).toBe("Current renamed");
});

it("hard cuts obsolete worker protocol 8, closing its terminals", async () => {
  const paseoHome = createTemporaryHome();
  const old = await leaveWorkerWithTerminal(paseoHome, 8);
  const [record] = await workerRecords(paseoHome);

  manager = await startRealWorkerManager({ paseoHome });

  expect(await readUnconfirmedTerminalCleanup(paseoHome)).toEqual([]);
  // Startup launches a replacement worker after cleanup. The program's PID may already
  // belong to another process, so worker identity and the program's own socket prove them gone.
  await waitForProcessExit({ kind: "terminal-worker", record: record! }, { timeoutMs: 10_000 });
  await waitForProcessExit(
    { kind: "socket", socketPath: old.programSocket },
    { timeoutMs: 10_000 },
  );
  expect(manager.getTerminal(old.terminalId)).toBeUndefined();
  const workers = await workerRecords(paseoHome);
  expect(workers).toHaveLength(1);
  expect(workers[0]!.protocolVersion).toBe(TERMINAL_WORKER_PROTOCOL_VERSION);
});

it("preserves palettes on draining and current terminal workers", async () => {
  const paseoHome = createTemporaryHome();
  const draining = await leaveWorkerWithTerminal(paseoHome, TERMINAL_WORKER_PROTOCOL_VERSION - 1);
  const light = { foreground: "#1a1a1e", background: "#ffffff", cursor: "#1a1a1e" };
  const dark = { foreground: "#fafafa", background: "#181b1a", cursor: "#fafafa" };

  manager = await startRealWorkerManager({ paseoHome });

  const drainingSession = manager.getTerminal(draining.terminalId);
  expect(drainingSession).toBeDefined();
  drainingSession?.send({ type: "palette", defaultColors: light });
  expect(drainingSession?.getDefaultColors?.()).toEqual(light);
  expect(await programListens(draining.programSocket)).toBe(true);

  // New terminals land on the current worker.
  const created = await manager.createTerminal({
    workspaceId: "ws-protocol",
    cwd: draining.cwd,
    defaultColors: light,
    ...nodeTerminalCommand("setInterval(() => {}, 1000);"),
  });
  expect(created.getDefaultColors?.()).toEqual(light);

  created.send({ type: "palette", defaultColors: dark });
  expect(created.getDefaultColors?.()).toEqual(dark);

  // Detach and re-adopt to verify both workers retain their palettes.
  await manager.detach({ afterPendingRequests: true });
  manager = await startRealWorkerManager({ paseoHome });
  expect(manager.getTerminal(created.id)?.getDefaultColors?.()).toEqual(dark);
  expect(manager.getTerminal(draining.terminalId)?.getDefaultColors?.()).toEqual(light);

  const workers = await workerRecords(paseoHome);
  expect(workers.map((record) => record.protocolVersion).sort((a, b) => a - b)).toEqual([
    TERMINAL_WORKER_PROTOCOL_VERSION - 1,
    TERMINAL_WORKER_PROTOCOL_VERSION,
  ]);
}, 30000);

it("leaves a worker from a newer Paseo running, reports it incompatible, and closes it on a kill stop", async () => {
  const paseoHome = createTemporaryHome();
  const newerProtocol = TERMINAL_WORKER_PROTOCOL_VERSION + 1;
  const newer = await leaveWorkerWithTerminal(paseoHome, newerProtocol);

  manager = await startRealWorkerManager({ paseoHome });

  const unavailable = manager.getUnavailableError?.();
  expect(unavailable).toBeInstanceOf(TerminalWorkerIncompatibleError);
  expect(unavailable?.message).toContain(`worker protocol ${newerProtocol}`);
  await expect(manager.getTerminals(newer.cwd)).rejects.toBeInstanceOf(
    TerminalWorkerIncompatibleError,
  );
  await expect(
    manager.createTerminal({ workspaceId: "ws-protocol", cwd: newer.cwd }),
  ).rejects.toBeInstanceOf(TerminalWorkerIncompatibleError);
  expect(await programListens(newer.programSocket)).toBe(true);
  const [newerRecord] = await workerRecords(paseoHome);
  expect(newerRecord?.pid).toBe(newer.workerPid);

  await manager.closeTerminals();

  // The worker can close its socket before the OS reports both processes gone.
  await waitForProcessExit(
    { kind: "socket", socketPath: newer.programSocket },
    { timeoutMs: 5_000 },
  );
  await waitForProcessExit({ kind: "terminal-worker", record: newerRecord! }, { timeoutMs: 5_000 });
  expect(await workerRecords(paseoHome)).toEqual([]);
});

// A worker launched on its own, as two daemons that each started one would leave it: running an
// idle program in a terminal, with no daemon attached.
async function launchDetachedWorkerWithTerminal(
  paseoHome: string,
  protocolVersion?: number,
): Promise<{ terminalId: string; workerPid: number; cwd: string }> {
  const cwd = createTrackedTempDir("worker-terminal-manager-detached-");
  const previous = process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV];
  if (protocolVersion !== undefined) {
    process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV] = String(protocolVersion);
  }
  let launched: Awaited<ReturnType<typeof launchTerminalWorker>>;
  try {
    launched = await launchTerminalWorker({ paseoHome, paseoVersion: "0.0.0-test" });
  } finally {
    if (previous === undefined) delete process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV];
    else process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV] = previous;
  }
  const worker = createWorkerTerminalManager({
    worker: await connectTerminalWorker({
      socketPath: launched.record.socketPath,
      secret: launched.record.secret,
    }),
  });
  const session = await worker.createTerminal({
    workspaceId: "ws-detached",
    cwd,
    ...terminalCommandWithStopFile(cwd),
  });
  await worker.detach();
  return { terminalId: session.id, workerPid: launched.record.pid, cwd };
}

// Worker pids alive in a home, from every record, closing ones included.
async function liveWorkerPids(paseoHome: string): Promise<number[]> {
  const inspector = createTerminalWorkerProcessInspector();
  const records = (await listTerminalWorkerRecords(paseoHome)).flatMap((file) =>
    "record" in file ? [file.record] : [],
  );
  const ownerships = await Promise.all(
    records.map(async (record) => ({
      pid: record.pid,
      ownership: await identifyTerminalWorker(record, { inspector }),
    })),
  );
  return ownerships
    .filter(({ ownership }) => ownership.status === "owned" || ownership.status === "stranded")
    .map(({ pid }) => pid)
    .sort();
}

it.skipIf(isPlatform("win32"))(
  "counts live workers whose cleanup could not be confirmed and never starts a third",
  async () => {
    const paseoHome = createTemporaryHome();
    const first = await launchDetachedWorkerWithTerminal(paseoHome);
    const second = await launchDetachedWorkerWithTerminal(paseoHome);
    // A kill cleanup that cannot read the process table signals nothing: both workers keep
    // running with their records marked closing.
    const inspector = createTerminalWorkerProcessInspector();
    await expect(
      reapTerminalWorkers({
        paseoHome,
        gracefulMs: 0,
        inspector: { ...inspector, listProcesses: () => Promise.reject(new Error("ps timed out")) },
      }),
    ).rejects.toBeInstanceOf(TerminalCleanupNotConfirmedError);
    expect((await readUnconfirmedTerminalCleanup(paseoHome)).map((entry) => entry.role)).toContain(
      "worker",
    );

    // The daemon's own retry fails the same way: only the full process table is unreadable.
    const realPs = (process.env.PATH ?? "")
      .split(delimiter)
      .map((dir) => join(dir, "ps"))
      .find((candidate) => existsSync(candidate));
    if (!realPs) throw new Error("ps not found on PATH");
    const shimDir = createTemporaryHome();
    writeFileSync(
      join(shimDir, "ps"),
      `#!/bin/sh\nif [ "$1" = "-A" ]; then echo "process table unavailable" >&2; exit 1; fi\nexec ${realPs} "$@"\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env.PATH;
    process.env.PATH = `${shimDir}${delimiter}${originalPath ?? ""}`;
    try {
      manager = await startRealWorkerManager({ paseoHome });
    } finally {
      process.env.PATH = originalPath;
    }

    expect(await liveWorkerPids(paseoHome)).toEqual([first.workerPid, second.workerPid].sort());
    await expect(
      manager.createTerminal({ workspaceId: "ws-detached", cwd: first.cwd }),
    ).rejects.toThrow("2 terminal workers are already running");
    expect(await liveWorkerPids(paseoHome)).toEqual([first.workerPid, second.workerPid].sort());
  },
);

it("opens new terminals in a new worker once one of two draining workers exits", async () => {
  const paseoHome = createTemporaryHome();
  const first = await launchDetachedWorkerWithTerminal(
    paseoHome,
    TERMINAL_WORKER_PROTOCOL_VERSION - 1,
  );
  const second = await launchDetachedWorkerWithTerminal(
    paseoHome,
    TERMINAL_WORKER_PROTOCOL_VERSION - 1,
  );

  manager = await startRealWorkerManager({ paseoHome });

  expect(await liveWorkerPids(paseoHome)).toEqual([first.workerPid, second.workerPid].sort());
  await expect(
    manager.createTerminal({ workspaceId: "ws-detached", cwd: first.cwd }),
  ).rejects.toBeInstanceOf(NoTerminalWorkerAvailableError);

  await manager.killTerminalAndWait(first.terminalId);
  await waitForCondition(
    async () => (await workerRecords(paseoHome)).every((record) => record.pid !== first.workerPid),
    10000,
  );

  // Concurrent creates start one worker between them.
  const created = await Promise.all(
    [0, 1].map(() =>
      manager!.createTerminal({
        workspaceId: "ws-detached",
        cwd: first.cwd,
        ...nodeTerminalCommand("setInterval(() => {}, 1000);"),
      }),
    ),
  );
  created.forEach(trackTerminal);
  const workers = await workerRecords(paseoHome);
  expect(workers.map((record) => record.pid).sort()).toEqual(await liveWorkerPids(paseoHome));
  expect(workers).toHaveLength(2);
  const started = workers.find((record) => record.pid !== second.workerPid)!;
  expect(started.protocolVersion).toBe(TERMINAL_WORKER_PROTOCOL_VERSION);
  expect(
    (
      await readTerminalWorkerRecord(
        join(terminalWorkerDirectory(paseoHome), `${started.pid}.json`),
      )
    ).terminals
      .map((entry) => entry.id)
      .sort(),
  ).toEqual(created.map((session) => session.id).sort());
  expect(manager.getTerminal(second.terminalId)).toBeDefined();
});

it("replays bounded ANSI chunks independently of live output and reconstructs the revision cut", async () => {
  const cwd = createTemporaryHome();
  const finishBefore = join(cwd, "finish-before");
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      cwd,
      workspaceId: "ws-replay",
      rows: 8,
      cols: 120,
      ...nodeTerminalCommand(`
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        if (line !== "before") { process.stdout.write("LIVE-AFTER-REPLAY\\r\\n"); return; }
        process.stdout.write("PRE-CUT");
        const finish = setInterval(() => {
          if (!require("node:fs").existsSync(${JSON.stringify(finishBefore)})) return;
          clearInterval(finish);
          process.stdout.write("\\r\\n");
        }, 5);
      });
      // The last history row is the parent's readiness signal. Install input
      // handling first so observing that row means the fixture can answer.
      for (let i = 0; i < 800; i++) process.stdout.write("\\x1b[31m" + String(i).padStart(4, "0") + ":" + "x".repeat(100) + "\\x1b[0m\\r\\n");
      setInterval(() => {}, 1000);
    `),
    }),
  );
  await waitForCondition(
    async () =>
      (await manager!.captureTerminal(session.id)).lines.some((line) => line.startsWith("0799:")),
    10000,
  );
  const events: string[] = [];
  const replayEvents: string[] = [];
  const liveOutputs: Array<{ data: string; revision?: number }> = [];
  const chunks: Uint8Array[] = [];
  let live = "";
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "output") {
      events.push("live");
      liveOutputs.push(event);
      live += event.data;
    }
  });
  session.send({ type: "input", data: "before\r" });
  await waitForCondition(() => live.includes("PRE-CUT"), 10000);
  // A PTY may deliver the marker and its trailing newline separately. Finish
  // that output before replay, so the two captures must describe the same cut.
  writeFileSync(finishBefore, "");
  await waitForCondition(async () => {
    const { lines } = await manager!.captureTerminal(session.id);
    return lines.at(-2) === "PRE-CUT" && lines.at(-1) === "";
  }, 10000);
  const expected = await manager.captureTerminal(session.id);
  const metadata = await manager.replayTerminal(session.id, undefined, (event) => {
    events.push(event.type);
    replayEvents.push(event.type);
    if (event.type === "begin") session.send({ type: "input", data: "go\r" });
    if (event.type === "data") chunks.push(event.data);
  });
  await waitForCondition(() => live.includes("LIVE-AFTER-REPLAY"), 10000);
  unsubscribe();
  // Existing live observers are independent of replay. Pre-cut output may also be
  // flushed by capture before begin; only the replay events have begin/data/end order.
  expect(events[0]).toBe("live");
  expect(replayEvents[0]).toBe("begin");
  expect(replayEvents.at(-1)).toBe("end");
  expect(replayEvents.slice(1, -1)).toEqual(chunks.map(() => "data"));
  const beforeCut = liveOutputs.filter((output) => output.data.includes("PRE-CUT"));
  const afterCut = liveOutputs.filter((output) => output.data.includes("LIVE-AFTER-REPLAY"));
  expect(beforeCut).toHaveLength(1);
  expect(afterCut).toHaveLength(1);
  expect(beforeCut[0]!.revision).toBeDefined();
  expect(beforeCut[0]!.revision).toBeLessThanOrEqual(metadata!.revision);
  expect(afterCut[0]!.revision).toBeGreaterThan(metadata!.revision);
  expect(live.match(/LIVE-AFTER-REPLAY/g)).toHaveLength(1);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((chunk) => chunk.byteLength <= 64 * 1024)).toBe(true);
  expect(metadata?.rows).toBe(8);
  expect(metadata?.cols).toBe(120);
  const terminal = new xterm.Terminal({
    rows: 8,
    cols: 120,
    scrollback: 1000,
    allowProposedApi: true,
  });
  try {
    await new Promise<void>((resolve) => terminal.write(Buffer.concat(chunks), resolve));
    const buffer = terminal.buffer.active;
    expect(
      Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)!.translateToString(true)),
    ).toEqual(expected.lines);
    expect(expected.lines.filter((line) => line.includes("PRE-CUT"))).toHaveLength(1);
    expect(expected.lines.some((line) => line.includes("LIVE-AFTER-REPLAY"))).toBe(false);
    expect(buffer.getLine(0)!.getCell(0)!.getFgColor()).toBe(1);
  } finally {
    terminal.dispose();
  }
});

it("completes a replay larger than the socket budget while a sibling stays usable", async () => {
  const paseoHome = createTemporaryHome();
  const overflowProgress = join(paseoHome, "overflow-progress");
  manager = await startRealWorkerManager({ paseoHome });
  const terminal = trackTerminal(
    await manager.createTerminal({
      cwd: paseoHome,
      workspaceId: "ws-wide",
      rows: 4,
      cols: 1024,
      ...nodeTerminalCommand(`
      const row = Array.from({length: 1000}, (_, i) => "\\x1b[" + (31 + i % 2) + "mX").join("");
      for (let i = 0; i < 900; i++) process.stdout.write(row + "\\r\\n");
      // Seeing the marker must mean no trailing newline can still add history.
      process.stdout.write("READY-WIDE");
      process.stdin.on("data", data => { if (data.toString().includes("small")) { process.stdout.write("SAME-TERMINAL-LIVE\\r\\n"); return; } process.stdout.write("q".repeat(8 * 1024 * 1024) + "\\r\\nRECOVERED-LIVE\\r\\n", () => require("node:fs").writeFileSync(${JSON.stringify(overflowProgress)}, "done")); });
      setInterval(() => {}, 1000);
    `),
    }),
  );
  const siblingProgress = join(paseoHome, "sibling-progress");
  const sibling = trackTerminal(
    await manager.createTerminal({
      cwd: paseoHome,
      workspaceId: "ws-wide",
      ...nodeTerminalCommand(`
        let count = 0;
        process.stdin.on("data", () => {
          count++;
          process.stdout.write((count > 1 ? "z".repeat(1024 * 1024) : "") + "SIBLING-ALIVE\\r\\n", () => require("node:fs").writeFileSync(${JSON.stringify(siblingProgress)}, String(count)));
        });
        setInterval(() => {}, 1000);
      `),
    }),
  );
  await waitForCondition(
    async () =>
      (await manager!.captureTerminal(terminal.id)).lines.some((line) =>
        line.includes("READY-WIDE"),
      ),
    20000,
  );
  const seen: string[] = [];
  const unsubscribe = sibling.subscribe((event) => {
    if (event.type === "output") seen.push(event.data);
  });
  let bytes = 0;
  const metadata = await manager.replayTerminal(terminal.id, undefined, (event) => {
    if (event.type === "data") bytes += event.data.byteLength;
    if (event.type === "begin") {
      sibling.send({ type: "input", data: "go\r" });
    }
  });
  expect(bytes).toBeGreaterThan(4 * 1024 * 1024);
  expect(metadata?.cols).toBe(1024);
  await waitForCondition(() => seen.join("").includes("SIBLING-ALIVE"), 10000);
  unsubscribe();
  expect(manager.getTerminal(sibling.id)).toBe(sibling);
  const truncated = await manager.replayTerminal(terminal.id, { scrollbackLines: 200 }, () => {});
  expect(metadata!.retainedHistoryLines).toBeGreaterThan(200);
  expect(truncated!.retainedHistoryLines).toBe(metadata!.retainedHistoryLines);
  const concurrent = await Promise.all(
    [0, 1].map(() => manager!.replayTerminal(terminal.id, { scrollbackLines: 200 }, () => {})),
  );
  expect(concurrent.map((replay) => replay!.retainedHistoryLines)).toEqual([
    metadata!.retainedHistoryLines,
    metadata!.retainedHistoryLines,
  ]);
  await manager.detach();
  const [record] = await workerRecords(paseoHome);
  const socket = createConnection(record!.socketPath);
  let began = false;
  let ended = false;
  let completed = false;
  let resumedBytes = 0;
  let cancelledReplayBegan = false;
  let existingLiveOutput = "";
  const replayOrder: string[] = [];
  const framed = attachFramedSocket(socket, (value) => {
    const message = value as TerminalWorkerToParentMessage | { type: "helloAck" };
    if (
      message.type === "terminalMessage" &&
      message.terminalId === terminal.id &&
      message.message.type === "output"
    ) {
      existingLiveOutput += message.message.data;
      replayOrder.push("live");
    }
    if (message.type === "helloAck") {
      framed.send({ type: "replayTerminal", terminalId: terminal.id, requestId: "stalled-replay" });
    } else if (message.type === "terminalReplay") {
      if (message.requestId === "cancelled-replay") {
        if (message.event.type === "begin") {
          cancelledReplayBegan = true;
          socket.pause();
        }
        return;
      }
      if (message.event.type === "begin") {
        began = true;
        socket.pause();
      }
      if (message.event.type === "data") resumedBytes += message.event.data.byteLength;
      if (message.event.type === "end") {
        ended = true;
        replayOrder.push("end");
      }
    } else if (message.type === "response" && message.requestId === "stalled-replay")
      completed = message.ok;
  });
  try {
    framed.send({ type: "hello", secret: record!.secret, protocolVersion: 5 });
    await waitForCondition(() => began, 10000);
    framed.send({
      type: "send",
      terminalId: terminal.id,
      requestId: "same-terminal-input",
      message: { type: "input", data: "small\r" },
    });
    framed.send({
      type: "send",
      terminalId: sibling.id,
      requestId: "sibling-input",
      message: { type: "input", data: "again\r" },
    });
    await waitForCondition(
      () => existsSync(siblingProgress) && readFileSync(siblingProgress, "utf8") === "2",
      10000,
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(completed).toBe(false);
    expect(socket.destroyed).toBe(false);
    socket.resume();
    await waitForCondition(() => completed, 10000);
    expect(ended).toBe(true);
    expect(resumedBytes).toBe(bytes);
    await waitForCondition(() => existingLiveOutput.includes("SAME-TERMINAL-LIVE"), 10000);
    expect(existingLiveOutput.match(/SAME-TERMINAL-LIVE/g)).toHaveLength(1);
    expect(replayOrder.indexOf("live")).toBeLessThan(replayOrder.indexOf("end"));
    framed.send({ type: "replayTerminal", terminalId: terminal.id, requestId: "cancelled-replay" });
    await waitForCondition(() => cancelledReplayBegan, 10000);
    // Replace a controller while its large replay is socket-paced. The original
    // request must never leak frames or completion onto the replacement connection.
    manager = await startRealWorkerManager({ paseoHome });
    socket.resume();
    await waitForCondition(() => socket.destroyed, 10000);
    expect((await readReplay(manager, terminal.id))?.state.cols).toBe(1024);
  } finally {
    socket.destroy();
  }
  expect(
    (await manager!.captureTerminal(terminal.id)).lines.some((line) => line.includes("READY-WIDE")),
  ).toBe(true);
  const exitingReplay = await manager.replayTerminal(
    terminal.id,
    { scrollbackLines: 200 },
    (event) => {
      if (event.type === "begin") manager!.killTerminal(terminal.id);
    },
  );
  expect(exitingReplay!.cols).toBe(1024);
  await waitForCondition(() => manager!.getTerminal(terminal.id) === undefined, 10000);
  expect(manager.getTerminal(sibling.id)?.id).toBe(sibling.id);
}, 60000);

/**
 * Wraps a manager so every replay it serves is remembered with the history count its own
 * snapshot reported. Frames that reach a viewer do not carry that count on every delivery path.
 */
function recordReplays(terminalManager: DaemonTerminalManager) {
  const replays: Array<{ retainedHistoryLines: number; data: Buffer }> = [];
  const recording: DaemonTerminalManager = Object.create(terminalManager, {
    replayTerminal: {
      value: async (
        ...[id, options, sink]: Parameters<DaemonTerminalManager["replayTerminal"]>
      ) => {
        const chunks: Uint8Array[] = [];
        const metadata = await terminalManager.replayTerminal(id, options, (event) => {
          if (event.type === "data") chunks.push(event.data);
          sink(event);
        });
        if (metadata) {
          replays.push({
            retainedHistoryLines: metadata.retainedHistoryLines,
            data: Buffer.concat(chunks),
          });
        }
        return metadata;
      },
    },
  });
  return {
    manager: recording,
    /** The history count the worker reported for the snapshot that produced these exact bytes. */
    retainedHistoryOf(payload: Uint8Array): number {
      const replay = replays.find((candidate) => candidate.data.equals(payload));
      if (!replay) throw new Error("No replay produced this payload");
      return replay.retainedHistoryLines;
    },
  };
}

function terminalViewers(
  terminalManager: DaemonTerminalManager,
  terminalId: string,
  chunked = true,
  getClientBufferedAmount?: (source: object) => number | null,
) {
  const frames: Array<{ source: object; frame: TerminalStreamFrame }> = [];
  const messages: Array<{ source: object; message: SessionOutboundMessage }> = [];
  let blockedSource: object | null = null;
  let started = false;
  let finish!: (error?: Error) => void;
  const block = new Promise<void>((resolve, reject) => {
    finish = (error) => (error ? reject(error) : resolve());
  });
  const delivery = new SessionDelivery(
    (source, message) => {
      messages.push({ source, message });
    },
    async (source, bytes) => {
      const frame = decodeTerminalStreamFrame(bytes)!;
      frames.push({ source, frame });
      if (
        source === blockedSource &&
        frame.opcode === (chunked ? TerminalStreamOpcode.ReplayBegin : TerminalStreamOpcode.Restore)
      ) {
        started = true;
        await block;
      }
    },
  );
  const controller = new TerminalSessionController({
    terminalManager,
    emit: (message) => {
      delivery.reply(message);
    },
    hasBinaryChannel: () => true,
    supportsChunkedReplay: () => chunked,
    getClientBufferedAmount,
    isPathWithinRoot: () => true,
    sessionLogger: pino({ level: "silent" }),
  });
  return {
    frames,
    messages,
    delivery,
    controller,
    block(source: object) {
      blockedSource = source;
    },
    started: () => started,
    finish,
    async attach(
      source: object,
      requestId: string,
      restore: NonNullable<SubscribeTerminalRequest["restore"]> = {
        mode: "visible-snapshot",
        scrollbackLines: 1000,
      },
    ) {
      delivery.attach(source, true);
      const request = {
        type: "subscribe_terminal_request" as const,
        terminalId,
        requestId,
        restore,
      };
      await delivery.request(source, request, () => controller.dispatch(request, delivery));
    },
    text(source: object) {
      return frames
        .filter((row) => row.source === source && row.frame.opcode === TerminalStreamOpcode.Output)
        .map((row) => Buffer.from(row.frame.payload).toString("utf8"))
        .join("");
    },
    ended(source: object) {
      return messages.filter(
        (row) => row.source === source && row.message.type === "terminal_stream_exit",
      );
    },
    replayed(source: object) {
      return frames.some(
        (row) => row.source === source && row.frame.opcode === TerminalStreamOpcode.ReplayEnd,
      );
    },
  };
}

it("isolates a failed app transport while another viewer of the same terminal stays live", async () => {
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      cwd: createTemporaryHome(),
      workspaceId: "two-viewers",
      ...nodeTerminalCommand(
        'process.stdout.write("READY\\r\\n"); process.stdin.on("data", data => process.stdout.write("ECHO:" + data)); setInterval(() => {}, 1000);',
      ),
    }),
  );
  await waitForCondition(
    async () =>
      (await manager!.captureTerminal(session.id)).lines.some((line) => line.includes("READY")),
    10000,
  );
  const viewers = terminalViewers(manager, session.id);
  const desktop = {},
    phone = {},
    fresh = {};
  try {
    await viewers.attach(desktop, "desktop");
    await waitForCondition(() => viewers.replayed(desktop), 10000);
    await expect(
      manager.replayTerminal(session.id, undefined, () => {
        throw new Error("Consumer cancelled replay");
      }),
    ).rejects.toThrow("Consumer cancelled replay");
    viewers.block(phone);
    await viewers.attach(phone, "phone");
    await waitForCondition(viewers.started, 10000);
    session.send({ type: "input", data: "BEFORE-FAILURE\r" });
    await waitForCondition(() => viewers.text(desktop).includes("ECHO:BEFORE-FAILURE"), 1500);
    expect(viewers.ended(desktop)).toHaveLength(0);
    expect(viewers.ended(phone)).toHaveLength(0);
    viewers.finish(new Error("Phone socket closed"));
    await viewers.delivery.detach(phone);
    expect(viewers.ended(desktop)).toHaveLength(0);
    session.send({ type: "input", data: "AFTER-FAILURE\r" });
    await waitForCondition(() => viewers.text(desktop).includes("ECHO:AFTER-FAILURE"), 10000);
    expect(viewers.ended(desktop)).toHaveLength(0);
    await viewers.attach(fresh, "fresh");
    await waitForCondition(() => viewers.replayed(fresh), 10000);
    expect(manager.getTerminal(session.id)).toBe(session);
  } finally {
    viewers.finish();
    await viewers.delivery.close();
  }
}, 20000);

it("keeps concurrent viewer replays and live output ordered behind slow app delivery", async () => {
  manager = await startRealWorkerManager();
  const session = trackTerminal(
    await manager.createTerminal({
      cwd: createTemporaryHome(),
      workspaceId: "concurrent-delivery",
      ...nodeTerminalCommand(
        'process.stdout.write("READY\\r\\n"); process.stdin.on("data", data => process.stdout.write("ECHO:" + data)); setInterval(() => {}, 1000);',
      ),
    }),
  );
  await waitForCondition(
    async () => (await manager!.captureTerminal(session.id)).lines.join("").includes("READY"),
    10000,
  );
  const viewers = terminalViewers(manager, session.id);
  const desktop = {},
    phone = {},
    concurrent = {};
  try {
    await viewers.attach(desktop, "desktop");
    await waitForCondition(() => viewers.replayed(desktop), 10000);
    viewers.block(phone);
    await viewers.attach(phone, "phone");
    await waitForCondition(viewers.started, 10000);
    await viewers.attach(concurrent, "concurrent");
    await waitForCondition(() => viewers.replayed(concurrent) && viewers.replayed(phone), 10000);
    session.send({ type: "input", data: "DURING-DELIVERY\r" });
    await waitForCondition(
      () =>
        viewers.text(phone).includes("ECHO:DURING-DELIVERY") &&
        viewers.text(desktop).includes("ECHO:DURING-DELIVERY"),
      3000,
    );
    expect(viewers.text(phone).match(/ECHO:DURING-DELIVERY/g)).toHaveLength(1);
    const order = viewers.frames
      .filter((row) => row.source === phone)
      .map((row) => row.frame.opcode);
    expect(order.indexOf(TerminalStreamOpcode.Output)).toBeGreaterThan(
      order.indexOf(TerminalStreamOpcode.ReplayEnd),
    );
    expect(viewers.ended(phone)).toHaveLength(0);
    expect(viewers.ended(desktop)).toHaveLength(0);
  } finally {
    viewers.finish();
    await viewers.delivery.close();
  }
}, 20000);

it.each([true, false])(
  "queues replay independently of app delivery past the worker deadline (chunked=%s)",
  async (chunked) => {
    const paseoHome = createTemporaryHome();
    // Slow program identification belongs to setup, not the replay request deadline.
    // The POSIX shim deterministically exceeds 800 ms; Windows keeps its real OS path.
    manager = isPlatform("win32")
      ? await startRealWorkerManager({ paseoHome })
      : await startWorkerWithSlowProcessTable(1, { paseoHome });
    const created = await manager.createTerminal({
      cwd: paseoHome,
      workspaceId: "slow-delivery",
      ...nodeTerminalCommand(
        'process.stdout.write("READY\\r\\n"); process.stdin.on("data", data => process.stdout.write("ECHO:" + data)); setInterval(() => {}, 1000);',
      ),
    });
    await waitForCondition(
      async () => (await manager!.captureTerminal(created.id)).lines.join("").includes("READY"),
      10000,
    );
    await manager.detach();
    manager = await startRealWorkerManager({ paseoHome, requestTimeoutMs: 800 });
    const session = manager.getTerminal(created.id);
    if (!session) throw new Error("Replay fixture did not adopt its prepared terminal");
    trackTerminal(session);
    const viewers = terminalViewers(manager, session.id, chunked);
    const phone = {};
    viewers.block(phone);
    try {
      await viewers.attach(phone, "slow-phone");
      await waitForCondition(viewers.started, 10000);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(viewers.ended(phone)).toHaveLength(0);
      expect((await manager.captureTerminal(session.id)).lines.join("")).toContain("READY");
      session.send({ type: "input", data: "AFTER-DEADLINE\r" });
      await waitForCondition(() => viewers.text(phone).includes("ECHO:AFTER-DEADLINE"), 3000);
    } finally {
      viewers.finish();
      await viewers.delivery.close();
    }
  },
  20000,
);

it.each(["replacement", "socket-overflow"] as const)(
  "recovers an attached restore viewer after worker %s",
  async (loss) => {
    const paseoHome = createTemporaryHome();
    const drained = join(paseoHome, "burst-drained");
    // The worker closes its controller socket above 4 MiB of queued writes.
    // Leave room for bytes already in the pipe.
    const burstMiB = 8;
    manager = await startRealWorkerManager({ paseoHome });
    const session = trackTerminal(
      await manager.createTerminal({
        cwd: paseoHome,
        workspaceId: "attached-reconnect",
        ...nodeTerminalCommand(
          `process.stdout.write("BEFORE-LOSS\\r\\n"); process.stdin.on("data", data => {
            if (data.toString().includes("BURST")) {
              // Keep the startup line in the main screen while filling the socket.
              const burst = "\\x1b[?1049h" + "x".repeat(${burstMiB} * 1024 * 1024);
              process.stdout.write(burst + "\\x1b[?1049lAFTER-LOSS\\r\\n", () => {
                require("node:fs").writeFileSync(${JSON.stringify(drained)}, "done");
              });
            } else process.stdout.write("ECHO:" + data);
          }); setInterval(() => {}, 1000);`,
        ),
      }),
    );
    await waitForCondition(
      async () =>
        (await manager!.captureTerminal(session.id)).lines.join("").includes("BEFORE-LOSS"),
      10000,
    );
    const viewers = terminalViewers(manager, session.id);
    const desktop = {};
    try {
      await viewers.attach(desktop, "desktop");
      await waitForCondition(() => viewers.replayed(desktop), 10000);
      viewers.frames.length = 0;
      const [record] = await workerRecords(paseoHome);
      const programs = await recordedTerminalPids(paseoHome);
      if (loss === "replacement") {
        const competitor = await connectTerminalWorker({
          socketPath: record!.socketPath,
          secret: record!.secret,
        });
        await waitForCondition(() => !competitor.connected, 10000);
      } else {
        session.send({ type: "input", data: "BURST\r" });
        // Stall only the daemon event loop. The detached worker and PTY keep running,
        // filling the bounded worker socket and forcing its disconnect/re-adoption path.
        // ConPTY takes 2-6 s to accept the burst on a loaded Windows runner, so give it
        // far more than that before calling the write stuck.
        const stall = new Int32Array(new SharedArrayBuffer(4));
        const deadline = Date.now() + 30000;
        while (!existsSync(drained) && Date.now() < deadline) Atomics.wait(stall, 0, 0, 25);
        expect(existsSync(drained), "terminal finished writing the overflow burst").toBe(true);
      }
      await waitForCondition(() => viewers.replayed(desktop), 10000);
      const replayEnd = viewers.frames.findIndex(
        (row) => row.frame.opcode === TerminalStreamOpcode.ReplayEnd,
      );
      const replay = viewers.frames
        .slice(0, replayEnd)
        .filter((row) => row.frame.opcode === TerminalStreamOpcode.ReplayData)
        .map((row) => Buffer.from(row.frame.payload).toString("utf8"))
        .join("");
      expect(replay).toContain("BEFORE-LOSS");
      if (loss === "socket-overflow") {
        // The PTY finishing its write does not mean the worker has parsed it.
        // When the reconnect snapshot is cut first (ConPTY on Windows lags), the
        // rest must reach the viewer as live output after the replay.
        const afterReplay = () =>
          viewers.frames
            .slice(replayEnd + 1)
            .filter((row) => row.frame.opcode === TerminalStreamOpcode.Output)
            .map((row) => Buffer.from(row.frame.payload).toString("utf8"))
            .join("");
        await waitForCondition(() => (replay + afterReplay()).includes("AFTER-LOSS"), 10000);
      }
      expect((await workerRecords(paseoHome)).map((worker) => worker.pid)).toEqual([record!.pid]);
      expect(await recordedTerminalPids(paseoHome)).toEqual(programs);
      session.send({ type: "input", data: "RECOVERED\r" });
      await waitForCondition(() => viewers.text(desktop).includes("ECHO:RECOVERED"), 3000);
      expect(viewers.ended(desktop)).toHaveLength(0);
      expect(manager.getTerminal(session.id)).toBe(session);
    } finally {
      await viewers.delivery.close();
    }
  },
  60000,
);

it.each([true, false])(
  "keeps live modes after a replay captured enabled=%s while restoring its own modes first",
  async (enabled) => {
    const on = "\x1b[?1h\x1b[?2004h";
    const off = "\x1b[?1l\x1b[?2004l";
    const captured = enabled ? on : "";
    const latest = enabled ? "" : on;
    const live = (enabled ? off : on) + "MODE-LIVE";
    const worker = new FakeTerminalWorker();
    manager = createWorkerTerminalManager({ worker, requestTimeoutMs: 1000 });
    worker.emitWorkerMessage({
      type: "terminalCreated",
      terminal: {
        id: "mode-terminal",
        name: "Terminal",
        cwd: "/tmp",
        workspaceId: "modes",
        activity: null,
      },
      state: createTerminalState(),
    });
    worker.emitWorkerMessage({
      type: "terminalMessage",
      terminalId: "mode-terminal",
      replayPreamble: captured,
      message: { type: "snapshotReady", revision: 1 },
    });
    const session = manager.getTerminal("mode-terminal")!;
    const viewers = terminalViewers(manager, session.id);
    const restoring = {},
      following = {};
    try {
      await viewers.attach(restoring, "restoring");
      await waitForCondition(
        () => worker.sentMessages.some((message) => message.type === "replayTerminal"),
        1000,
      );
      const request = worker.sentMessages.find((message) => message.type === "replayTerminal")!;
      const metadata = {
        rows: 30,
        cols: 120,
        retainedHistoryLines: 10,
        revision: 1,
        replayPreamble: captured,
      };
      worker.emitWorkerMessage({
        type: "terminalReplay",
        requestId: request.requestId,
        event: { type: "begin", metadata },
      });
      worker.emitWorkerMessage({
        type: "terminalReplay",
        requestId: request.requestId,
        event: { type: "data", data: Buffer.from("CAPTURE-A") },
      });
      worker.emitWorkerMessage({
        type: "terminalMessage",
        terminalId: session.id,
        replayPreamble: latest,
        message: { type: "output", data: live, revision: 2 },
      });
      expect(session.getReplayPreamble()).toBe(latest);
      worker.emitWorkerMessage({
        type: "terminalReplay",
        requestId: request.requestId,
        event: { type: "data", data: Buffer.from("CAPTURE-B") },
      });
      worker.emitWorkerMessage({
        type: "terminalReplay",
        requestId: request.requestId,
        event: { type: "end" },
      });
      worker.emitWorkerMessage({
        type: "response",
        requestId: request.requestId,
        ok: true,
        result: metadata,
      });
      await waitForCondition(() => viewers.text(restoring).includes("MODE-LIVE"), 1000);
      expect(session.getReplayPreamble()).toBe(latest);
      expect(viewers.text(restoring)).toBe(captured + live);
      const sequence = viewers.frames
        .filter((row) => row.source === restoring)
        .map((row) => row.frame.opcode);
      expect(sequence.indexOf(TerminalStreamOpcode.Output)).toBeGreaterThan(
        sequence.indexOf(TerminalStreamOpcode.ReplayEnd),
      );
      const modes = new TerminalInputModeTracker();
      modes.feed(session.getReplayPreamble());
      expect(encodeTerminalKeyInput({ key: "ArrowUp" }, { inputMode: modes.getState() })).toBe(
        enabled ? "\x1b[A" : "\x1bOA",
      );
      expect(modes.getState().bracketedPaste).toBe(!enabled);
      await viewers.attach(following, "live-following", { mode: "live" });
      await waitForCondition(() => latest === "" || viewers.text(following).length > 0, 1000);
      expect(viewers.text(following)).toBe(latest);
      expect(
        worker.sentMessages.filter((message) => message.type === "replayTerminal"),
      ).toHaveLength(1);
    } finally {
      await viewers.delivery.close();
    }
  },
);

it("retains ten thousand history rows and restores exact demands after 12050 printed rows", async () => {
  const count = 12_050;
  manager = await startRealWorkerManager();
  const gate = createTemporaryHome();
  const releaseNewline = join(gate, "newline");
  const session = trackTerminal(
    await manager.createTerminal({
      cwd: createTemporaryHome(),
      workspaceId: "ten-thousand",
      rows: 4,
      cols: 80,
      ...nodeTerminalCommand(
        `const fs=require("node:fs");
          const watcher=fs.watch(${JSON.stringify(gate)},()=>{
            if(fs.existsSync(${JSON.stringify(releaseNewline)})){
              watcher.close();process.stdout.write("\\r\\nROWS-COMPLETE");
            }
          });
          // Batch writes so Windows ConPTY does not spend 15s on 12,050 individual TTY writes.
          for(let start=0;start<${count};start+=256){
            let chunk="";
            const end=Math.min(${count},start+256);
            for(let i=start;i<end;i++) chunk+="\\x1b[31mrow-"+String(i).padStart(5,"0")+" 界é🙂\\x1b[0m"+(i===${count}-1?"":"\\r\\n");
            process.stdout.write(chunk);
          }
          setInterval(()=>{},1000)`,
      ),
    }),
  );
  await waitForCondition(
    async () =>
      (await manager!.captureTerminal(session.id, { start: -5 })).lines
        .join("")
        .includes("row-" + String(count - 1).padStart(5, "0")),
    15000,
  );
  // A visible final label can precede its trailing CRLF. Hold that transition
  // deliberately, then observe content on the following row before capture.
  writeFileSync(releaseNewline, "release");
  await waitForCondition(
    async () =>
      (await manager!.captureTerminal(session.id, { start: -1 })).lines[0] === "ROWS-COMPLETE",
    15000,
  );
  for (const history of [0, 200, 1000, 10000]) {
    const chunks: Uint8Array[] = [];
    const metadata = await manager.replayTerminal(
      session.id,
      { scrollbackLines: history },
      (event) => {
        if (event.type === "data") chunks.push(event.data);
      },
    );
    expect(metadata).toMatchObject({ rows: 4, cols: 80 });
    const retained = metadata.retainedHistoryLines;
    // How much history an engine keeps is checked at the emulator; this checks that replay
    // delivers the history the worker reports.
    expect(retained).toBeGreaterThan(0);
    expect(retained).toBeLessThanOrEqual(Math.min(10_000, count - 3));
    expect(chunks.every((chunk) => chunk.byteLength <= 64 * 1024)).toBe(true);
    const restored = new xterm.Terminal({
      rows: 4,
      cols: 80,
      scrollback: 10000,
      allowProposedApi: true,
    });
    try {
      await new Promise<void>((resolve) => restored.write(Buffer.concat(chunks), resolve));
      const buffer = restored.buffer.active;
      const labels = Array.from({ length: buffer.length }, (_, i) =>
        buffer.getLine(i)!.translateToString(true),
      ).filter((line) => line.includes("row-"));
      expect({ row: buffer.cursorY, col: buffer.cursorX }).toEqual({ row: 3, col: 13 });
      expect(buffer.getLine(buffer.length - 1)!.translateToString(true)).toBe("ROWS-COMPLETE");
      expect(labels).toHaveLength(Math.min(retained, history) + 3);
      expect(labels[0]).toContain("row-" + String(count - labels.length).padStart(5, "0"));
      expect(labels.at(-1)).toContain("row-" + String(count - 1).padStart(5, "0") + " 界é🙂");
    } finally {
      restored.dispose();
    }
  }
}, 30000);

it.each([false, true])(
  "shrinks real ten-thousand-row pressure recovery and preserves reattach (chunked=%s)",
  async (chunked) => {
    manager = await startRealWorkerManager();
    const session = trackTerminal(
      await manager.createTerminal({
        cwd: createTemporaryHome(),
        workspaceId: "pressure-history",
        rows: 4,
        cols: 120,
        ...nodeTerminalCommand(`
      process.stdin.setRawMode(true);
      let row = 0;
      function nextRow() {
        return "\\x1b[31mrow-" + String(row++).padStart(5,"0") + " 界é🙂 " + "log ".repeat(20) + "\\x1b[0m\\r\\n";
      }
      // Write rows in batches: ConPTY on Windows pays for every TTY write.
      function writeRows(total) {
        for (let start = 0; start < total; start += 256) {
          const count = Math.min(256, total - start);
          process.stdout.write(Array.from({ length: count }, nextRow).join(""));
        }
      }
      writeRows(12050);
      process.stdout.write("READY\\r\\n");
      // A PTY can split one input write across reads (ConPTY does on Windows),
      // so match commands against everything read so far, not one chunk.
      let input = "";
      process.stdin.on("data", data => {
        input += data.toString();
        if (input.includes("BURST")) {
          input = "";
          writeRows(4000);
          process.stdout.write("BURST-DONE\\r\\n");
        } else if (input.includes("AFTER-CATCH-UP")) {
          input = "";
          process.stdout.write("ECHO:AFTER-CATCH-UP\\r\\n");
        }
      });
      setInterval(()=>{},1000);
    `),
      }),
    );
    await waitForCondition(
      async () =>
        (await manager!.captureTerminal(session.id, { start: -5 })).lines
          .join("")
          .includes("READY"),
      15000,
    );
    const desktop = {},
      phone = {},
      fresh = {};
    let pressure = false;
    const replays = recordReplays(manager);
    const viewers = terminalViewers(replays.manager, session.id, chunked, (source) =>
      source === phone && pressure ? 8 * 1024 * 1024 : 0,
    );
    const restore = { mode: "full-snapshot" as const, scrollbackLines: 10000 };
    function payloads(source: object): Buffer[] {
      const result: Buffer[] = [];
      let chunks: Uint8Array[] = [];
      for (const { source: owner, frame } of viewers.frames) {
        if (owner !== source) continue;
        if (frame.opcode === TerminalStreamOpcode.Restore) result.push(Buffer.from(frame.payload));
        if (frame.opcode === TerminalStreamOpcode.ReplayBegin) chunks = [];
        if (frame.opcode === TerminalStreamOpcode.ReplayData) chunks.push(frame.payload);
        if (frame.opcode === TerminalStreamOpcode.ReplayEnd) result.push(Buffer.concat(chunks));
      }
      return result;
    }
    async function parse(payload: Uint8Array) {
      const receiver = new xterm.Terminal({
        rows: 4,
        cols: 120,
        scrollback: 10000,
        allowProposedApi: true,
      });
      try {
        await new Promise<void>((resolve) => receiver.write(payload, resolve));
        const buffer = receiver.buffer.active;
        return {
          history: buffer.baseY,
          text: Array.from({ length: buffer.length }, (_, i) =>
            buffer.getLine(i)!.translateToString(true),
          ).join("\n"),
        };
      } finally {
        receiver.dispose();
      }
    }
    try {
      await viewers.attach(desktop, "healthy", restore);
      await viewers.attach(phone, "pressured", restore);
      await waitForCondition(
        () => payloads(phone).length === 1 && payloads(desktop).length === 1,
        15000,
      );
      const initial = payloads(phone)[0]!;
      expect((await parse(initial)).history).toBe(replays.retainedHistoryOf(initial));
      pressure = true;
      session.send({ type: "input", data: "BURST" });
      await waitForCondition(() => payloads(phone).length >= 2, 15000);
      pressure = false;
      // The final burst marker may belong to the replay cut or to its live tail.
      // Read the same replay/output exchange a renderer sees rather than assuming
      // worker parsing and daemon request scheduling cut the burst at one point.
      async function currentView(source: object) {
        const frames = viewers.frames
          .filter((row) => row.source === source)
          .map((row) => row.frame);
        const start = frames.findLastIndex(
          (frame) =>
            frame.opcode === TerminalStreamOpcode.Restore ||
            frame.opcode === TerminalStreamOpcode.ReplayBegin,
        );
        return parse(
          Buffer.concat(
            frames
              .slice(start)
              .filter(
                (frame) =>
                  frame.opcode === TerminalStreamOpcode.Restore ||
                  frame.opcode === TerminalStreamOpcode.ReplayData ||
                  frame.opcode === TerminalStreamOpcode.Output,
              )
              .map((frame) => frame.payload),
          ),
        );
      }
      await waitForCondition(
        async () =>
          (await currentView(phone)).text.includes("BURST-DONE") &&
          (await currentView(desktop)).text.includes("BURST-DONE"),
        15000,
      );
      const recovery = payloads(phone)[1]!;
      const recovered = await parse(recovery);
      expect(recovered.history).toBe(500);
      expect(recovered.text).toContain("界é🙂");
      for (const source of [phone, desktop]) {
        const indexes = [...(await currentView(source)).text.matchAll(/row-(\d+)/g)].map((match) =>
          Number(match[1]),
        );
        expect(indexes.at(-1)).toBe(16049);
        expect(indexes).toEqual(Array.from({ length: indexes.length }, (_, i) => indexes[0]! + i));
      }
      expect(recovery.byteLength).toBeLessThan(initial.byteLength / 10);
      expect(recovery.byteLength).toBeLessThan(256 * 1024);
      expect(payloads(desktop)).toHaveLength(1); // The healthy peer keeps its full replay and live stream.
      session.send({ type: "input", data: "AFTER-CATCH-UP" });
      await waitForCondition(
        () =>
          viewers.text(phone).includes("ECHO:AFTER-CATCH-UP") &&
          viewers.text(desktop).includes("ECHO:AFTER-CATCH-UP"),
        10000,
      );
      expect(viewers.text(phone).match(/ECHO:AFTER-CATCH-UP/g)).toHaveLength(1);
      expect(viewers.text(desktop).match(/ECHO:AFTER-CATCH-UP/g)).toHaveLength(1);
      await viewers.delivery.detach(phone);
      await viewers.attach(fresh, "reattach", restore);
      await waitForCondition(() => payloads(fresh).length === 1, 15000);
      const reattached = await parse(payloads(fresh)[0]!);
      // Each replay shows all the history its own snapshot reported.
      expect(reattached.history).toBe(replays.retainedHistoryOf(payloads(fresh)[0]!));
      expect(reattached.text).toContain("row-16049");
      expect(reattached.text).toContain("ECHO:AFTER-CATCH-UP");
      expect(viewers.ended(desktop)).toHaveLength(0);
      expect(viewers.ended(phone)).toHaveLength(0);
      process.stdout.write(
        JSON.stringify({
          chunked,
          initialBytes: initial.byteLength,
          recoveryBytes: recovery.byteLength,
          reattachBytes: payloads(fresh)[0]!.byteLength,
          retainedHistory: reattached.history,
          recoveryHistory: recovered.history,
        }) + "\n",
      );
    } finally {
      await viewers.delivery.close();
    }
  },
  45000,
);

// #8810: a worker that cannot start must not take the daemon down. An override that is not a
// protocol version makes the worker fail before it writes its record, on every platform.
it("starts without a worker when the worker cannot start, and launches one once it can", async () => {
  const paseoHome = createTemporaryHome();
  const previous = process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV];
  process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV] = "not-a-version";
  try {
    manager = await startRealWorkerManager({ paseoHome });
    expect(await workerRecords(paseoHome)).toEqual([]);
    await expect(
      manager.createTerminal({ workspaceId: "ws-no-worker", cwd: paseoHome }),
    ).rejects.toThrow(TerminalWorkerLaunchError);
  } finally {
    if (previous === undefined) delete process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV];
    else process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV] = previous;
  }

  trackTerminal(await manager.createTerminal({ workspaceId: "ws-no-worker", cwd: paseoHome }));
  expect(await workerRecords(paseoHome)).toHaveLength(1);
}, 30000);

function echoTerminalCommand(prefix: string) {
  return nodeTerminalCommand(`
    process.stdin.on("data", (chunk) => {
      process.stdout.write(${JSON.stringify(prefix)} + chunk.toString());
    });
    setInterval(() => {}, 1000);
  `);
}

async function expectEcho(session: TerminalSession, prefix: string, input: string): Promise<void> {
  const messages: string[] = [];
  const unsubscribe = session.subscribe((message) => {
    if (message.type === "output") messages.push(message.data);
  });
  session.send({ type: "input", data: `${input}\r` });
  try {
    await waitForCondition(() => messages.join("").includes(`${prefix}${input}`), 10000);
  } finally {
    unsubscribe();
  }
}

it("closes terminals and their worker through authenticated shutdown", async () => {
  const paseoHome = createTemporaryHome();
  const portFile = join(paseoHome, "program.port");
  const stopping = await startRealWorkerManager({ paseoHome });
  manager = stopping;
  let programExited = false;
  try {
    await stopping.createTerminal({
      workspaceId: "ws-no-identity",
      cwd: paseoHome,
      ...nodeTerminalCommand(buildTcpTestProgramScript(portFile)),
    });
    const port = await waitForTcpPortFile(portFile);
    const [record] = await workerRecords(paseoHome);

    await stopping.closeTerminals();

    // The worker closed its terminals before it answered; it stops listening as it exits.
    expect(await probeTcpPort(port)).toBe("stopped");
    programExited = true;
    expect(await listTerminalWorkerRecords(paseoHome)).toEqual([]);
    await waitForProcessExit({ kind: "terminal-worker", record: record! }, { timeoutMs: 5_000 });
  } finally {
    if (!programExited) {
      await stopTcpTestProgramByPortFile(portFile);
    }
  }
}, 30000);

// Startup cleanup and retries can request immediate forced termination.
it("force closes a worker from cleanup without a grace period", async () => {
  const paseoHome = createTemporaryHome();
  const portFile = join(paseoHome, "program.port");
  const previous = await startRealWorkerManager({ paseoHome });
  manager = previous;
  let detached = false;
  let cleanedUp = false;
  try {
    await previous.createTerminal({
      workspaceId: "ws-no-identity",
      cwd: paseoHome,
      ...nodeTerminalCommand(buildTcpTestProgramScript(portFile)),
    });
    const port = await waitForTcpPortFile(portFile);
    const [record] = await workerRecords(paseoHome);
    await previous.detach();
    detached = true;
    manager = null;

    const result = await reapTerminalWorkers({ paseoHome, gracefulMs: 0 });

    expect(result.signaled).toContain(record!.pid);
    expect(await probeTcpPort(port)).toBe("stopped");
    expect(await listTerminalWorkerRecords(paseoHome)).toEqual([]);
    await waitForProcessExit({ kind: "terminal-worker", record: record! }, { timeoutMs: 5_000 });
    cleanedUp = true;
  } finally {
    if (!cleanedUp) {
      try {
        await stopTcpTestProgramByPortFile(portFile);
      } finally {
        if (detached) {
          await reapTerminalWorkers({ paseoHome, gracefulMs: 0 }).catch(() => {});
        }
      }
    }
  }
}, 30000);

// The tests below run real process inspections. On Windows each is a PowerShell query capped at
// 15s, a cleanup runs two, and a worker launch allows 20s more.
it("launches past stale records without signaling an unrelated live pid", async () => {
  const paseoHome = createTemporaryHome();
  // One worker died; another died and its pid now runs an unrelated process, so nothing
  // listens on its socket. Neither may count against the two-worker limit or be signaled.
  const reusedPortFile = join(paseoHome, "reused.port");
  const reused = spawn(process.execPath, ["-e", buildTcpTestProgramScript(reusedPortFile)], {
    stdio: "ignore",
  });
  try {
    // Spawned while `reused` runs, so the two stale records get different pids and files.
    const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await waitForProcessExit({ kind: "child-process", child: exited }, { timeoutMs: 5_000 });
    const reusedPort = await waitForTcpPortFile(reusedPortFile);
    for (const pid of [exited.pid!, reused.pid!]) {
      writeTerminalWorkerRecord(paseoHome, {
        recordId: `dead-worker-${pid}`,
        pid,
        bootId: currentBootId(),
        createdAt: new Date().toISOString(),
        protocolVersion: TERMINAL_WORKER_PROTOCOL_VERSION,
        paseoVersion: "0.0.0-test",
        socketPath: join(paseoHome, `gone-${pid}.sock`),
        secret: "secret-of-a-gone-worker",
        terminals: [],
      });
    }
    manager = await startRealWorkerManager({ paseoHome });
    trackTerminal(await manager.createTerminal({ workspaceId: "ws-no-identity", cwd: paseoHome }));

    const records = await workerRecords(paseoHome);
    // Only the new worker's record is left. Its pid can be the exited process's, so the
    // record id is what tells it apart from the stale ones.
    expect(records).toHaveLength(1);
    expect(records[0]!.recordId).not.toMatch(/^dead-worker-/);
    expect(reused.exitCode).toBeNull();
    expect(reused.signalCode).toBeNull();
    expect(await probeTcpPort(reusedPort)).toBe("alive");
  } finally {
    if (reused.exitCode === null && reused.signalCode === null) {
      reused.kill("SIGKILL");
      await waitForProcessExit(
        { kind: "child-process", child: reused },
        { timeoutMs: 5_000 },
      ).catch(() => {});
    }
  }
}, 90000);

it("does not reach a newer worker through a stale record with its reused pid", async () => {
  const paseoHome = createTemporaryHome();
  manager = await startRealWorkerManager({ paseoHome });
  const session = trackTerminal(
    await manager.createTerminal({
      workspaceId: "stale-worker-record",
      cwd: paseoHome,
      ...echoTerminalCommand("alive:"),
    }),
  );
  const [record] = await workerRecords(paseoHome);
  const staleHome = createTemporaryHome();
  writeTerminalWorkerRecord(staleHome, {
    ...record!,
    recordId: "stale-record",
    socketPath:
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-stale-${Date.now()}`
        : join(staleHome, "gone.sock"),
    terminals: [],
  });
  expect(await reapTerminalWorkers({ paseoHome: staleHome, gracefulMs: 0 })).toMatchObject({
    retired: 1,
    signaled: [],
  });
  await expectEcho(session, "alive:", "untouched");
}, 90000);

it("reaps a stranded worker on startup and launches a fresh worker without leaking a slot", async () => {
  const paseoHome = createTemporaryHome();
  const strandedRecordId = `stranded-startup-${Date.now()}`;
  const stranded = spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 1e9)", "--", "--paseo-terminal-worker", strandedRecordId],
    { detached: true, stdio: "ignore" },
  );
  try {
    writeTerminalWorkerRecord(paseoHome, {
      recordId: strandedRecordId,
      pid: stranded.pid!,
      bootId: currentBootId(),
      createdAt: new Date().toISOString(),
      protocolVersion: TERMINAL_WORKER_PROTOCOL_VERSION,
      paseoVersion: "0.0.0-test",
      socketPath:
        process.platform === "win32"
          ? `\\\\.\\pipe\\paseo-stranded-${strandedRecordId}`
          : join(paseoHome, `stranded-${strandedRecordId}.sock`),
      secret: "stranded-secret",
      terminals: [],
    });

    manager = await startRealWorkerManager({ paseoHome });
    await waitForProcessExit({ kind: "child-process", child: stranded }, { timeoutMs: 5_000 });

    const session = trackTerminal(
      await manager.createTerminal({
        workspaceId: "ws-after-stranded-startup",
        cwd: paseoHome,
        ...echoTerminalCommand("fresh:"),
      }),
    );
    await expectEcho(session, "fresh:", "ok");

    const records = await workerRecords(paseoHome);
    // The new worker can get the stranded one's pid, so the record id tells them apart.
    expect(records).toHaveLength(1);
    expect(records[0]!.recordId).not.toBe(strandedRecordId);
  } finally {
    if (stranded.exitCode === null && stranded.signalCode === null) {
      stranded.kill("SIGKILL");
      await waitForProcessExit(
        { kind: "child-process", child: stranded },
        { timeoutMs: 5_000 },
      ).catch(() => {});
    }
  }
}, 90000);

async function spawnStrandableWorker(input: {
  socketPath: string;
  recordId: string;
  protocolVersion: number;
}): Promise<{
  pid: number;
  child: ReturnType<typeof spawn>;
  strand: () => void;
  kill: () => void;
}> {
  const worker = spawn(
    process.execPath,
    [
      "-e",
      `
        const net = require("node:net");
        const v8 = require("node:v8");
        function sendFrame(socket, value) {
          const payload = v8.serialize(value);
          const header = Buffer.alloc(4);
          header.writeUInt32BE(payload.length, 0);
          socket.write(Buffer.concat([header, payload]));
        }
        let activeSocket = null;
        const server = net.createServer((socket) => {
          activeSocket = socket;
          socket.on("error", () => {});
          let buffer = Buffer.alloc(0);
          socket.on("data", (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 4) {
              const len = buffer.readUInt32BE(0);
              if (buffer.length < 4 + len) break;
              const msg = v8.deserialize(buffer.subarray(4, 4 + len));
              buffer = buffer.subarray(4 + len);
              if (msg.type === "hello") {
                sendFrame(socket, {
                  type: "helloAck",
                  pid: process.pid,
                  protocolVersion: ${input.protocolVersion},
                });
              } else if (msg.type === "listTerminals") {
                sendFrame(socket, { type: "response", requestId: msg.requestId, ok: true, result: [] });
              }
            }
          });
        });
        server.listen(${JSON.stringify(input.socketPath)}, () => process.stdout.write("ready\\n"));
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", () => {
          if (activeSocket) activeSocket.destroy();
          server.close();
        });
        setInterval(() => {}, 1e9);
      `,
      "--",
      "--paseo-terminal-worker",
      input.recordId,
    ],
    { detached: true, stdio: ["pipe", "pipe", "ignore"] },
  );
  await new Promise((resolve) => worker.stdout!.once("data", resolve));
  return {
    pid: worker.pid!,
    child: worker,
    strand: () => {
      worker.stdin!.write("strand\n");
    },
    kill: () => {
      if (worker.exitCode === null && worker.signalCode === null) {
        worker.kill("SIGKILL");
      }
    },
  };
}

// A strandable fake worker registered in `paseoHome`, killed once `run` finishes.
async function withRegisteredWorker(
  options: { paseoHome: string; protocolVersion: number },
  run: (registered: {
    worker: Awaited<ReturnType<typeof spawnStrandableWorker>>;
    recordPath: string;
    recordId: string;
  }) => Promise<void>,
): Promise<void> {
  const { paseoHome, protocolVersion } = options;
  const recordId = `registered-${basename(paseoHome)}`;
  const socketPath = isPlatform("win32")
    ? `\\\\.\\pipe\\paseo-${recordId}`
    : join(paseoHome, "worker.sock");
  const worker = await spawnStrandableWorker({ socketPath, recordId, protocolVersion });
  try {
    const recordPath = writeTerminalWorkerRecord(paseoHome, {
      recordId,
      pid: worker.pid,
      bootId: currentBootId(),
      createdAt: new Date().toISOString(),
      protocolVersion,
      paseoVersion: "0.0.0-test",
      socketPath,
      secret: "registered-worker-secret",
      terminals: [],
    });
    await run({ worker, recordPath, recordId });
  } finally {
    worker.kill();
    await waitForProcessExit(
      { kind: "child-process", child: worker.child },
      { timeoutMs: 5_000 },
    ).catch(() => {});
  }
}

it("reaps a worker that becomes stranded during reconnect and replaces it on the next terminal", async () => {
  const paseoHome = createTemporaryHome();
  const protocolVersion = TERMINAL_WORKER_PROTOCOL_VERSION;
  await withRegisteredWorker({ paseoHome, protocolVersion }, async ({ worker, recordId }) => {
    manager = await startRealWorkerManager({ paseoHome });
    worker.strand();
    await waitForProcessExit({ kind: "child-process", child: worker.child }, { timeoutMs: 40_000 });

    const session = trackTerminal(
      await manager.createTerminal({
        workspaceId: "ws-after-stranded-reconnect",
        cwd: paseoHome,
        ...echoTerminalCommand("replaced:"),
      }),
    );
    await expectEcho(session, "replaced:", "ok");

    const records = await workerRecords(paseoHome);
    // The new worker can get the stranded one's pid, so the record id tells them apart.
    expect(records).toHaveLength(1);
    expect(records[0]!.recordId).not.toBe(recordId);
  });
}, 90000);

// Starts a daemon on a home whose previous-protocol worker has no terminals: it is adopted as
// draining and released at once, and the daemon probes `checkRecordAccess` for its record.
async function withDrainedWorker(
  options: { paseoHome: string; checkRecordAccess: (recordPath: string) => Promise<void> },
  run: (drained: { recordPath: string; warnings: string[] }) => Promise<void>,
): Promise<void> {
  const { paseoHome, checkRecordAccess } = options;
  const protocolVersion = TERMINAL_WORKER_PROTOCOL_VERSION - 1;
  await withRegisteredWorker({ paseoHome, protocolVersion }, async ({ recordPath }) => {
    const warnings: string[] = [];
    manager = await startWorkerTerminalManager({
      paseoHome,
      paseoVersion: "0.0.0-test",
      logger: pino(
        { level: "warn" },
        { write: (line: string) => warnings.push((JSON.parse(line) as { msg: string }).msg) },
      ),
      checkRecordAccess,
    });
    await run({ recordPath, warnings });
  });
}

it("keeps waiting on a drained worker record it cannot access, then prunes once it is gone", async () => {
  const paseoHome = createTemporaryHome();
  const sources = makeTerminalWorkerSources({ makeDir: createTrackedTempDir });
  let unusedCopy = "";
  let locked = true;
  let lockedProbes = 0;
  const checkRecordAccess = async (recordPath: string) => {
    if (!locked) return access(recordPath);
    if (lockedProbes === 0) {
      // Prepared after the startup prune, so only the prune that follows the wait removes it.
      const { runtime } = prepareTerminalWorkerRuntime({
        paseoHome,
        paseoVersion: "0.0.0-test",
        ...sources,
      });
      unusedCopy = join(terminalWorkerDirectory(paseoHome), runtime!);
    }
    lockedProbes += 1;
    throw recordAccessError("EPERM");
  };
  const rejections = collectUnhandledRejections();
  try {
    await withDrainedWorker({ paseoHome, checkRecordAccess }, async ({ recordPath }) => {
      await waitForCondition(() => lockedProbes >= 2, 5000);
      expect(existsSync(unusedCopy)).toBe(true);

      rmSync(recordPath);
      locked = false;
      await waitForCondition(() => !existsSync(unusedCopy), 5000);
    });
    expect(rejections.reasons).toEqual([]);
  } finally {
    rejections.stop();
  }
}, 30000);

it("logs a failed cleanup after a drained worker instead of rejecting", async () => {
  const paseoHome = createTemporaryHome();
  const checkRecordAccess = () => Promise.reject(recordAccessError("EIO"));
  const rejections = collectUnhandledRejections();
  try {
    await withDrainedWorker({ paseoHome, checkRecordAccess }, async ({ warnings }) => {
      await waitForCondition(
        () => warnings.includes("Cannot clean up after a drained terminal worker"),
        5000,
      );
    });
    expect(rejections.reasons).toEqual([]);
  } finally {
    rejections.stop();
  }
}, 30000);

it.skipIf(!isPlatform("win32"))(
  "observes terminal program survival after a worker hard crash",
  async () => {
    const paseoHome = createTemporaryHome();
    const portFile = join(paseoHome, "program.port");
    const previous = await startRealWorkerManager({ paseoHome });
    manager = previous;
    let detached = false;
    let programExited = false;
    try {
      await previous.createTerminal({
        workspaceId: "worker-crash",
        cwd: paseoHome,
        ...nodeTerminalCommand(buildTcpTestProgramScript(portFile)),
      });
      const port = await waitForTcpPortFile(portFile);
      const [record] = await workerRecords(paseoHome);
      await previous.detach();
      detached = true;
      manager = null;
      process.kill(record!.pid, "SIGKILL");
      await waitForProcessExit({ kind: "terminal-worker", record: record! }, { timeoutMs: 5_000 });
      let survived = false;
      try {
        await waitForProcessExit({ kind: "tcp", port }, { timeoutMs: 5_000 });
      } catch {
        survived = true;
      }
      programExited = !survived;
      console.log(`Windows orphaned-program check: ${survived ? "survived" : "died"}`);
    } finally {
      if (!programExited) {
        await stopTcpTestProgramByPortFile(portFile);
      }
      if (detached) {
        await reapTerminalWorkers({ paseoHome, gracefulMs: 0 }).catch(() => {});
      }
    }
  },
  30000,
);
