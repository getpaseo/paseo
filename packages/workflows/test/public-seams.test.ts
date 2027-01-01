import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, expr, finish, ref, step, tpl } from "../src/dsl.js";
import {
  buildExpressionContext,
  createWorkflowEngine,
  evaluateExpression,
  evaluateStringExpression,
  type StepAttemptRecord,
  type WorkflowIR,
  type WorkflowIntegration,
  type WorkflowRunSnapshot,
} from "../src/index.js";
import * as irEntry from "../src/ir.js";
import type { ExprNode } from "../src/ir.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryIntegrationConnections,
  createMemoryIntegrationStorage,
  createMemoryWorkflowStore,
} from "../src/testing.js";

const acme: WorkflowIntegration = {
  id: "acme",
  steps: {
    check: {
      inputSchema: z.object({ ticket: z.string() }),
      outputSchema: z.object({ seen: z.string() }),
      outcomes: ["ok"],
      async execute(input) {
        return {
          status: "completed",
          outcome: "ok",
          output: { seen: input["ticket"] as string },
        };
      },
    },
  },
};

const quickWorkflow = defineWorkflow({
  id: "quick",
  on: [{ event: "acme.ping", next: "check" }],
  steps: {
    check: step.integration("acme.check", {
      input: { ticket: "ACME-1" },
      on: { ok: finish.success() },
    }),
  },
});

const sleepyWorkflow = defineWorkflow({
  id: "sleepy",
  on: [{ event: "acme.ping", next: "nap" }],
  steps: { nap: step.sleep({ duration: "10m", on: { done: finish.success() } }) },
});

const agentWorkflow = defineWorkflow({
  id: "agentic",
  on: [{ event: "acme.ping", next: "work" }],
  steps: { work: step.agent({ prompt: "do the work", on: { ok: finish.success() } }) },
});

function createHarness(workflows: readonly WorkflowIR[]) {
  const clock = createFakeClock();
  const store = createMemoryWorkflowStore();
  const runner = createFakeAgentRunner();
  const engine = createWorkflowEngine({
    store,
    runner,
    gates: createFakeGateSink(),
    integrations: [acme],
    clock,
    scopeId: "tenant-a",
    storage: createMemoryIntegrationStorage(clock),
    connections: createMemoryIntegrationConnections([]),
    workflows,
  });
  // Mimics an ingress that accepts a run durably and leaves execution to a worker.
  const accept = async (workflowId: string, initialState: string) => {
    const accepted = await store.acceptRun({
      workflowId,
      initialState,
      inputs: {},
      now: clock.now(),
    });
    if (accepted.action !== "started") {
      throw new Error(`expected a started run, got ${accepted.action}`);
    }
    return accepted.run;
  };
  return { engine, accept, runner };
}

describe("engine.advance", () => {
  it("drives a freshly accepted run to completion", async () => {
    const { engine, accept } = createHarness([quickWorkflow]);
    const accepted = await accept("quick", "check");
    expect(accepted.status).toBe("running");
    expect(accepted.attempts).toHaveLength(0);

    const advanced = await engine.advance(accepted.id);

    expect(advanced?.status).toBe("succeeded");
    expect(advanced?.attempts.map((a) => [a.stepId, a.outcome])).toEqual([["check", "ok"]]);
  });

  it("is a no-op on a terminal run", async () => {
    const { engine, accept } = createHarness([quickWorkflow]);
    const run = await accept("quick", "check");
    const done = await engine.advance(run.id);

    const again = await engine.advance(run.id);

    expect(again).toEqual(done);
  });

  it("leaves a waiting run waiting without starting another attempt", async () => {
    const { engine, accept } = createHarness([sleepyWorkflow]);
    const run = await accept("sleepy", "nap");
    const waiting = await engine.advance(run.id);
    expect(waiting?.status).toBe("waiting");

    const again = await engine.advance(run.id);

    expect(again?.status).toBe("waiting");
    expect(again?.attempts).toEqual(waiting?.attempts);
  });

  it("does not dispatch an agent step that is already in flight", async () => {
    const { engine, accept, runner } = createHarness([agentWorkflow]);
    runner.setHandler(() => ({ status: "running" }));
    const run = await accept("agentic", "work");
    const inFlight = await engine.advance(run.id);
    expect(inFlight?.status).toBe("running");
    expect(runner.requests).toHaveLength(1);

    const again = await engine.advance(run.id);

    expect(runner.requests).toHaveLength(1);
    expect(again?.attempts).toEqual(inFlight?.attempts);
  });

  it("leaves paused and cancelled runs untouched", async () => {
    const { engine, accept } = createHarness([sleepyWorkflow]);
    const pausedRun = await accept("sleepy", "nap");
    await engine.advance(pausedRun.id);
    const paused = await engine.pause(pausedRun.id);
    expect((await engine.advance(pausedRun.id))?.status).toBe("paused");
    expect(await engine.getRun(pausedRun.id)).toEqual(paused);

    const cancelledRun = await accept("sleepy", "nap");
    const cancelled = await engine.cancel(cancelledRun.id, "no longer needed");
    expect(await engine.advance(cancelledRun.id)).toEqual(cancelled);
  });

  it("returns undefined for an unknown run", async () => {
    const { engine } = createHarness([quickWorkflow]);
    expect(await engine.advance("run_missing")).toBeUndefined();
  });
});

const emptyWorkflow = (values?: Record<string, ExprNode>): WorkflowIR =>
  defineWorkflow({
    id: "empty",
    on: [{ event: "acme.ping", next: "nap" }],
    values,
    steps: { nap: step.sleep({ duration: "1m", on: { done: finish.success() } }) },
  });

const baselineRun: WorkflowRunSnapshot = {
  id: "run_1",
  workflowId: "empty",
  status: "running",
  inputs: {},
  currentState: "nap",
  loopCounts: {},
  attempts: [],
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

describe("public expression evaluation", () => {
  it("evaluates every namespace the engine exposes, matching the engine's own results", async () => {
    const workflow = defineWorkflow({
      id: "parity",
      key: tpl`${ref("event.repo")}#${ref("inputs.n")}`,
      on: [{ event: "acme.ping", next: "check" }],
      values: { shout: expr.coalesce(ref("steps.check.outputs.seen"), "none") },
      steps: {
        check: step.integration("acme.check", {
          input: { ticket: tpl`T-${ref("inputs.n")}` },
          on: {
            ok: finish.success({
              outputs: {
                seen: ref("steps.check.outputs.seen"),
                outcome: ref("steps.check.outcome"),
                attempts: ref("steps.check.attempts"),
                status: ref("steps.check.status"),
                event_repo: ref("event.repo"),
                input_n: ref("inputs.n"),
                run_key: ref("run.key"),
                shout: ref("values.shout"),
                prompt: ref("paseo.prompt"),
                label: tpl`${ref("event.repo")}#${ref("inputs.n")}`,
                fallback: expr.coalesce(ref("event.missing"), "fallback"),
              },
            }),
          },
        }),
      },
    });
    const { engine } = createHarness([workflow]);
    const run = await engine.start({
      workflowId: "parity",
      inputs: { n: 7 },
      event: {
        id: "evt_1",
        type: "acme.ping",
        payload: { repo: "acme/widget" },
        prompt: "look at this",
        occurredAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    expect(run.status).toBe("succeeded");

    const context = buildExpressionContext(workflow, run);
    const checkStep = workflow.states["check"];
    const target = checkStep?.kind === "integration" ? checkStep.on["ok"] : undefined;
    if (target === undefined || !("finish" in target) || target.finish === "failed") {
      throw new Error("expected check.ok to be a finish success target");
    }
    const evaluated = Object.fromEntries(
      Object.entries(target.outputs ?? {}).map(([key, node]) => [
        key,
        evaluateExpression(node, context),
      ]),
    );

    expect(evaluated).toEqual(run.finishOutputs);
    expect(evaluated).toMatchObject({
      seen: "T-7",
      outcome: "ok",
      attempts: 1,
      status: "completed",
      event_repo: "acme/widget",
      input_n: 7,
      run_key: "acme/widget#7",
      shout: "T-7",
      prompt: "look at this",
      label: "acme/widget#7",
      fallback: "fallback",
    });
  });

  it("evaluates gate fields, run.key defaulting to run.id, missing paths as null, and string rendering", () => {
    const context = buildExpressionContext(emptyWorkflow(), {
      ...baselineRun,
      lastGate: { choice: "approve", note: null, actor: "alice" },
    });

    expect(evaluateExpression(ref("run.key"), context)).toBe("run_1");
    expect(evaluateExpression(ref("gate.choice"), context)).toBe("approve");
    expect(evaluateExpression(ref("gate.actor"), context)).toBe("alice");
    expect(evaluateExpression(ref("gate.note"), context)).toBeNull();
    expect(evaluateExpression(ref("event.anything.deep"), context)).toBeNull();
    expect(evaluateExpression(ref("steps.ghost.outcome"), context)).toBeNull();
    expect(evaluateExpression(ref("steps.ghost.status"), context)).toBeNull();
    expect(evaluateExpression(ref("steps.ghost.error"), context)).toBeNull();
    expect(
      evaluateStringExpression(tpl`by ${ref("gate.actor")} (${ref("gate.choice")})`, context),
    ).toBe("by alice (approve)");
  });

  it("scopes execution.id to the run, or to the step attempt when one is given", () => {
    const attempt: StepAttemptRecord = {
      id: "att_1",
      runId: baselineRun.id,
      stepId: "nap",
      attempt: 1,
      executionId: "exec_9",
      status: "running",
      activeLeases: [],
      startedAt: new Date(0),
    };

    const runScope = buildExpressionContext(emptyWorkflow(), baselineRun);
    const attemptScope = buildExpressionContext(emptyWorkflow(), baselineRun, attempt);

    expect(evaluateExpression(ref("execution.id"), runScope)).toBe("run_1");
    expect(evaluateExpression(ref("execution.id"), attemptScope)).toBe("exec_9");
  });

  it("terminates on self-referential values", () => {
    const context = buildExpressionContext(
      emptyWorkflow({ a: ref("values.b"), b: ref("values.a") }),
      {
        ...baselineRun,
      },
    );
    expect(() => evaluateExpression(ref("values.a"), context)).toThrow(/cyclic value reference/);
  });

  it("exposes evaluators and strict key evaluator from the browser-safe ./ir entrypoint", () => {
    const context = buildExpressionContext(emptyWorkflow(), {
      ...baselineRun,
      inputs: { n: 3 },
    });
    expect(irEntry.evaluateExpression(ref("inputs.n"), context)).toBe(3);
    expect(irEntry.evaluateStringExpression(tpl`n=${ref("inputs.n")}`, context)).toBe("n=3");
    expect(irEntry.evaluateWorkflowKey(tpl`k-${ref("inputs.n")}`, context)).toBe("k-3");
  });
});
