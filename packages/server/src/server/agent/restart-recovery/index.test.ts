import { expect, onTestFinished, test, vi } from "vitest";
import { mkdtemp, rm, mkdir, writeFile, readdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { agentStorageSchema, parseStoredAgentRecord } from "../agent-storage.js";
import { openDaemonDatabase } from "../../database/index.js";
import type { ManagedAgent } from "../agent-manager.js";
import { createManagedAgent } from "../test-utils/managed-agent.js";
import {
  TestAgentStorage as AgentStorage,
  readAllTestAgentRecords,
  withHomeAgentStorage,
} from "../../test-utils/agent-storage.js";
import { buildArchivedAgentRecord } from "../agent-archive.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createTestAgentMessages } from "../../test-utils/agent-messages.js";
import { createMemoryAgentMessageQueueStore } from "../agent-messages/index.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { gate } from "../../test-utils/gate.js";
import { ensureAgentLoaded } from "../agent-loading.js";
import { AgentManager } from "../agent-manager.js";
import { sendPromptToAgent } from "../agent-prompt.js";
import {
  archiveAgentCommand,
  cancelAgentRunCommand,
  closeAgentCommand,
} from "../lifecycle-command.js";
import { readPersistedConfig } from "../../persisted-config.js";
import { createRestartRecovery, createResumeDispatch } from "./index.js";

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

test("agents whose process still runs are taken over, and only the others are told to resume", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  try {
    const storage = new AgentStorage(root, createTestLogger());
    for (const extra of [
      { id: "working" },
      { id: "ended" },
      { id: "failing" },
      { id: "background", lastStatus: "idle" },
      { id: "archived", archivedAt: "today" },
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
    const dispatched: string[] = [];
    const takenOver: string[] = [];
    const discarded: string[] = [];
    const failures: string[] = [];
    const recovery = createRestartRecovery({
      storage,
      processes: {
        agentIds: () => ["working", "failing", "background", "archived", "unknown"],
        takeOver: async (id) => {
          if (id === "failing") throw new Error("unavailable");
          takenOver.push(id);
          return true;
        },
        discard: async (id) => {
          discarded.push(id);
        },
      },
      settings: () => ({ enabled: true, prompt: "Resume working." }),
      eligible: async () => true,
      dispatch: async (id) => {
        dispatched.push(id);
      },
      report: (id) => failures.push(id),
    });
    await recovery.prepareStartup();
    recovery.resumePending();
    const running = new AbortController().signal;
    for (const id of ["working", "ended", "failing", "background"]) {
      await recovery.waitForResume(id, running);
    }

    expect(takenOver.sort()).toEqual(["background", "working"]);
    expect(dispatched.sort()).toEqual(["ended", "failing"]);
    expect(discarded.sort()).toEqual(["archived", "failing", "unknown"]);
    expect(failures).toEqual(["failing"]);
    expect((await storage.listAll()).some((record) => record.resumeOnStartup)).toBe(false);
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
    expect(
      (await readAllTestAgentRecords(storage)).every((record) => !record.resumeOnStartup),
    ).toBe(true);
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
    expect(written.sort()).toEqual(["initializing", "running"]);
    expect((await storage.get("running"))?.lastStatus).toBe("closed");
    expect((await storage.get("running"))?.resumeOnStartup).toBe(true);
    expect((await storage.get("initializing"))?.lastStatus).toBe("closed");
    expect((await storage.get("pending-closed"))?.resumeOnStartup).toBe(true);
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

/** A store holding one "running" record per id, as a daemon leaves them behind. */
async function seedRunningAgents(ids: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const storage = new AgentStorage(root, createTestLogger());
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
  const waiters: Array<{ count: number; resolve(): void }> = [];
  let peak = 0;
  return {
    started,
    peak: () => peak,
    /** Forget earlier overlap, so the peak covers only what follows. */
    resetPeak() {
      peak = inFlight.size;
    },
    /** Resolves once this many dispatches have started. */
    waitForStarted(count: number): Promise<void> {
      if (started.length >= count) return Promise.resolve();
      return new Promise((resolve) => waiters.push({ count, resolve }));
    },
    dispatch(agentId: string): Promise<void> {
      started.push(agentId);
      const held = new Promise<void>((resolve) => {
        inFlight.set(agentId, () => {
          inFlight.delete(agentId);
          resolve();
        });
      });
      peak = Math.max(peak, inFlight.size);
      for (const waiter of waiters) {
        if (started.length >= waiter.count) waiter.resolve();
      }
      return held;
    },
    finish(agentId: string) {
      inFlight.get(agentId)!();
    },
    finishAll() {
      for (const finish of inFlight.values()) finish();
    },
  };
}

/** A caller waiting on a resume that must not have settled by the time it gives up. */
function waitingCaller(recovery: ReturnType<typeof createRecovery>, agentId: string) {
  const caller = new AbortController();
  const waiting = recovery.waitForResume(agentId, caller.signal);
  void waiting.catch(() => undefined);
  return {
    async expectStillWaiting() {
      caller.abort(new Error("still waiting"));
      // A settled resume would win the race against the abort and resolve.
      await expect(waiting).rejects.toThrow("still waiting");
    },
  };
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
    await held.waitForStarted(finished + wave);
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
  const second = waitingCaller(recovery, "second");
  await held.waitForStarted(1);

  recovery.close();

  expect(vi.getTimerCount()).toBe(0);
  held.finish("first");
  await recovery.waitForResume("first", signal);
  expect(held.started).toEqual(["first"]);
  await second.expectStillWaiting();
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
  const early = waitingCaller(recovery, "agent-0");
  await held.waitForStarted(4);

  await vi.advanceTimersByTimeAsync(1_000);
  await held.waitForStarted(8);
  await early.expectStillWaiting();

  // The four stuck dispatches finally settle. Their slots are already in use, so from here on
  // no more than four of the others are ever in flight.
  for (const id of ids.slice(0, 4)) held.finish(id);
  await stuck;
  held.resetPeak();
  for (let index = 4; index < 8; index++) {
    held.finish(ids[index]!);
    await held.waitForStarted(index + 5);
  }

  expect(held.peak()).toBe(4);
  recovery.close();
});

test("requests that arrive after shutdown began leave queued resumes for the next start", async () => {
  const storage = await seedRunningAgents(["first", "second", "third"]);
  const held = heldDispatches();
  const recovery = createRecovery(storage, held.dispatch, { concurrency: 1 });
  await recovery.prepareStartup();
  recovery.resumePending();
  const second = waitingCaller(recovery, "second");
  const third = waitingCaller(recovery, "third");

  recovery.close();

  expect(recovery.cancelPending("second")).toBeNull();
  expect(recovery.supersedePending("third")).toBe(false);
  await second.expectStillWaiting();
  await third.expectStillWaiting();
  expect((await storage.get("second"))?.resumeOnStartup).toBe(true);
});

test("a daemon that is already closing starts no resumes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const storage = await seedRunningAgents(["first"]);
  const held = heldDispatches();
  const recovery = createRecovery(storage, held.dispatch);
  await recovery.prepareStartup();

  recovery.close();
  recovery.resumePending();
  await waitingCaller(recovery, "first").expectStillWaiting();

  expect(held.started).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
  expect((await storage.get("first"))?.resumeOnStartup).toBe(true);
});

test("stopping a queued agent twice waits for one write that keeps a change in flight", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const clear = gate();
  const storage = new AgentStorage(root, createTestLogger());
  await storage.upsert(
    parseStoredAgentRecord({
      id: "agent",
      lastStatus: "running",
      provider: "codex",
      cwd: root,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  const recovery = createRecovery(storage, heldDispatches().dispatch);
  await recovery.prepareStartup();
  // Queue the real write at once, then report it stored only when the test says so.
  const clearResume = storage.clearResumeOnStartup.bind(storage);
  let clears = 0;
  storage.clearResumeOnStartup = async (agentId) => {
    clears += 1;
    await Promise.all([clearResume(agentId), clear.pass()]);
  };
  const renamed = storage.setTitle("agent", "Renamed");

  const first = recovery.cancelPending("agent");
  const again = recovery.cancelPending("agent");
  let stored = false;
  void again?.persisted.then(() => {
    stored = true;
    return undefined;
  });
  await clear.entered;
  await renamed;

  expect([first?.dropped, again?.dropped]).toEqual([true, false]);
  expect(clears).toBe(1);
  expect(stored).toBe(false);
  clear.release();
  await Promise.all([renamed, first?.persisted, again?.persisted]);
  expect(await storage.get("agent")).toMatchObject({ title: "Renamed", resumeOnStartup: false });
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
  await held.waitForStarted(1);
  held.finish("first");
  await held.waitForStarted(2);
  expect(held.started).toEqual(["first", "second"]);
  held.finish("second");
});

test("rejects a slot lease a timer cannot honour", async () => {
  const storage = await seedRunningAgents([]);
  expect(() => createRecovery(storage, async () => {}, { slotLeaseMs: 0 })).toThrow(RangeError);
  expect(() => createRecovery(storage, async () => {}, { slotLeaseMs: 0.5 })).toThrow(RangeError);
  expect(() => createRecovery(storage, async () => {}, { slotLeaseMs: Infinity })).toThrow(
    RangeError,
  );
  expect(() => createRecovery(storage, async () => {}, { concurrency: 0 })).toThrow();
});

/**
 * A restarted daemon with two interrupted agents and one resume slot, recovered the way the
 * daemon does it. "blocker" holds the slot so "queued" is still waiting.
 * `restoredMessage` is one "queued" had not received when the daemon stopped. `schedule` replaces
 * the message queue's timers.
 */
async function restartWithQueuedAgent(
  options: {
    restoredMessage?: string;
    schedule?: Parameters<typeof createTestAgentMessages>[0]["schedule"];
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(join(root, "agents"), logger);
  const previous = new AgentManager({
    clients: createTestAgentClients(),
    registry: agentStorage,
    logger,
  });
  // The provider only learns an agent's directory, so each agent gets its own.
  const createIn = async (name: string) => {
    const cwd = join(root, name);
    await mkdir(cwd);
    return previous.createAgent({ provider: "codex", cwd }, undefined, {
      workspaceId: undefined,
    });
  };
  const blocker = await createIn("blocker");
  const queued = await createIn("queued");
  for (const id of [blocker.id, queued.id]) {
    await previous.closeAgent(id);
    await agentStorage.upsert({ ...(await agentStorage.get(id))!, lastStatus: "running" });
  }

  // The agents whose provider was actually given the resume prompt.
  const resumed: string[] = [];
  const agentManager = new AgentManager({
    clients: createTestAgentClients({
      onStartTurn: (prompt, config) => {
        if (prompt === "Refuse this") throw new Error("provider refused the turn");
        if (prompt !== "Resume working.") return;
        resumed.push(config.cwd === blocker.cwd ? blocker.id : queued.id);
      },
    }),
    registry: agentStorage,
    logger,
  });
  const store = createMemoryAgentMessageQueueStore();
  if (options.restoredMessage) {
    await store.enqueue({
      id: "restored",
      recipientId: queued.id,
      enqueuedAt: new Date().toISOString(),
      text: options.restoredMessage,
      attachments: [],
      source: null,
      unarchive: true,
      clearPendingPermissions: false,
      urgency: null,
      held: false,
    });
  }
  const agentMessages = createTestAgentMessages({
    agentManager,
    agentStorage,
    logger,
    store,
    schedule: options.schedule,
  });
  let holding = false;
  const blockerHeld = gate();
  // Assembled as the daemon assembles it.
  const recovery = createRestartRecovery({
    storage: agentStorage,
    dispatch: createResumeDispatch({
      agentManager,
      agentStorage,
      agentMessages: () => agentMessages,
      logger,
    }),
    report: (agentId, error) => logger.error({ agentId, err: error }, "Resume failed"),
    settings: () => ({ enabled: true, prompt: "Resume working." }),
    eligible: async ({ id }) => {
      // Only the resume itself waits; shutdown asks about eligibility again.
      if (holding && id === blocker.id) {
        holding = false;
        await blockerHeld.pass();
      }
      return true;
    },
    concurrency: 1,
  });
  agentManager.setPendingResumes(recovery);
  onTestFinished(async () => {
    blockerHeld.release();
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
  holding = true;
  recovery.resumePending();
  await blockerHeld.entered;
  const signal = new AbortController().signal;
  await agentMessages.start({
    waitForResume: (id) => recovery.waitForResume(id, signal),
  });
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
    releaseBlocker: blockerHeld.release,
    signal,
    load,
    blockerId: blocker.id,
    queuedId: queued.id,
    dependencies: { agentManager, agentStorage, logger },
    /** Run both resumes to the end of whatever turn they leave behind. */
    async drain() {
      blockerHeld.release();
      for (const id of [blocker.id, queued.id]) {
        await recovery.waitForResume(id, signal);
        if (agentManager.getAgent(id)) {
          await agentManager.waitForAgentEvent(id, { waitForActive: true });
        }
      }
    },
  };
}

test("opening a queued agent does not lose its resume", async () => {
  const daemon = await restartWithQueuedAgent();

  await daemon.load();
  // Opening ran no turn, so a crash now still owes the resume.
  expect((await daemon.agentStorage.get(daemon.queuedId))?.resumeOnStartup).toBe(true);
  await daemon.drain();

  expect(daemon.resumed.sort()).toEqual([daemon.blockerId, daemon.queuedId].sort());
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

test("Send now takes a queued agent over and releases what it had queued", async () => {
  const daemon = await restartWithQueuedAgent({ restoredMessage: "Report from before" });

  const result = await daemon.agentMessages.promote(daemon.queuedId, "restored", "interrupt");

  expect(result.status).toBe("promoted");
  if (result.status !== "promoted") return;
  expect(await result.dispatched).toEqual(["restored"]);
  await daemon.drain();
  expect(daemon.resumed).toEqual([daemon.blockerId]);
});

test("an urgent message to a queued agent is sent, not held for the replaced resume", async () => {
  const daemon = await restartWithQueuedAgent({ restoredMessage: "Report from before" });

  const receipt = await daemon.agentMessages.enqueue({
    recipientId: daemon.queuedId,
    text: "Do this now",
    activeTurnBehavior: "interrupt",
  });

  expect(receipt.status).toBe("dispatched");
  await daemon.drain();
  expect(daemon.resumed).toEqual([daemon.blockerId]);
});

test.each([
  {
    action: "archive",
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      archiveAgentCommand(daemon.dependencies, daemon.queuedId),
  },
  {
    action: "archiving a stored record",
    act: (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) =>
      daemon.agentManager.archiveSnapshot(daemon.queuedId, new Date().toISOString()),
  },
  {
    action: "archiving the record of an opened agent",
    act: async (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) => {
      await daemon.load();
      await daemon.agentManager.archiveSnapshot(daemon.queuedId, new Date().toISOString());
    },
  },
])("$action counts a queued resume as unfinished work", async ({ act }) => {
  const daemon = await restartWithQueuedAgent();
  const archivedWhileActive: boolean[] = [];
  daemon.agentManager.setAgentArchivedCallback((_agentId, context) => {
    archivedWhileActive.push(context?.wasActive === true);
  });

  await act(daemon);

  expect(archivedWhileActive).toEqual([true]);
  await daemon.drain();
});

test("overlapping stops of a queued agent announce one stop", async () => {
  const daemon = await restartWithQueuedAgent();

  await Promise.all([
    daemon.agentManager.stopPendingResume(daemon.queuedId),
    daemon.agentManager.stopPendingResume(daemon.queuedId),
  ]);

  expect(daemon.stopped).toEqual([daemon.queuedId]);
  await daemon.drain();
});

test("a queued message stays the replacement across a restart before it is sent", async () => {
  // The quiet window never closes, so the daemon stops before sending the message.
  const daemon = await restartWithQueuedAgent({ schedule: () => () => undefined });
  await daemon.agentMessages.enqueue({
    recipientId: daemon.queuedId,
    text: "Do something else",
    source: { kind: "agent-message", agentId: daemon.blockerId },
  });
  expect((await daemon.agentMessages.list(daemon.queuedId)).items).toMatchObject([
    { text: "Do something else" },
  ]);

  daemon.recovery.close();
  await daemon.agentMessages.close();
  await daemon.recovery.captureRunningAgents();

  expect(await daemon.agentStorage.get(daemon.queuedId)).toMatchObject({ resumeOnStartup: false });
});

test.each([
  {
    prompt: "a turn the provider refuses",
    act: async (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) => {
      const result = await sendPromptToAgent({
        ...daemon.dependencies,
        agentMessages: daemon.agentMessages,
        agentId: daemon.queuedId,
        prompt: "Refuse this",
      });
      if (result.disposition !== "turn_started") throw new Error("Expected a turn");
      await expect(result.started).rejects.toThrow("provider refused the turn");
    },
  },
  {
    prompt: "a slash command",
    act: async (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) => {
      await sendPromptToAgent({
        ...daemon.dependencies,
        agentMessages: daemon.agentMessages,
        agentId: daemon.queuedId,
        prompt: "/status",
      });
      await daemon.agentManager.waitForAgentEvent(daemon.queuedId, { waitForActive: true });
    },
  },
  {
    prompt: "a queued slash command",
    act: async (daemon: Awaited<ReturnType<typeof restartWithQueuedAgent>>) => {
      const receipt = await daemon.agentMessages.enqueue({
        recipientId: daemon.queuedId,
        text: "/status",
      });
      await receipt.dispatched;
      await daemon.agentManager.waitForAgentEvent(daemon.queuedId, { waitForActive: true });
    },
  },
])("$prompt keeps the queued resume", async ({ act }) => {
  const daemon = await restartWithQueuedAgent();

  await act(daemon);
  await daemon.drain();

  expect(daemon.resumed.sort()).toEqual([daemon.blockerId, daemon.queuedId].sort());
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

  expect(daemon.resumed.sort()).toEqual([daemon.blockerId, daemon.queuedId].sort());
});

test("a resume leaves a turn the daemon started meanwhile running", async () => {
  const daemon = await restartWithQueuedAgent();
  // The notice's turn asks for permission, so it stays running until the test ends.
  const notice = await daemon.agentMessages.enqueue({
    recipientId: daemon.queuedId,
    text: 'A child finished, now run printf "ok" > permission.txt',
    source: { kind: "agent-notification", agentId: daemon.blockerId, event: "finished" },
    activeTurnBehavior: "interrupt",
  });
  await notice.dispatched;
  const waiting = await daemon.agentManager.waitForAgentEvent(daemon.queuedId, {
    waitForActive: true,
  });
  expect(waiting.permission).not.toBeNull();

  await daemon.drain();

  expect(daemon.resumed).toEqual([daemon.blockerId]);
  expect(daemon.agentManager.hasInFlightRun(daemon.queuedId)).toBe(true);
});

test("opening an agent that waits for its resume keeps the intent for another crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
  const storage = new AgentStorage(join(root, "agents"), createTestLogger());
  const restarted = new AgentStorage(join(root, "agents"), createTestLogger());
  try {
    const record = parseStoredAgentRecord({
      id: "waiting",
      lastStatus: "running",
      provider: "codex",
      cwd: root,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await storage.upsert(record);
    const settings = () => ({ enabled: true, prompt: "Resume working." });
    const dependencies = { settings, eligible: async () => true, report: () => {} };
    await createRestartRecovery({
      ...dependencies,
      storage,
      dispatch: async () => {},
    }).prepareStartup();

    // Opening a stored agent saves it as initializing, then idle. No turn ran.
    for (const lifecycle of ["initializing", "idle"] as const) {
      await storage.applySnapshot(openedAgent({ id: "waiting", cwd: root, lifecycle }));
    }

    const dispatched: string[] = [];
    const recovery = createRestartRecovery({
      ...dependencies,
      storage: restarted,
      dispatch: async (id) => {
        dispatched.push(id);
      },
    });
    await recovery.prepareStartup();
    recovery.resumePending();
    await recovery.waitForResume("waiting", new AbortController().signal);
    expect(dispatched).toEqual(["waiting"]);

    // A turn that finishes owes no resume.
    const running = { id: "waiting", cwd: root, lifecycle: "running" as const };
    await restarted.applySnapshot(openedAgent(running));
    await restarted.upsert({ ...(await restarted.get("waiting"))!, resumeOnStartup: true });
    await restarted.applySnapshot(openedAgent({ ...running, lifecycle: "idle" }));
    expect((await restarted.get("waiting"))?.resumeOnStartup).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function openedAgent(input: {
  id: string;
  cwd: string;
  lifecycle: "initializing" | "idle" | "running";
}): ManagedAgent {
  return createManagedAgent({ provider: "codex", ...input });
}

test("archiving an agent drops its pending resume", () => {
  const record = parseStoredAgentRecord({
    id: "waiting",
    provider: "codex",
    cwd: "/repo",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    resumeOnStartup: true,
  });
  const archivedAt = "2026-01-02T00:00:00.000Z";
  expect(
    buildArchivedAgentRecord(record, { archivedAt, updatedAt: archivedAt }).resumeOnStartup,
  ).toBe(false);
});

const bashAvailable =
  process.platform !== "win32" &&
  spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0;
for (const seeder of ["setup", "shell", "setup-bom"] as const) {
  test.skipIf(seeder === "shell" && !bashAvailable)(
    `${seeder} seed never dispatches copied running or pending agents and excludes automation`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "inert-seed-"));
      const source = join(root, "source");
      await mkdir(source, { recursive: true });
      const database = openDaemonDatabase({
        path: join(source, "paseo.db"),
        modules: [agentStorageSchema],
        logger: createTestLogger(),
      });
      try {
        const targetRoot = join(root, "target");
        const target = join(targetRoot, ".dev/paseo-home");
        const storage = new AgentStorage(join(source, "agents"), createTestLogger(), { database });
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
        for (const record of await readAllTestAgentRecords(copied))
          await recovery.waitForResume(record.id, new AbortController().signal);
        expect(dispatched).toEqual([]);
        expect(
          (await readAllTestAgentRecords(copied)).map((r) => [r.lastStatus, r.resumeOnStartup]),
        ).toEqual([
          ["closed", false],
          ["closed", false],
          ["closed", false],
        ]);
        expect(readPersistedConfig(source).agents?.resumeOnStartup).toBe(true);
        const untouched = await withHomeAgentStorage(source, (reopened) => reopened.get("live"));
        expect(untouched?.lastStatus).toBe("running");
      } finally {
        database.close();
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
