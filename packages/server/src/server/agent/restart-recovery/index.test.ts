import { expect, onTestFinished, test, vi } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { AgentStorage, parseStoredAgentRecord } from "../agent-storage.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentMessages } from "../../test-utils/agent-messages.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { ensureAgentLoaded } from "../agent-loading.js";
import { AgentManager } from "../agent-manager.js";
import { sendPromptToAgent } from "../agent-prompt.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
} from "../lifecycle-command.js";
import { readPersistedConfig } from "../../persisted-config.js";
import { createRestartRecovery } from "./index.js";

test("recovery saves intent before normalization, clears before dispatch, and resumes each agent independently", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  try {
    const storage = new AgentStorage(root, createTestLogger());
    for (const [id, lastStatus] of [
      ["broken", "running"],
      ["stuck", "running"],
      ["working", "running"],
      ["idle", "idle"],
      ["initializing", "initializing"],
    ] as const) {
      await storage.upsert(
        parseStoredAgentRecord({
          id,
          lastStatus,
          provider: "codex",
          cwd: root,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );
    }
    const dispatched: string[] = [];
    const recovery = createRestartRecovery({
      storage,
      settings: () => ({ enabled: true, prompt: "Continue verbatim.\n" }),
      eligible: async () => true,
      dispatch: async (id, prompt) => {
        expect((await storage.get(id))?.resumeOnStartup).toBe(false);
        if (id === "broken") throw new Error("unavailable");
        if (id === "stuck") return new Promise(() => {});
        dispatched.push(id + prompt);
      },
      report: () => {},
    });
    await recovery.prepareStartup();
    expect((await storage.get("working"))?.resumeOnStartup).toBe(true);
    expect((await storage.get("working"))?.lastStatus).toBe("closed");
    recovery.resumePending();
    const running = new AbortController().signal;
    await recovery.waitForResume("broken", running);
    await recovery.waitForResume("working", running);
    await recovery.waitForResume("idle", running);
    expect(dispatched).toEqual(["workingContinue verbatim.\n"]);
    const stopped = new AbortController();
    stopped.abort();
    await expect(recovery.waitForResume("stuck", stopped.signal)).rejects.toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("opt-out consumes pending recovery and excludes archived, private, owned and archived-workspace agents", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  try {
    const storage = new AgentStorage(root, createTestLogger());
    for (const extra of [
      { id: "running" },
      { id: "archived", archivedAt: "today" },
      { id: "private", internal: true },
      { id: "owned", owner: { kind: "daemon", daemonId: "hub", executionId: "run" } },
      { id: "workspace", workspaceId: "archived" },
    ]) {
      await storage.upsert(
        parseStoredAgentRecord({
          lastStatus: "running",
          provider: "codex",
          cwd: root,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...extra,
        }),
      );
    }
    let enabled = true;
    const dispatched: string[] = [];
    const recovery = createRestartRecovery({
      storage,
      settings: () => ({ enabled, prompt: "Resume working." }),
      eligible: async (record) => record.workspaceId !== "archived",
      dispatch: async (id) => {
        dispatched.push(id);
      },
      report: () => {},
    });
    await recovery.captureRunningAgents();
    expect((await storage.get("running"))?.resumeOnStartup).toBe(true);
    enabled = false;
    await recovery.prepareStartup();
    enabled = true;
    recovery.resumePending();
    expect(dispatched).toEqual([]);
    expect((await storage.listAll()).every((record) => !record.resumeOnStartup)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startup recovery rewrites only records whose recovery state changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  try {
    const storage = new AgentStorage(root, createTestLogger());
    for (const extra of [
      { id: "running", lastStatus: "running" },
      { id: "initializing", lastStatus: "initializing" },
      { id: "pending-closed", lastStatus: "closed", resumeOnStartup: true },
      { id: "stale-intent", lastStatus: "closed", resumeOnStartup: true, archivedAt: "today" },
      { id: "idle", lastStatus: "idle" },
      { id: "closed", lastStatus: "closed", resumeOnStartup: false },
      { id: "archived", lastStatus: "closed", archivedAt: "today" },
    ]) {
      await storage.upsert(
        parseStoredAgentRecord({
          provider: "codex",
          cwd: root,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...extra,
        }),
      );
    }
    const written: string[] = [];
    storage.onRecordChange((change) => {
      if (change.next) written.push(change.next.id);
    });
    const dispatched: string[] = [];
    const recovery = createRestartRecovery({
      storage,
      settings: () => ({ enabled: true, prompt: "Resume working." }),
      eligible: async () => true,
      dispatch: async (id) => {
        dispatched.push(id);
      },
      report: () => {},
    });
    await recovery.prepareStartup();
    expect(written.sort()).toEqual(["initializing", "running", "stale-intent"]);
    expect((await storage.get("running"))?.lastStatus).toBe("closed");
    expect((await storage.get("running"))?.resumeOnStartup).toBe(true);
    expect((await storage.get("initializing"))?.lastStatus).toBe("closed");
    expect((await storage.get("pending-closed"))?.resumeOnStartup).toBe(true);
    expect((await storage.get("stale-intent"))?.resumeOnStartup).toBe(false);
    recovery.resumePending();
    const signal = new AbortController().signal;
    await recovery.waitForResume("pending-closed", signal);
    await recovery.waitForResume("running", signal);
    expect(dispatched.sort()).toEqual(["pending-closed", "running"]);
    expect((await storage.get("pending-closed"))?.resumeOnStartup).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * A store holding one "running" record per id, as a daemon leaves them behind. Records stay in
 * memory: these tests are about ordering, and hundreds of fsyncs would only make them slow.
 */
async function seedRunningAgents(ids: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const storage = new AgentStorage(root, createTestLogger(), { writeRecord: async () => {} });
  for (const id of ids) {
    await storage.upsert(
      parseStoredAgentRecord({
        id,
        lastStatus: "running",
        provider: "codex",
        cwd: root,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }
  return storage;
}

/** Dispatches that stay in flight until the test finishes them. */
function heldDispatches() {
  const inFlight = new Map<string, () => void>();
  const started: string[] = [];
  let peak = 0;
  return {
    started,
    peak: () => peak,
    dispatch(agentId: string): Promise<void> {
      started.push(agentId);
      return new Promise<void>((resolve) => {
        inFlight.set(agentId, () => {
          inFlight.delete(agentId);
          resolve();
        });
        peak = Math.max(peak, inFlight.size);
      });
    },
    finish(agentId: string) {
      inFlight.get(agentId)!();
    },
    finishAll() {
      for (const finish of inFlight.values()) finish();
    },
  };
}

/** Let everything already queued run, including any resume now starting on an in-memory store. */
const drainQueued = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Whether a promise is still unsettled once everything already queued has run. */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
  const later = Symbol("later");
  const first = await Promise.race([promise, drainQueued().then(() => later)]);
  return first === later;
}

const agentIds = (count: number) => Array.from({ length: count }, (_, index) => `agent-${index}`);

function createRecovery(
  storage: AgentStorage,
  dispatch: (agentId: string) => Promise<unknown>,
  options?: { concurrency?: number; slotLeaseMs?: number },
) {
  return createRestartRecovery({
    storage,
    settings: () => ({ enabled: true, prompt: "Resume working." }),
    eligible: async () => true,
    dispatch,
    report: (agentId, error) => {
      throw new Error(`Resume of ${agentId} failed`, { cause: error });
    },
    ...options,
  });
}

test("145 interrupted agents resume at most four at a time", async () => {
  const ids = agentIds(145);
  const storage = await seedRunningAgents(ids);
  const held = heldDispatches();
  const recovery = createRecovery(storage, held.dispatch);
  await recovery.prepareStartup();
  recovery.resumePending();
  for (let finished = 0; finished < ids.length; ) {
    const wave = Math.min(4, ids.length - finished);
    await vi.waitUntil(() => held.started.length === finished + wave, { interval: 1 });
    held.finishAll();
    finished += wave;
  }

  expect(held.peak()).toBe(4);
  expect([...held.started].sort()).toEqual([...ids].sort());
});

test("shutdown mid-recovery keeps every queued resume for the next start", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const storage = await seedRunningAgents(["first", "second", "third"]);
  const held = heldDispatches();
  const recovery = createRecovery(storage, held.dispatch, { concurrency: 1 });
  await recovery.prepareStartup();
  recovery.resumePending();
  const signal = new AbortController().signal;
  const second = recovery.waitForResume("second", signal);
  await vi.waitUntil(() => held.started.length === 1, { interval: 1 });

  recovery.close();

  expect(vi.getTimerCount()).toBe(0);
  held.finish("first");
  await recovery.waitForResume("first", signal);
  expect(held.started).toEqual(["first"]);
  expect(await isPending(second)).toBe(true);
  expect((await storage.get("second"))?.resumeOnStartup).toBe(true);
  expect((await storage.get("third"))?.resumeOnStartup).toBe(true);
});

test("stuck providers give up their slots without giving them up twice", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const ids = agentIds(12);
  const storage = await seedRunningAgents(ids);
  const held = heldDispatches();
  const recovery = createRecovery(storage, held.dispatch, { slotLeaseMs: 1_000 });
  await recovery.prepareStartup();
  recovery.resumePending();
  const signal = new AbortController().signal;
  const stuck = recovery.waitForResume("agent-0", signal);
  await vi.waitUntil(() => held.started.length === 4, { interval: 1 });

  await vi.advanceTimersByTimeAsync(1_000);
  await vi.waitUntil(() => held.started.length === 8, { interval: 1 });
  expect(await isPending(stuck)).toBe(true);

  // The four stuck dispatches finally settle. Their slots are already in use, so nothing starts.
  for (const id of ids.slice(0, 4)) held.finish(id);
  await stuck;
  await drainQueued();
  expect(held.started).toHaveLength(8);

  held.finish("agent-4");
  await vi.waitUntil(() => held.started.length === 9, { interval: 1 });
  await drainQueued();
  expect(held.started).toHaveLength(9);
  recovery.close();
});

test("a caller can stop waiting on a queued resume", async () => {
  const storage = await seedRunningAgents(["first", "second"]);
  const held = heldDispatches();
  const recovery = createRecovery(storage, held.dispatch, { concurrency: 1 });
  await recovery.prepareStartup();
  recovery.resumePending();
  const caller = new AbortController();
  const waiting = recovery.waitForResume("second", caller.signal);

  caller.abort(new Error("caller left"));

  await expect(waiting).rejects.toThrow("caller left");
  await vi.waitFor(() => expect(held.started).toEqual(["first"]));
  held.finish("first");
  await vi.waitFor(() => expect(held.started).toEqual(["first", "second"]));
  held.finish("second");
});

test("rejects a slot lease a timer cannot honour", async () => {
  const storage = await seedRunningAgents([]);
  expect(() => createRecovery(storage, async () => {}, { slotLeaseMs: 0 })).toThrow(RangeError);
  expect(() => createRecovery(storage, async () => {}, { slotLeaseMs: Infinity })).toThrow(
    RangeError,
  );
  expect(() => createRecovery(storage, async () => {}, { concurrency: 0 })).toThrow();
});

/**
 * A restarted daemon with two interrupted agents and one resume slot, wired as bootstrap wires
 * it. "blocker" holds the slot so "queued" is still waiting.
 */
async function restartWithQueuedAgent() {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  const previous = new AgentManager({
    clients: createTestAgentClients(),
    registry: agentStorage,
    logger,
  });
  const blocker = await previous.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  const queued = await previous.createAgent({ provider: "codex", cwd: root }, undefined, {
    workspaceId: undefined,
  });
  for (const id of [blocker.id, queued.id]) {
    await previous.closeAgent(id);
    await agentStorage.upsert({ ...(await agentStorage.get(id))!, lastStatus: "running" });
  }

  const agentManager = new AgentManager({
    clients: createTestAgentClients(),
    registry: agentStorage,
    logger,
  });
  const agentMessages = createTestAgentMessages({ agentManager, agentStorage, logger });
  const resumed: string[] = [];
  let releaseBlocker!: () => void;
  const blocked = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });
  const recovery = createRestartRecovery({
    storage: agentStorage,
    settings: () => ({ enabled: true, prompt: "Resume working." }),
    eligible: async () => true,
    dispatch: async (agentId, prompt) => {
      if (agentId === blocker.id) await blocked;
      await sendPromptToAgent({
        agentMessages,
        agentId,
        prompt,
        agentManager,
        agentStorage,
        logger,
        unarchive: false,
        resumesTurn: true,
        idleOnly: true,
      });
      resumed.push(agentId);
    },
    report: (agentId, error) => {
      throw new Error(`Resume of ${agentId} failed`, { cause: error });
    },
    concurrency: 1,
  });
  agentManager.setPendingResumes(recovery);
  onTestFinished(async () => {
    recovery.close();
    await agentMessages.close();
    for (const agent of agentManager.listAgents()) await agentManager.closeAgent(agent.id);
    await agentManager.flush();
    await agentStorage.flush();
    await rm(root, { recursive: true, force: true });
  });
  const stopped: string[] = [];
  agentManager.onStop((agentId) => stopped.push(agentId));
  await recovery.prepareStartup();
  recovery.resumePending();
  const signal = new AbortController().signal;
  const load = () =>
    ensureAgentLoaded(queued.id, { agentManager, agentStorage, logger, purpose: "interactive" });
  return {
    agentManager,
    agentStorage,
    agentMessages,
    logger,
    recovery,
    resumed,
    stopped,
    releaseBlocker,
    signal,
    load,
    blockerId: blocker.id,
    queuedId: queued.id,
    dependencies: { agentManager, agentStorage, logger },
    async drain() {
      releaseBlocker();
      await recovery.waitForResume(blocker.id, signal);
      await recovery.waitForResume(queued.id, signal);
    },
  };
}

test("opening a queued agent does not lose its resume", async () => {
  const daemon = await restartWithQueuedAgent();

  await daemon.load();
  expect((await daemon.agentStorage.get(daemon.queuedId))?.resumeOnStartup).toBe(false);
  await daemon.drain();

  expect(daemon.resumed).toEqual([daemon.blockerId, daemon.queuedId]);
});

test("a queued agent opened before a clean shutdown still resumes on the next start", async () => {
  const daemon = await restartWithQueuedAgent();
  await daemon.load();

  daemon.recovery.close();
  await daemon.recovery.captureRunningAgents();
  await daemon.agentManager.closeAgent(daemon.queuedId);

  expect((await daemon.agentStorage.get(daemon.queuedId))?.resumeOnStartup).toBe(true);
});

test.each([
  {
    action: "a prompt",
    stops: false,
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      sendPromptToAgent({
        ...daemon.dependencies,
        agentMessages: daemon.agentMessages,
        agentId: daemon.queuedId,
        prompt: "Do something else",
      }),
  },
  {
    action: "a queued message",
    stops: false,
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      daemon.agentMessages.enqueue({ recipientId: daemon.queuedId, text: "Do something else" }),
  },
  {
    action: "Stop",
    stops: true,
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      cancelAgentRunCommand(daemon.dependencies, daemon.queuedId),
  },
  {
    action: "archive",
    stops: true,
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      archiveAgentCommand(daemon.dependencies, daemon.queuedId),
  },
  {
    action: "archiving a stored record",
    stops: true,
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      daemon.agentManager.archiveSnapshot(daemon.queuedId, new Date().toISOString()),
  },
  {
    action: "kill",
    stops: true,
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      closeAgentCommand(daemon.dependencies, daemon.queuedId),
  },
])("$action takes a queued agent over from its resume", async ({ act, stops }) => {
  const daemon = await restartWithQueuedAgent();

  await act(daemon);
  await daemon.recovery.waitForResume(daemon.queuedId, daemon.signal);
  await daemon.drain();

  expect(daemon.resumed).toEqual([daemon.blockerId]);
  expect((await daemon.agentStorage.get(daemon.queuedId))?.resumeOnStartup).toBeFalsy();
  expect(daemon.stopped).toEqual(stops ? [daemon.queuedId] : []);
});

test("a daemon notice does not take a queued agent over from its resume", async () => {
  const daemon = await restartWithQueuedAgent();
  const notice = await daemon.agentMessages.enqueue({
    recipientId: daemon.queuedId,
    text: "A child finished",
    source: { kind: "agent-notification", agentId: daemon.blockerId, event: "finished" },
  });
  await notice.dispatched;
  await daemon.agentManager.waitForAgentEvent(daemon.queuedId, { waitForActive: true });

  await daemon.drain();

  expect(daemon.resumed).toEqual([daemon.blockerId, daemon.queuedId]);
});

test("a resume leaves a turn the daemon started meanwhile running", async () => {
  const daemon = await restartWithQueuedAgent();
  const notice = await daemon.agentMessages.enqueue({
    recipientId: daemon.queuedId,
    text: "A child finished, now sleep",
    source: { kind: "agent-notification", agentId: daemon.blockerId, event: "finished" },
    activeTurnBehavior: "interrupt",
  });
  await notice.dispatched;
  expect(daemon.agentManager.hasInFlightRun(daemon.queuedId)).toBe(true);

  // A failed resume is reported, and this suite's report throws.
  await daemon.drain();

  expect(daemon.resumed).toEqual([daemon.blockerId]);
  expect(daemon.agentManager.hasInFlightRun(daemon.queuedId)).toBe(true);
});

const bashAvailable =
  process.platform !== "win32" &&
  spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0;
for (const seeder of ["setup", "shell", "setup-bom"] as const) {
  test.skipIf(seeder === "shell" && !bashAvailable)(
    `${seeder} seed never dispatches copied running or pending agents and excludes automation`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "inert-seed-"));
      try {
        const source = join(root, "source");
        const targetRoot = join(root, "target");
        const target = join(targetRoot, ".dev/paseo-home");
        const storage = new AgentStorage(join(root, "source-records"), createTestLogger());
        for (const [id, lastStatus, resumeOnStartup] of [
          ["live", "running", false],
          ["crashed", "running", true],
          ["stopped", "closed", true],
        ] as const) {
          await storage.upsert(
            parseStoredAgentRecord({
              id,
              lastStatus,
              resumeOnStartup,
              provider: "codex",
              cwd: root,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            }),
          );
        }
        await storage.flush();
        await mkdir(source, { recursive: true });
        await symlink(
          join(root, "source-records"),
          join(source, "agents"),
          process.platform === "win32" ? "junction" : "dir",
        );
        await mkdir(join(source, "schedules"), { recursive: true });
        await writeFile(join(source, "schedules", "schedule.json"), '{"kind":"scheduled"}');
        await writeFile(join(source, "schedules", "heartbeat.json"), '{"kind":"heartbeat"}');
        await writeFile(
          join(source, "config.json"),
          (seeder === "setup-bom" ? "\uFEFF" : "") +
            JSON.stringify({
              version: 1,
              agents: { resumeOnStartup: true, resumePrompt: "Continue" },
            }),
        );
        const repo = fileURLToPath(new URL("../../../../../../", import.meta.url));
        const env = {
          ...process.env,
          PASEO_SOURCE_CHECKOUT_PATH: join(root, "checkout"),
          PASEO_WORKTREE_PATH: targetRoot,
          PASEO_DEV_SEED_HOME: source,
          PASEO_HOME: target,
        };
        if (seeder !== "shell")
          execFileSync(process.execPath, [join(repo, "scripts/seed-worktree-dev-state.mjs")], {
            env,
          });
        else {
          const linkedRepo = join(root, "linked-checkout");
          await symlink(repo, linkedRepo, "dir");
          execFileSync("bash", [join(linkedRepo, "scripts/dev-home.sh")], { env });
        }
        expect((await readdir(target)).sort()).toEqual(["agents", "config.json"]);
        const config = readPersistedConfig(target);
        const copied = new AgentStorage(join(target, "agents"), createTestLogger());
        const dispatched: string[] = [];
        const recovery = createRestartRecovery({
          storage: copied,
          settings: () => ({
            enabled: config.agents?.resumeOnStartup === true,
            prompt: "Continue",
          }),
          eligible: async () => true,
          dispatch: async (id) => {
            dispatched.push(id);
          },
          report: () => {},
        });
        await recovery.prepareStartup();
        recovery.resumePending();
        for (const record of await copied.listAll())
          await recovery.waitForResume(record.id, new AbortController().signal);
        expect(dispatched).toEqual([]);
        expect((await copied.listAll()).map((r) => [r.lastStatus, r.resumeOnStartup])).toEqual([
          ["closed", false],
          ["closed", false],
          ["closed", false],
        ]);
        expect(readPersistedConfig(source).agents?.resumeOnStartup).toBe(true);
        const unchangedSource = new AgentStorage(join(root, "source-records"), createTestLogger());
        expect((await unchangedSource.get("live"))?.lastStatus).toBe("running");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}

test("seeding skips an existing home without reading invalid source config", async () => {
  const root = await mkdtemp(join(tmpdir(), "seed-skip-"));
  try {
    const source = join(root, "source");
    const targetRoot = join(root, "target");
    const target = join(targetRoot, ".dev/paseo-home");
    await mkdir(source, { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(join(source, "config.json"), "invalid JSON");
    await writeFile(join(target, "keep.json"), "{}");
    const repo = fileURLToPath(new URL("../../../../../../", import.meta.url));
    execFileSync(process.execPath, [join(repo, "scripts/seed-worktree-dev-state.mjs")], {
      env: {
        ...process.env,
        PASEO_SOURCE_CHECKOUT_PATH: join(root, "checkout"),
        PASEO_WORKTREE_PATH: targetRoot,
        PASEO_DEV_SEED_HOME: source,
        PASEO_DEV_RESET_HOME: "0",
      },
    });
    expect(await readdir(target)).toEqual(["keep.json"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
