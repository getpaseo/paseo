import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, step, finish } from "../src/dsl.js";
import {
  createWorkflowEngine,
  type WorkflowIntegration,
  type WorkflowIR,
  type WorkflowStore,
} from "../src/index.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";

/** One workflow per wait kind. Each parks in `work` for a minute, then finishes as `woke`. */
const WAITING_WORKFLOWS = {
  sleep: defineWorkflow({
    id: "wait-sleep",
    on: [{ event: "manual.run", next: "work" }],
    steps: { work: step.sleep({ duration: "1m", on: { done: finish.success("woke") } }) },
  }),
  gate: defineWorkflow({
    id: "wait-gate",
    on: [{ event: "manual.run", next: "work" }],
    steps: {
      work: step.gate({
        title: "Go?",
        choices: [{ id: "go", label: "Go" }],
        timeout: "1m",
        on: { go: finish.success() },
        onTimeout: finish.success("woke"),
      }),
    },
  }),
  integration: defineWorkflow({
    id: "wait-integration",
    on: [{ event: "manual.run", next: "work" }],
    steps: {
      work: step.integration("host.wait", {
        timeout: "1m",
        on: { ok: finish.success() },
        onTimeout: finish.success("woke"),
      }),
    },
  }),
  call: defineWorkflow({
    id: "wait-call",
    on: [{ event: "manual.run", next: "work" }],
    steps: {
      work: step.workflow({
        workflow: "wait-callee",
        timeout: "1m",
        onTimeout: finish.success("woke"),
      }),
    },
  }),
  pending: defineWorkflow({
    id: "wait-pending",
    on: [{ event: "manual.run", next: "work" }],
    steps: { work: step.agent({ prompt: "work", on: { ok: finish.success("woke") } }) },
  }),
} satisfies Record<string, WorkflowIR>;

/** Stays unfinished, so its caller keeps waiting. */
const CALLEE = defineWorkflow({
  id: "wait-callee",
  on: [{ event: "workflow.call", next: "work" }],
  steps: { work: step.agent({ prompt: "work", on: { ok: finish.success() } }) },
});

const WAIT_KINDS = Object.keys(WAITING_WORKFLOWS) as (keyof typeof WAITING_WORKFLOWS)[];

const SUSPENDING_INTEGRATION: WorkflowIntegration = {
  id: "host",
  steps: {
    wait: {
      inputSchema: z.object({}),
      outcomes: ["ok"],
      async execute() {
        return { status: "suspended", waitKey: "key" };
      },
    },
  },
};

/** Engines built here share one store, so a second one is the host after a restart. */
function createHost() {
  const clock = createFakeClock();
  const store = createMemoryWorkflowStore();
  const gates = createFakeGateSink();
  const runner = createFakeAgentRunner(() => ({
    status: "pending",
    reason: "offline",
    retryAfterMs: 60_000,
  }));
  const createEngine = (engineStore: WorkflowStore = store) =>
    createWorkflowEngine({
      store: engineStore,
      runner,
      gates,
      integrations: [SUSPENDING_INTEGRATION],
      clock,
      workflows: [...Object.values(WAITING_WORKFLOWS), CALLEE],
    });
  return { clock, store, gates, runner, createEngine };
}

describe("suspending a step", () => {
  it.each(WAIT_KINDS)(
    "keeps the %s timer when the host stops right after the wait is written",
    async (kind) => {
      const { clock, store, runner, createEngine } = createHost();
      let written!: () => void;
      const waitWritten = new Promise<void>((resolve) => {
        written = resolve;
      });
      const stopping: WorkflowStore = {
        ...store,
        async suspendStepAttempt(...args) {
          await store.suspendStepAttempt(...args);
          written();
          return new Promise<never>(() => {});
        },
        async callWorkflow(input) {
          await store.callWorkflow(input);
          written();
          return new Promise<never>(() => {});
        },
        async openGate(input) {
          await store.openGate(input);
          written();
          return new Promise<never>(() => {});
        },
      };

      const started = createEngine(stopping).start({ workflowId: WAITING_WORKFLOWS[kind].id });
      // Surfaces a start that fails before reaching the store, instead of timing out.
      await Promise.race([
        waitWritten,
        started.then(() => expect.fail("start returned before the wait was written")),
      ]);
      runner.setHandler(() => ({ status: "completed" }));
      clock.advance(60_000);
      const { wokenRuns } = await createEngine().tick();

      expect(wokenRuns.map((run) => [run.status, run.terminalReason])).toEqual([
        ["succeeded", "woke"],
      ]);
    },
  );

  const taken = [
    ["cancel", "cancelled"],
    ["pause", "paused"],
  ] as const;

  it.each(
    WAIT_KINDS.flatMap((kind) => taken.map(([action, status]) => ({ kind, action, status }))),
  )(
    "leaves the run $status when $action lands before the $kind wait is written",
    async ({ kind, action, status }) => {
      const { store, gates, createEngine } = createHost();
      const interrupted: WorkflowStore = {
        ...store,
        async suspendStepAttempt(...args) {
          const [run] = await store.listRuns();
          await engine[action](run!.id);
          return store.suspendStepAttempt(...args);
        },
        async callWorkflow(input) {
          await engine[action](input.runId);
          return store.callWorkflow(input);
        },
        async openGate(input) {
          await engine[action](input.runId);
          return store.openGate(input);
        },
      };
      const engine = createEngine(interrupted);

      const run = await engine.start({ workflowId: WAITING_WORKFLOWS[kind].id });

      expect(run.status).toBe(status);
      expect(run.attempts[0]?.status).toBe("cancelled");
      expect(await store.listOpenGates()).toEqual([]);
      expect(gates.opened).toEqual([]);
      expect(await store.listRuns()).toHaveLength(1);
    },
  );

  it("opens no orphan gate when another engine replaced the attempt first", async () => {
    const { store, createEngine } = createHost();
    const other = createEngine();
    const late = createEngine({
      ...store,
      async openGate(input) {
        await other.pause(input.runId);
        await other.resume(input.runId);
        return store.openGate(input);
      },
    });

    const run = await late.start({ workflowId: WAITING_WORKFLOWS.gate.id });

    const open = await store.listOpenGates();
    expect(open.map((gate) => gate.attemptId)).toEqual([run.attempts[1]!.id]);
    expect((await other.resolveGate(open[0]!.id, { choice: "go" })).status).toBe("succeeded");
  });
});

const STARTED_AT = new Date("2026-01-01T00:00:00.000Z");
const PARKED_AT = new Date("2026-01-01T00:00:05.000Z");
const WAIT = { kind: "pending", reason: "offline", wakeAt: PARKED_AT } as const;

async function createRunningAttempt() {
  const store = createMemoryWorkflowStore();
  const accepted = await store.acceptRun({
    workflowId: "wf",
    initialState: "work",
    inputs: {},
    onConflict: { active: "keep", success: "replace" },
    now: STARTED_AT,
  });
  if (accepted.action !== "started") {
    throw new Error(`expected a started run, got ${accepted.action}`);
  }
  const runId = accepted.run.id;
  const attempt = await store.beginStepAttempt({
    runId,
    stepId: "work",
    now: STARTED_AT,
  });
  return { store, runId, attempt };
}

async function createParkedAttempt() {
  const running = await createRunningAttempt();
  await running.store.suspendStepAttempt(running.attempt.id, WAIT, PARKED_AT);
  return running;
}

describe("memory store suspendStepAttempt", () => {
  it("moves the attempt and its run to waiting in one write", async () => {
    const { store, runId, attempt } = await createRunningAttempt();

    const suspended = await store.suspendStepAttempt(attempt.id, WAIT, PARKED_AT);

    expect(suspended).toEqual({ ...attempt, status: "waiting", wait: WAIT });
    const run = await store.loadRun(runId);
    expect(run?.status).toBe("waiting");
    expect(run?.currentState).toBe("work");
    expect(run?.updatedAt).toEqual(PARKED_AT);
    expect(await store.findExpiredWaits(PARKED_AT)).toEqual([
      { runId, attemptId: attempt.id, stepId: "work", wait: WAIT },
    ]);
  });

  it.each([
    {
      status: "paused",
      leave: (store: WorkflowStore, runId: string, now: Date) => store.pauseRun(runId, now),
    },
    {
      status: "cancelled",
      leave: (store: WorkflowStore, runId: string, now: Date) =>
        store.cancelRun({ runId, reason: "cancelled", now }),
    },
  ] as const)("changes nothing when the run is $status", async ({ leave }) => {
    const { store, runId, attempt } = await createRunningAttempt();
    await leave(store, runId, STARTED_AT);
    const before = await store.loadRun(runId);

    expect(await store.suspendStepAttempt(attempt.id, WAIT, PARKED_AT)).toBeUndefined();
    expect(await store.loadRun(runId)).toEqual(before);
  });

  it("refuses an attempt that is not running", async () => {
    const { store, runId, attempt } = await createRunningAttempt();
    const settled = await store.settleStepAttempt({
      runId,
      attemptId: attempt.id,
      attempt: { status: "cancelled" },
      next: { kind: "none" },
      now: STARTED_AT,
    });

    expect(await store.suspendStepAttempt(attempt.id, WAIT, PARKED_AT)).toBeUndefined();
    expect(await store.suspendStepAttempt("att_missing", WAIT, PARKED_AT)).toBeUndefined();
    expect(await store.loadRun(runId)).toEqual(settled?.run);
  });
});

describe("memory store openGate", () => {
  it("opens the gate and suspends the attempt in one atomic write", async () => {
    const { store, runId, attempt } = await createRunningAttempt();
    const gate = await store.openGate({
      runId,
      workflowId: "wf",
      stepId: "work",
      attemptId: attempt.id,
      title: "Go?",
      choices: [{ id: "go", label: "Go" }],
      openedAt: STARTED_AT,
      expiresAt: PARKED_AT,
    });

    expect(gate).toMatchObject({ status: "open", runId, attemptId: attempt.id });
    expect(await store.listOpenGates({ runId })).toEqual([gate]);
    const run = await store.loadRun(runId);
    expect(run?.status).toBe("waiting");
    expect(run?.attempts[0]).toMatchObject({
      status: "waiting",
      wait: { kind: "gate", gateId: gate!.id, wakeAt: PARKED_AT },
    });
    expect(
      await store.openGate({
        runId,
        workflowId: "wf",
        stepId: "work",
        attemptId: attempt.id,
        title: "Again?",
        choices: [{ id: "go", label: "Go" }],
        openedAt: STARTED_AT,
      }),
    ).toBeUndefined();
    expect(await store.listOpenGates({ runId })).toEqual([gate]);
  });

  it("refuses opening a gate on a paused run with zero orphan gates", async () => {
    const { store, runId, attempt } = await createRunningAttempt();
    await store.pauseRun(runId, STARTED_AT);

    expect(
      await store.openGate({
        runId,
        workflowId: "wf",
        stepId: "work",
        attemptId: attempt.id,
        title: "Go?",
        choices: [{ id: "go", label: "Go" }],
        openedAt: STARTED_AT,
      }),
    ).toBeUndefined();
    expect(await store.listOpenGates({ runId })).toEqual([]);
  });
});

describe("memory store resumeStepAttempt", () => {
  it("moves a waiting attempt back to running and drops its wait", async () => {
    const { store, runId, attempt } = await createParkedAttempt();

    const resumed = await store.resumeStepAttempt(attempt.id);

    expect(resumed).toEqual(attempt);
    expect(await store.listSuspendedWaits()).toEqual([]);
    expect(await store.findExpiredWaits(PARKED_AT)).toEqual([]);
    const run = await store.loadRun(runId);
    expect(run?.status).toBe("running");
    expect(run?.attempts).toEqual([attempt]);
    expect(run?.loopCounts).toEqual({ work: 1 });
  });

  it("lets only one of two concurrent callers claim the attempt", async () => {
    const { store, attempt } = await createParkedAttempt();

    const claims = await Promise.all([
      store.resumeStepAttempt(attempt.id),
      store.resumeStepAttempt(attempt.id),
    ]);

    expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
  });

  it("claims a waiting attempt on a run that is already running", async () => {
    const { store, runId, attempt } = await createParkedAttempt();
    await store.transitionState({
      runId,
      expectedStatus: ["waiting"],
      next: { kind: "continue", stateId: "work" },
      now: PARKED_AT,
    });

    expect(await store.resumeStepAttempt(attempt.id)).toEqual(attempt);
  });

  it("changes nothing when the run is paused", async () => {
    const { store, runId, attempt } = await createParkedAttempt();
    await store.pauseRun(runId, PARKED_AT);

    expect(await store.resumeStepAttempt(attempt.id)).toBeUndefined();
    const run = await store.loadRun(runId);
    expect(run?.status).toBe("paused");
    expect(run?.attempts[0]?.status).toBe("waiting");
  });

  it("changes nothing when the run is cancelled", async () => {
    const { store, runId, attempt } = await createParkedAttempt();
    await store.cancelRun({ runId, reason: "cancelled", now: PARKED_AT });

    expect(await store.resumeStepAttempt(attempt.id)).toBeUndefined();
    const run = await store.loadRun(runId);
    expect(run?.status).toBe("cancelled");
    expect(run?.attempts[0]?.status).toBe("cancelled");
  });

  it("refuses an attempt that is not waiting", async () => {
    const { store, runId, attempt } = await createParkedAttempt();
    await store.settleStepAttempt({
      runId,
      attemptId: attempt.id,
      attempt: { status: "cancelled" },
      next: { kind: "none" },
      now: PARKED_AT,
    });

    expect(await store.resumeStepAttempt(attempt.id)).toBeUndefined();
    expect(await store.resumeStepAttempt("att_missing")).toBeUndefined();
    expect((await store.loadRun(runId))?.attempts[0]?.status).toBe("cancelled");
  });
});
