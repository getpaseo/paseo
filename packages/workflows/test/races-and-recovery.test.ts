import { describe, expect, it } from "vitest";
import {
  createWorkflowEngine,
  type CompleteStepAttemptInput,
  type IntegrationStepEventResult,
  type WorkflowIntegration,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "../src/index.js";
import { createFakeAgentRunner, createMemoryWorkflowStore } from "../src/testing.js";
import { caller, createHost, event, interleave, review } from "./call-host.js";
import { createLeaseRecorder } from "./lease-recorder.js";
import { leaveRunning } from "./leave-running.js";

const keyed = `
id: keyed
key: shared
on_conflict: replace
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, auth: { gh: {} }, on: { ok: success } }
`;

const twoSteps = `
id: two
on: [{ event: manual.run, next: first }]
states:
  first: { kind: agent, prompt: first, on: { ok: second }, on_error: recover }
  second: { kind: agent, prompt: second, on: { ok: third } }
  third: { kind: agent, prompt: third, on: { ok: success } }
  recover: { kind: agent, prompt: recover, on: { ok: success } }
`;

const flaky = `
id: flaky
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, retry: { max: 1, backoff: 10m }, on: { ok: success } }
`;

const authenticated = `
id: authenticated
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, auth: { gh: {} }, on: { ok: success } }
`;

const gated = `
id: gated
on: [{ event: manual.run, next: approve }]
states:
  approve:
    kind: gate
    title: Approve?
    timeout: 1m
    choices: [{ id: yes, label: Yes }]
    on: { yes: cool_down }
    on_timeout: { finish: failed, reason: nobody_answered }
  cool_down: { kind: sleep, duration: 10m, on: { done: success } }
`;

const listener = `
id: listener
on: [{ event: manual.run, next: wait }, { event: ci.done, next: wait }]
states:
  wait: { kind: ci.wait, timeout: 5m, on: { passed: work }, on_timeout: skipped }
  work: { kind: agent, prompt: work, on: { ok: success } }
`;

/** Waits for a `ci.done` event, which passes it. */
function createCi(onEvent?: () => Promise<void>): WorkflowIntegration {
  return {
    id: "ci",
    steps: {
      wait: {
        inputSchema: { type: "object" },
        outcomes: ["passed"],
        async execute() {
          return { status: "suspended", waitKey: "ci" };
        },
        async onEvent(incoming): Promise<IntegrationStepEventResult> {
          await onEvent?.();
          return incoming.type === "ci.done"
            ? { status: "completed", outcome: "passed" }
            : { status: "still_waiting" };
        },
      },
    },
  };
}

const attemptsOf = (run: { attempts: readonly { stepId: string; status: string }[] }) =>
  run.attempts.map(({ stepId, status }) => [stepId, status]);

const isCompletion = (input: unknown) => (input as CompleteStepAttemptInput).status === "completed";

describe("delivering an event", () => {
  it("resumes the waits on it and starts nothing", async () => {
    const host = createHost([listener], { engine: { integrations: [createCi()] } });
    const run = await host.engine.start({ workflowId: "listener" });

    const resumed = await host.engine.deliverEvent(event("ci.done", {}));

    expect(resumed.map((item) => item.id)).toEqual([run.id]);
    expect(await host.runsOf("listener")).toHaveLength(1);
    expect(await host.load(run.id)).toMatchObject({ status: "running", currentState: "work" });
  });

  it("starts a triggered workflow only through ingest", async () => {
    const host = createHost([listener], { engine: { integrations: [createCi()] } });

    expect(await host.engine.deliverEvent(event("ci.done", {}))).toEqual([]);
    expect(await host.runsOf("listener")).toEqual([]);

    await host.engine.ingest(event("ci.done", {}));
    expect(await host.runsOf("listener")).toHaveLength(1);
  });

  it("lets a resumed run call an enabled workflow", async () => {
    const waiting = `
id: waiting
on: [{ event: manual.run, next: wait }]
states:
  wait: { kind: ci.wait, on: { passed: call_review } }
  call_review: { kind: workflow, workflow: review, inputs: { pr: "1" }, on: { approved: success } }
`;
    const host = createHost([waiting, review], { engine: { integrations: [createCi()] } });
    await host.engine.start({ workflowId: "waiting" });

    await host.engine.deliverEvent(event("ci.done", {}));

    expect(await host.runsOf("review")).toHaveLength(1);
  });

  it("leaves a run alone when its wait expired before the event was applied", async () => {
    const memory = interleave(createMemoryWorkflowStore(), "completeStepAttempt");
    const host = createHost([listener], {
      store: memory.store,
      engine: { integrations: [createCi()] },
    });
    const run = await host.engine.start({ workflowId: "listener" });
    host.clock.advance(5 * 60_000);
    memory.arm(async () => {
      await host.engine.tick();
    }, isCompletion);

    expect(await host.engine.deliverEvent(event("ci.done", {}))).toEqual([]);

    expect(await host.load(run.id)).toMatchObject({ status: "skipped" });
    expect(host.runner.requests).toEqual([]);
  });
});

describe("releasing a replaced run", () => {
  const online = async (): Promise<void> => {};
  const offline = async (): Promise<void> => {
    throw new Error("daemon offline");
  };

  function createReplaceHost(workflow = keyed) {
    const leases = createLeaseRecorder();
    const runner = createFakeAgentRunner((request) => ({
      status: "running",
      executionId: request.executionId,
    }));
    const stops: string[] = [];
    const daemon = { answer: online };
    const unreliable = {
      ...runner,
      async cancel(executionId: string) {
        stops.push(executionId);
        await daemon.answer();
      },
    };
    const gh = { id: "gh", auth: leases.auth("gh") };
    const host = createHost([workflow], { engine: { runner: unreliable, integrations: [gh] } });
    return { ...host, runner, leases, stops, daemon, gh };
  }

  it("revokes its leases and starts the replacement when its agent cannot be stopped", async () => {
    const host = createReplaceHost();
    await host.engine.start({ workflowId: "keyed" });
    host.daemon.answer = offline;

    const replacement = await host.engine.start({ workflowId: "keyed" });

    expect(replacement.status).toBe("running");
    expect(host.leases.revoked).toEqual(["gh_lease_1"]);
    expect(host.runner.requests).toHaveLength(2);
  });

  it("gives its place to the next run in line when its agent cannot be stopped", async () => {
    const limited = `
id: limited
inputs: { pr: { type: string } }
key: "pr:\${{ inputs.pr }}"
on_conflict: replace
on: [{ event: manual.run, next: work }]
states:
  work: { kind: agent, prompt: work, concurrency: 1, on: { ok: success } }
`;
    const host = createReplaceHost(limited);
    await host.engine.start({ workflowId: "limited", inputs: { pr: "1" } });
    const next = await host.engine.start({ workflowId: "limited", inputs: { pr: "2" } });
    expect(next.status).toBe("waiting");
    host.daemon.answer = offline;

    await host.engine.start({ workflowId: "limited", inputs: { pr: "1" } });

    expect((await host.load(next.id)).status).toBe("running");
  });

  it("stops the agent when cancel is repeated, even if its workflow is not registered", async () => {
    const host = createReplaceHost();
    const first = await host.engine.start({ workflowId: "keyed" });
    host.daemon.answer = offline;
    await host.engine.start({ workflowId: "keyed" });
    const before = host.stops.length;
    host.daemon.answer = online;
    const cleaner = createWorkflowEngine({
      store: host.store,
      runner: { ...host.runner, cancel: async (id) => void host.stops.push(id) },
      gates: host.gates,
      clock: host.clock,
      integrations: [host.gh],
      workflows: [],
    });

    const cancelled = await cleaner.cancel(first.id);

    expect(host.stops.slice(before)).toEqual([first.attempts[0]!.executionId]);
    expect(cancelled.terminalReason).toBe("superseded_by_new_run");
  });

  it("returns the replaced run as cancelled, and the executions it cut short", async () => {
    const store = createMemoryWorkflowStore();
    const now = new Date("2026-01-01T00:00:00Z");
    const start = {
      workflowId: "w",
      initialState: "work",
      key: "k",
      inputs: {},
      onConflict: { active: "replace", success: "replace" },
      now,
    } as const;
    const { run } = await store.acceptRun(start);
    const attempt = await store.beginStepAttempt({ runId: run.id, stepId: "work", now });

    const replaced = await store.acceptRun(start);

    expect(replaced).toMatchObject({
      action: "replaced",
      cancelledRun: {
        id: run.id,
        status: "cancelled",
        attempts: [{ id: attempt.id, status: "cancelled" }],
      },
      cancelledExecutions: [attempt.executionId],
    });
  });
});

describe("settling an attempt that already ended", () => {
  it("resolves to undefined from the store, changing nothing", async () => {
    const host = createHost([twoSteps]);
    const run = await host.engine.start({ workflowId: "two" });
    const attempt = run.attempts[0]!;
    await host.report(run.id, "ok");
    const before = await host.load(run.id);

    const again = await host.store.completeStepAttempt({
      runId: run.id,
      attemptId: attempt.id,
      status: "completed",
      outcome: "ok",
      now: host.clock.now(),
    });

    expect(again).toBeUndefined();
    expect(await host.load(run.id)).toEqual(before);
  });

  it.each([{ outcome: "ok" }, { error: "boom" }])(
    "keeps the attempt a resume started when the old one reports %o",
    async (result) => {
      const memory = interleave(createMemoryWorkflowStore(), "completeStepAttempt");
      const host = createHost([twoSteps], { store: memory.store });
      const run = await host.engine.start({ workflowId: "two" });
      memory.arm(async () => {
        await host.engine.pause(run.id);
        await host.engine.resume(run.id);
      });

      await host.engine.completeAgentStep({
        runId: run.id,
        executionId: host.runner.requests[0]!.executionId,
        ...result,
      });

      const final = await host.load(run.id);
      expect(final.currentState).toBe("first");
      expect(attemptsOf(final)).toEqual([
        ["first", "cancelled"],
        ["first", "running"],
      ]);
    },
  );

  it("does not rewind a run when a duplicate report lands late", async () => {
    const memory = interleave(createMemoryWorkflowStore(), "completeStepAttempt");
    const host = createHost([twoSteps], { store: memory.store });
    const run = await host.engine.start({ workflowId: "two" });
    memory.arm(async () => {
      await host.report(run.id, "ok");
      await host.report(run.id, "ok");
    });

    await host.report(run.id, "ok");

    expect((await host.load(run.id)).currentState).toBe("third");
    expect(host.runner.requests.map((request) => request.stepId)).toEqual([
      "first",
      "second",
      "third",
    ]);
  });

  it("does not route an integration step that a pause interrupted", async () => {
    const calls: string[] = [];
    const hooks: (() => Promise<void>)[] = [];
    const slow: WorkflowIntegration = {
      id: "slow",
      steps: {
        call: {
          inputSchema: { type: "object" },
          outcomes: ["ok"],
          async execute() {
            calls.push("call");
            await hooks.shift()?.();
            return { status: "completed", outcome: "ok" };
          },
        },
      },
    };
    const workflow = `
id: slow
on: [{ event: manual.run, next: call }]
states:
  call: { kind: slow.call, on: { ok: work } }
  work: { kind: agent, prompt: work, on: { ok: success } }
`;
    const host = createHost([workflow], { engine: { integrations: [slow] } });
    hooks.push(async () => {
      const [run] = await host.runsOf("slow");
      await host.engine.pause(run!.id);
    });

    const run = await host.engine.start({ workflowId: "slow" });

    expect(run).toMatchObject({ status: "paused", currentState: "call" });
    expect(attemptsOf(run)).toEqual([["call", "cancelled"]]);
    expect(host.runner.requests).toEqual([]);
  });

  it("keeps a choice made just before the gate's timeout is applied", async () => {
    const memory = interleave(createMemoryWorkflowStore(), "expireGate");
    const host = createHost([gated], { store: memory.store });
    const run = await host.engine.start({ workflowId: "gated" });
    host.clock.advance(60_000);
    memory.arm(async () => {
      await host.engine.resolveGate(host.gates.opened[0]!.id, { choice: "yes" });
    });

    await host.engine.tick();

    expect(await host.load(run.id)).toMatchObject({
      status: "waiting",
      currentState: "cool_down",
      lastGate: { choice: "yes" },
    });
  });

  it("keeps a choice whose attempt the timeout reaches first", async () => {
    const memory = interleave(createMemoryWorkflowStore(), "completeStepAttempt");
    const host = createHost([gated], { store: memory.store });
    const run = await host.engine.start({ workflowId: "gated" });
    host.clock.advance(60_000);
    memory.arm(async () => {
      await host.engine.tick();
    });

    await host.engine.resolveGate(host.gates.opened[0]!.id, { choice: "yes" });

    expect(await host.load(run.id)).toMatchObject({
      status: "waiting",
      currentState: "cool_down",
      lastGate: { choice: "yes" },
    });
  });
});

describe("expiring a wait for one run", () => {
  const timedCaller = caller.replace(
    "    on:\n",
    "    timeout: 1m\n    on_timeout: { finish: skipped, outcome: gave_up }\n    on:\n",
  );

  it("times out an overdue call on advance", async () => {
    const host = createHost([review, timedCaller]);
    const run = await host.engine.start({ workflowId: "caller" });
    host.clock.advance(60_000);

    expect(await host.engine.advance(run.id)).toMatchObject({
      status: "skipped",
      finishOutcome: "gave_up",
    });
  });

  it("prefers the result of a called run that ended before the timeout was applied", async () => {
    const host = createHost([review, timedCaller], {
      engine: { scheduleRunWakeup: async () => {} },
    });
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    await host.engine.advance(target!.id);
    await host.report(target!.id, "approved");
    host.clock.advance(60_000);

    expect(await host.engine.advance(run.id)).toMatchObject({ finishOutcome: "saw_approved" });
  });

  it("leaves the expired waits of other runs to tick when one is resumed", async () => {
    const host = createHost([gated]);
    const other = await host.engine.start({ workflowId: "gated" });
    const run = await host.engine.start({ workflowId: "gated" });
    await host.engine.pause(run.id);
    host.clock.advance(60_000);

    expect(await host.engine.resume(run.id)).toMatchObject({
      status: "failed",
      terminalReason: "nobody_answered",
    });
    expect((await host.load(other.id)).status).toBe("waiting");
  });

  it("resumes next to an expired run whose workflow this engine does not have", async () => {
    const host = createHost([gated]);
    await host.engine.start({ workflowId: "gated" });
    const store = host.store;
    const org = createHost([gated.replace("id: gated", "id: ours")], { store });
    const run = await org.engine.start({ workflowId: "ours" });
    await org.engine.pause(run.id);
    org.clock.advance(60_000);

    expect((await org.engine.resume(run.id)).status).toBe("failed");
  });
});

describe("resuming a run whose step fails with a retry", () => {
  type Write = () => Promise<WorkflowRunSnapshot>;
  const orderings = {
    "just before": async (fail: () => Promise<void>, restore: Write) => {
      await fail();
      return restore();
    },
    "just after": async (fail: () => Promise<void>, restore: Write) => {
      const restored = await restore();
      await fail();
      return restored;
    },
  };

  it.each(["just before", "just after"] as const)(
    "waits out the backoff when the failure lands %s the run is restored",
    async (ordering) => {
      const memory = createMemoryWorkflowStore();
      const failures: (() => Promise<void>)[] = [];
      const store: WorkflowStore = {
        ...memory,
        async transitionRun(input) {
          const fail = failures.shift() ?? (async () => {});
          return orderings[ordering](fail, () => memory.transitionRun(input));
        },
      };
      const scheduled: { runId: string; at: Date }[] = [];
      const host = createHost([flaky], {
        store,
        engine: {
          async scheduleRunWakeup(runId, at) {
            scheduled.push({ runId, at });
          },
        },
      });
      const run = await host.engine.start({ workflowId: "flaky" });
      await leaveRunning(memory, run.id, { status: "paused" }, host.clock.now());
      failures.push(async () => {
        await host.engine.completeAgentStep({
          runId: run.id,
          executionId: run.attempts[0]!.executionId,
          error: "rate limited",
        });
      });

      const resumed = await host.engine.resume(run.id);

      expect(resumed.status).toBe("waiting");
      expect(attemptsOf(resumed)).toEqual([
        ["work", "failed"],
        ["work", "waiting"],
      ]);
      const due = new Date(host.clock.now().getTime() + 10 * 60_000);
      expect(scheduled.at(-1)).toEqual({ runId: run.id, at: due });
      host.clock.advance(10 * 60_000);
      await host.engine.tick();
      expect(host.runner.requests).toHaveLength(2);
    },
  );
});

describe("waking runs without a host scheduler", () => {
  const instant = `
id: instant
on: [{ event: workflow.call, next: done }]
states:
  done:
    kind: branch
    cases: [{ if: "\${{ 1 == 1 }}", finish: success, outcome: ok }]
    else: success
`;
  const callsInstant = `
id: calls_instant
on: [{ event: manual.run, next: call_it }]
states:
  call_it: { kind: workflow, workflow: instant, on: { ok: work } }
  work: { kind: agent, prompt: work, on: { ok: success } }
`;

  it("does not start a parked agent again because of a wake it already acted on", async () => {
    const runner = createFakeAgentRunner(() => ({
      status: "pending",
      reason: "rate_limited",
      retryAfterMs: 60_000,
    }));
    const host = createHost([instant, callsInstant], { engine: { runner } });

    const run = await host.engine.start({ workflowId: "calls_instant" });

    expect(run.status).toBe("waiting");
    expect(runner.requests).toHaveLength(1);
  });

  it("advances every caller of a run in the order they called", async () => {
    const working = caller
      .replace("id: caller", "id: working")
      .replace(/ {6}approved:\n(?: {8}.*\n)+/, "      approved: work\n")
      .concat("  work: { kind: agent, prompt: work, on: { ok: success } }\n");
    const host = createHost([review, working]);
    const first = await host.engine.start({ workflowId: "working" });
    const second = await host.engine.start({ workflowId: "working" });
    const [target] = await host.runsOf("review");

    await host.report(target!.id, "approved");

    expect(host.runner.requests.map((request) => request.runId)).toEqual([
      target!.id,
      first.id,
      second.id,
    ]);
  });

  it("reports the result of a step even when the run it woke cannot advance", async () => {
    const memory = interleave(createMemoryWorkflowStore(), "settleWorkflowCall");
    const errors: unknown[] = [];
    const log = {
      debug() {},
      info() {},
      warn() {},
      error: (...args: unknown[]) => errors.push(args),
    };
    const host = createHost([review, caller], { store: memory.store, engine: { log } });
    const run = await host.engine.start({ workflowId: "caller" });
    const [target] = await host.runsOf("review");
    memory.arm(async () => {
      throw new Error("database offline");
    });

    expect(await host.report(target!.id, "approved")).toMatchObject({ status: "succeeded" });

    expect(errors).toEqual([
      ["woken run failed to advance", { runId: run.id, error: "database offline" }],
    ]);
    expect(await host.engine.advance(run.id)).toMatchObject({ finishOutcome: "saw_approved" });
  });
});

describe("pausing a run while its agent launches", () => {
  function createLaunchHost() {
    const leases = createLeaseRecorder();
    const slot = leases.auth("gh");
    const duringMint: (() => Promise<void>)[] = [];
    const gh: WorkflowIntegration = {
      id: "gh",
      auth: {
        ...slot,
        async mint(grant, context) {
          const lease = await slot.mint(grant, context);
          await duringMint.shift()?.();
          return lease;
        },
      },
    };
    const host = createHost([authenticated], { engine: { integrations: [gh] } });
    const launching = async () => (await host.runsOf("authenticated"))[0]!;
    return { ...host, leases, duringMint, launching };
  }

  it("starts no agent when only the run was marked paused", async () => {
    const host = createLaunchHost();
    host.duringMint.push(async () => {
      const { id } = await host.launching();
      await leaveRunning(host.store, id, { status: "paused" }, host.clock.now());
    });

    const run = await host.engine.start({ workflowId: "authenticated" });

    expect(run.status).toBe("paused");
    expect(attemptsOf(run)).toEqual([["work", "cancelled"]]);
    expect(host.runner.requests).toEqual([]);
    expect(host.leases.active.size).toBe(0);
    await host.engine.resume(run.id);
    expect(host.runner.requests).toHaveLength(1);
  });

  it("stops the agent it started when the pause read the run before its attempt began", async () => {
    const memory = interleave(createMemoryWorkflowStore(), "beginStepAttempt");
    const host = createHost([authenticated.replace("auth: { gh: {} }, ", "")], {
      store: memory.store,
    });
    let pausing: Promise<WorkflowRunSnapshot> | undefined;
    memory.arm(async () => {
      const [run] = await host.runsOf("authenticated");
      pausing = host.engine.pause(run!.id);
    });

    await host.engine.start({ workflowId: "authenticated" });
    const paused = await pausing;

    const run = await host.load(paused!.id);
    expect(run.status).toBe("paused");
    expect(run.attempts.map((attempt) => attempt.status)).not.toContain("running");
  });

  it("launches once when the run is paused and resumed during the launch", async () => {
    const host = createLaunchHost();
    host.duringMint.push(async () => {
      const { id } = await host.launching();
      await host.engine.pause(id);
      await host.engine.resume(id);
    });

    const run = await host.engine.start({ workflowId: "authenticated" });

    expect(attemptsOf(run)).toEqual([
      ["work", "cancelled"],
      ["work", "running"],
    ]);
    expect(host.runner.requests).toHaveLength(1);
    expect([...host.leases.active]).toEqual(["gh_lease_2"]);
  });

  it("starts the step again when a resume overtakes the pause", async () => {
    const host = createHost([flaky]);
    const run = await host.engine.start({ workflowId: "flaky" });
    const stop = host.runner.cancel.bind(host.runner);
    host.runner.cancel = async (executionId, reason) => {
      host.runner.cancel = stop;
      await host.engine.resume(run.id);
      await stop(executionId, reason);
    };

    const paused = await host.engine.pause(run.id);

    expect(paused.status).toBe("running");
    expect(attemptsOf(paused)).toEqual([
      ["work", "cancelled"],
      ["work", "running"],
    ]);
  });

  it("finishes a pause that could not stop the agent when it is repeated", async () => {
    const host = createHost([flaky]);
    const run = await host.engine.start({ workflowId: "flaky" });
    const stop = host.runner.cancel.bind(host.runner);
    host.runner.cancel = async () => {
      host.runner.cancel = stop;
      throw new Error("daemon offline");
    };
    await expect(host.engine.pause(run.id)).rejects.toThrow("daemon offline");

    const paused = await host.engine.pause(run.id);

    expect(paused.status).toBe("paused");
    expect(attemptsOf(paused)).toEqual([["work", "cancelled"]]);
    expect(host.runner.cancelled).toHaveLength(1);
  });
});
