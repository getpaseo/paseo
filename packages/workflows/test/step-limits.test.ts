import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineTrigger,
  defineWorkflow,
  finish,
  ref,
  step,
  type StepBlueprint,
} from "../src/dsl.js";
import {
  createWorkflowEngine,
  validateWorkflowIR,
  WorkflowValidationError,
  type AgentStepStartResult,
  type IntegrationStepExecuteResult,
  type WorkflowIntegration,
  type WorkflowIR,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "../src/index.js";
import type { StepLimitsIR, StepPaceIR } from "../src/ir.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml } from "../src/yaml.js";
import { createLeaseRecorder } from "./lease-recorder.js";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** `hold` stays in flight until the test settles it, like a slow external call. */
function createDeferredIntegration() {
  const executing: ((result: IntegrationStepExecuteResult) => void)[] = [];
  let onExecute = (): void => {};
  const integration: WorkflowIntegration = {
    id: "acme",
    steps: {
      hold: {
        inputSchema: z.object({}),
        outcomes: ["ok"],
        execute() {
          return new Promise((resolve) => {
            executing.push(resolve);
            onExecute();
          });
        },
        async onEvent() {
          return { status: "completed", outcome: "ok" };
        },
      },
    },
  };
  const nextExecution = (): Promise<void> =>
    new Promise((resolve) => {
      onExecute = resolve;
    });
  return { integration, executing, nextExecution };
}

interface HostOptions {
  readonly scheduleRunWakeup?: (runId: string, at: Date) => Promise<void>;
  /** Runs as a claim arrives at the store, ahead of the write. */
  readonly beforeClaim?: (runId: string) => Promise<unknown>;
  /** Replaces the probe that reads `target.online`. */
  readonly canStart?: () => Promise<boolean>;
}

function createHost(workflows: readonly WorkflowIR[], options: HostOptions = {}) {
  const clock = createFakeClock();
  const store = createMemoryWorkflowStore();
  const runner = createFakeAgentRunner(() => ({ status: "running" }));
  const leases = createLeaseRecorder();
  const deferred = createDeferredIntegration();
  const target = { online: true };
  const engine = createWorkflowEngine({
    store: {
      ...store,
      async beginStepAttempt(input) {
        await options.beforeClaim?.(input.runId);
        return store.beginStepAttempt(input);
      },
    },
    runner: { ...runner, canStart: options.canStart ?? (async () => target.online) },
    gates: createFakeGateSink(),
    integrations: [deferred.integration, { id: "vault", auth: leases.auth("vault") }],
    clock,
    workflows,
    scheduleRunWakeup: options.scheduleRunWakeup,
  });

  const start = (workflow: WorkflowIR) => engine.start({ workflowId: workflow.id });
  const load = async (run: WorkflowRunSnapshot) => (await engine.getRun(run.id))!;
  const finishRunStep = async (run: WorkflowRunSnapshot, error?: string) => {
    const attempt = lastAttempt(await load(run));
    return engine.completeAgentStep({
      runId: run.id,
      executionId: attempt.executionId,
      outcome: error === undefined ? "ok" : undefined,
      error,
    });
  };
  /** Run ids in the order their agents were started. */
  const started = () => runner.requests.map((request) => request.runId);
  const after = (ms: number) => new Date(clock.now().getTime() + ms);

  return {
    clock,
    store,
    runner,
    leases,
    deferred,
    target,
    engine,
    start,
    load,
    finish: finishRunStep,
    started,
    after,
  };
}

function lastAttempt(run: WorkflowRunSnapshot) {
  return run.attempts[run.attempts.length - 1]!;
}

function limitedAgent(id: string, limits: { concurrency?: number; pace?: string }): WorkflowIR {
  return defineWorkflow({
    id,
    on: [{ event: "manual.run", next: "work" }],

    steps: {
      work: step.agent({
        prompt: "work",
        auth: { vault: {} },
        ...limits,
        on: { ok: finish.success() },
      }),
    },
  });
}

const serial = limitedAgent("serial", { concurrency: 1 });
const paced = limitedAgent("paced", { pace: "2 / 1h" });
const both = limitedAgent("both", { concurrency: 1, pace: "2 / 1h" });

function issuesOf(compile: () => unknown): string {
  try {
    compile();
  } catch (error) {
    if (error instanceof WorkflowValidationError) {
      return error.issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n");
    }
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

function yamlAgent(...lines: string[]): string {
  return [
    "id: limited",
    "on: [{ event: manual.run, next: work }]",
    "states:",
    "  work:",
    "    kind: agent",
    "    prompt: work",
    ...lines.map((line) => `    ${line}`),
    "    on: { ok: { finish: success } }",
  ].join("\n");
}

/** The step kinds that do no direct external work, as a workflow file and as TypeScript. */
const UNLIMITABLE = {
  sleep: {
    yaml: ["kind: sleep", "duration: 1m", "on: { done: { finish: success } }"],
    dsl: (extra: object) =>
      step.sleep({ duration: "1m", on: { done: finish.success() }, ...extra }),
  },
  gate: {
    yaml: [
      "kind: gate",
      "title: Go?",
      "choices: [{ id: go, label: Go }]",
      "on: { go: { finish: success } }",
    ],
    dsl: (extra: object) =>
      step.gate({
        title: "Go?",
        choices: [{ id: "go", label: "Go" }],
        on: { go: finish.success() },
        ...extra,
      }),
  },
  workflow: {
    yaml: ["kind: workflow", "workflow: other"],
    dsl: (extra: object) => step.workflow({ workflow: "other", ...extra }),
  },
  branch: {
    yaml: ["kind: branch", 'cases: [{ if: "true", finish: success }]', "else: failed"],
    dsl: (extra: object) =>
      step.branch({
        cases: [{ if: "true", finish: "success" }],
        else: "failed",
        ...extra,
      }),
  },
};

function defineUnlimitable(work: StepBlueprint): WorkflowIR {
  return defineWorkflow({
    id: "limited",
    on: [{ event: "manual.run", next: "work" }],

    steps: { work },
  });
}

describe("declaring step limits", () => {
  it("refuses a limited workflow on a store that does not enforce limits", () => {
    const { enforcesStepLimits: _enforced, ...store } = createMemoryWorkflowStore();
    const host = {
      store,
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [{ id: "vault", auth: createLeaseRecorder().auth("vault") }],
      clock: createFakeClock(),
    };
    const unlimited = limitedAgent("unlimited", {});

    expect(() => createWorkflowEngine({ ...host, workflows: [unlimited] })).not.toThrow();
    expect(issuesOf(() => createWorkflowEngine({ ...host, workflows: [both] }))).toBe(
      "states.work: the workflow store does not enforce concurrency or pace",
    );
  });

  it("compiles the same limits from a workflow file and from TypeScript", () => {
    const fromYaml = compileWorkflowYaml(yamlAgent("concurrency: 2", 'pace: "3/1h"'));
    const fromDsl = defineWorkflow({
      id: "limited",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          concurrency: 2,
          pace: { max: 3, per: "1h" },
          on: { ok: finish.success() },
        }),
      },
    });

    expect(fromYaml.states["work"]).toMatchObject({
      concurrency: 2,
      pace: { max: 3, windowMs: HOUR },
    });
    expect(JSON.stringify(fromDsl)).toBe(JSON.stringify(fromYaml));
  });

  it.each([
    ["2 / 1h", { max: 2, windowMs: HOUR }],
    ["  10/500ms ", { max: 10, windowMs: 500 }],
    ["1   /   2d", { max: 1, windowMs: 48 * HOUR }],
  ] satisfies [string, StepPaceIR][])("reads the pace %j", (pace, expected) => {
    const workflow = compileWorkflowYaml(yamlAgent(`pace: ${JSON.stringify(pace)}`));

    expect(workflow.states["work"]).toMatchObject({ pace: expected });
  });

  it("limits integration steps and one-step triggers", () => {
    const fromYaml = compileWorkflowYaml(
      [
        "id: limited",
        "on: [{ event: manual.run, next: work }]",
        "states:",
        "  work: { kind: acme.hold, concurrency: 1, pace: 1 / 5m, on: { ok: { finish: success } } }",
      ].join("\n"),
    );
    const fromDsl = defineWorkflow({
      id: "limited",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.integration("acme.hold", {
          concurrency: 1,
          pace: "1 / 5m",
          on: { ok: finish.success() },
        }),
      },
    });
    const trigger = defineTrigger({
      name: "trigger",
      on: [{ event: "manual.run" }],
      run: { prompt: "work", concurrency: 4 },
    });
    const shorthand = compileWorkflowYaml(
      "name: short\non: [{ event: manual.run }]\nrun: { prompt: work, concurrency: 4 }",
    );

    expect(fromYaml.states["work"]).toMatchObject({
      concurrency: 1,
      pace: { max: 1, windowMs: 5 * MINUTE },
    });
    expect(JSON.stringify(fromDsl)).toBe(JSON.stringify(fromYaml));
    expect(trigger.states["run"]).toMatchObject({ concurrency: 4 });
    expect(shorthand.states["run"]).toMatchObject({ concurrency: 4 });
  });

  it.each(["0", "-1", "1.5", '"1"'])("refuses concurrency: %s", (concurrency) => {
    const refusal = issuesOf(() => compileWorkflowYaml(yamlAgent(`concurrency: ${concurrency}`)));

    expect(refusal).toContain("states.work.concurrency");
    expect(refusal).toContain("positive integer");
  });

  it.each([
    '"0 / 1h"',
    '"-1 / 1h"',
    '"1.5 / 1h"',
    '"2 / 0h"',
    '"2 / 1w"',
    '"2 / "',
    '"2"',
    '"1h"',
    '"2 / 1h / 1h"',
    "2",
    "{ max: 2, per: 1h }",
  ])("refuses pace: %s in a workflow file", (pace) => {
    const refusal = issuesOf(() => compileWorkflowYaml(yamlAgent(`pace: ${pace}`)));

    expect(refusal).toContain('states.work.pace: must be "<positive int> / <duration>"');
  });

  it.each([
    { concurrency: 0 },
    { concurrency: 1.5 },
    { pace: { max: 0, per: "1h" } },
    { pace: { max: 1.5, per: "1h" } },
    { pace: { max: 1, per: 0 } },
    { pace: { max: 1, per: 0.5 } },
    { pace: "1 / never" },
  ])("refuses %j from TypeScript", (limits) => {
    expect(() =>
      defineWorkflow({
        id: "limited",
        on: [{ event: "manual.run", next: "work" }],

        steps: { work: step.agent({ prompt: "work", ...limits, on: { ok: finish.success() } }) },
      }),
    ).toThrow(/concurrency|pace/u);
  });

  it.each([
    { concurrency: 0 },
    { pace: { max: 0, windowMs: 1 } },
    { pace: { max: 1, windowMs: 0 } },
    { pace: { max: 1, windowMs: 1, per: "1h" } },
    { pace: "1 / 1h" },
  ])("refuses the compiled step fields %j", (fields) => {
    const workflow = structuredClone(serial) as unknown as {
      states: { work: Record<string, unknown> };
    };
    Object.assign(workflow.states.work, fields);

    expect(() => validateWorkflowIR(workflow)).toThrow(WorkflowValidationError);
  });

  const refused = Object.values(UNLIMITABLE).flatMap((source) => [
    { source, field: "concurrency", line: "concurrency: 1", extra: { concurrency: 1 } },
    { source, field: "pace", line: "pace: 1 / 1h", extra: { pace: "1 / 1h" } },
  ]);

  it.each(refused)("refuses $line on a step without outside work", ({ source, field, line }) => {
    const body = [...source.yaml, line].join("\n    ");
    const yaml = `id: limited\non: [{ event: manual.run, next: work }]\nstates:\n  work:\n    ${body}`;

    const refusal = issuesOf(() => compileWorkflowYaml(yaml));

    expect(refusal).toContain(
      `states.work.${field}: concurrency and pace are only supported on agent and integration steps`,
    );
  });

  it.each(refused)("refuses $line on such a step from TypeScript", ({ source, field, extra }) => {
    const refusal = issuesOf(() => defineUnlimitable(source.dsl(extra)));

    expect(refusal).toContain(
      `states.work.${field}: step "work": concurrency and pace are only supported on agent and integration steps`,
    );
  });

  it.each(refused)("refuses $line on such a compiled step", ({ source, field }) => {
    const workflow = structuredClone(defineUnlimitable(source.dsl({}))) as unknown as {
      states: { work: Record<string, unknown> };
    };
    workflow.states.work[field] = field === "concurrency" ? 1 : { max: 1, windowMs: HOUR };

    const refusal = issuesOf(() => validateWorkflowIR(workflow));

    expect(refusal).toContain(`states.work: Unrecognized key: "${field}"`);
  });
});

describe("step concurrency", () => {
  it("parks runs over the cap without minting credentials or starting an agent", async () => {
    const host = createHost([serial]);

    const first = await host.start(serial);
    const second = await host.start(serial);

    expect(first.status).toBe("running");
    expect(second.status).toBe("waiting");
    expect(second.attempts).toEqual([
      expect.objectContaining({
        status: "waiting",
        wait: { kind: "pending", reason: "step_concurrency_limit", wakeAt: host.after(MINUTE) },
        activeLeases: [],
      }),
    ]);
    expect(host.started()).toEqual([first.id]);
    expect(host.leases.issued).toHaveLength(1);
  });

  it("starts waiting runs first in, first out", async () => {
    const host = createHost([serial]);
    const first = await host.start(serial);
    const second = await host.start(serial);
    const third = await host.start(serial);

    await host.finish(first);

    expect(host.started()).toEqual([first.id, second.id]);
    expect((await host.load(third)).status).toBe("waiting");

    await host.finish(second);

    expect(host.started()).toEqual([first.id, second.id, third.id]);
  });

  it("counts a run's loop once however often it was parked", async () => {
    const host = createHost([serial]);
    const first = await host.start(serial);
    const second = await host.start(serial);
    host.clock.advance(MINUTE);
    await host.engine.tick();
    host.clock.advance(MINUTE);
    await host.engine.tick();

    await host.finish(first);

    const resumed = await host.load(second);
    expect(resumed.loopCounts).toEqual({ work: 1 });
    expect(resumed.attempts).toEqual([
      expect.objectContaining({ attempt: 1, status: "running", startedAt: host.clock.now() }),
    ]);
  });

  it("allows as many running attempts as the cap", async () => {
    const pair = limitedAgent("pair", { concurrency: 2 });
    const host = createHost([pair]);

    const runs = [await host.start(pair), await host.start(pair), await host.start(pair)];

    expect(runs.map((run) => run.status)).toEqual(["running", "running", "waiting"]);
  });

  it("keeps each workflow to its own cap", async () => {
    const other = limitedAgent("other", { concurrency: 1 });
    const host = createHost([serial, other]);

    const runs = [await host.start(serial), await host.start(other)];

    expect(runs.map((run) => run.status)).toEqual(["running", "running"]);
  });

  it("keeps each step of a workflow to its own cap", async () => {
    const chain = defineWorkflow({
      id: "chain",
      on: [{ event: "manual.run", next: "first" }],

      steps: {
        first: step.agent({ prompt: "first", concurrency: 1, on: { ok: "second" } }),
        second: step.agent({ prompt: "second", concurrency: 1, on: { ok: finish.success() } }),
      },
    });
    const host = createHost([chain]);
    const ahead = await host.start(chain);
    await host.finish(ahead);

    const behind = await host.start(chain);
    const held = await host.start(chain);

    expect(behind.status).toBe("running");
    expect(held.status).toBe("waiting");
    expect((await host.load(ahead)).status).toBe("running");
  });

  it("does not give the slot to a run cancelled just before its claim", async () => {
    let cancelled = false;
    const host = createHost([serial], {
      async beforeClaim(runId) {
        if (!cancelled) {
          cancelled = true;
          await host.engine.cancel(runId);
        }
      },
    });
    const first = await host.start(serial);

    const second = await host.start(serial);

    expect((await host.load(first)).status).toBe("cancelled");
    expect(second.status).toBe("running");
    expect(host.started()).toEqual([second.id]);
  });

  it.each([
    ["fails", (host: Host, run: WorkflowRunSnapshot) => host.finish(run, "boom")],
    ["is cancelled", (host: Host, run: WorkflowRunSnapshot) => host.engine.cancel(run.id)],
    ["is paused", (host: Host, run: WorkflowRunSnapshot) => host.engine.pause(run.id)],
  ] as const)("hands the slot on when the running step %s", async (_name, leave) => {
    const host = createHost([serial]);
    const first = await host.start(serial);
    const second = await host.start(serial);

    await leave(host, first);

    expect(host.started()).toEqual([first.id, second.id]);
    expect((await host.load(second)).status).toBe("running");
  });

  it("hands the slot on when a new run supersedes the running one", async () => {
    const replacing = defineWorkflow({
      id: "replacing",
      key: "one",
      onConflict: "replace",
      on: [{ event: "manual.run", next: "work" }],
      steps: {
        work: step.agent({ prompt: "work", concurrency: 1, on: { ok: finish.success() } }),
      },
    });
    const host = createHost([replacing]);
    const first = await host.start(replacing);
    const waiting = await host.engine.start({ workflowId: "replacing", key: "two" });

    const next = await host.start(replacing);

    expect(host.started()).toEqual([first.id, waiting.id]);
    expect((await host.load(next)).status).toBe("waiting");
  });

  it("skips a paused run in the queue and lets it rejoin on resume", async () => {
    const host = createHost([serial]);
    const first = await host.start(serial);
    const second = await host.start(serial);
    const third = await host.start(serial);
    await host.engine.pause(second.id);

    await host.finish(first);

    expect(host.started()).toEqual([first.id, third.id]);
    expect((await host.load(second)).status).toBe("paused");

    expect((await host.engine.resume(second.id)).status).toBe("waiting");
    await host.finish(third);

    expect(host.started()).toEqual([first.id, third.id, second.id]);
  });

  it("frees the slot while the target is unavailable", async () => {
    const host = createHost([serial]);
    const first = await host.start(serial);
    const second = await host.start(serial);
    const third = await host.start(serial);

    host.target.online = false;
    await host.finish(first);

    for (const run of [second, third]) {
      expect(lastAttempt(await host.load(run)).wait).toMatchObject({
        reason: "target_unavailable",
      });
    }

    host.target.online = true;
    host.clock.advance(MINUTE);
    await host.engine.tick();

    expect(host.started()).toEqual([first.id, second.id]);
    expect((await host.load(third)).status).toBe("waiting");
  });

  it.each([
    ["asks to be retried", { status: "pending", reason: "busy", retryAfterMs: HOUR }],
    ["fails to start", { status: "failed", error: "boom" }],
  ] satisfies [string, AgentStepStartResult][])(
    "hands the slot on when the woken agent %s",
    async (_name, result) => {
      const host = createHost([serial]);
      const first = await host.start(serial);
      const second = await host.start(serial);
      const third = await host.start(serial);
      host.runner.setHandler((request) =>
        request.runId === second.id ? result : { status: "running" },
      );

      await host.finish(first);

      expect(host.started()).toEqual([first.id, second.id, third.id]);
    },
  );

  it("holds the slot while an integration call is in flight", async () => {
    const calling = defineWorkflow({
      id: "calling",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.integration("acme.hold", {
          concurrency: 1,
          auth: { vault: {} },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([calling]);
    const firstCall = host.deferred.nextExecution();
    const first = host.start(calling);
    await firstCall;

    const second = await host.start(calling);

    expect(second.status).toBe("waiting");
    expect(host.deferred.executing).toHaveLength(1);
    expect(host.leases.issued).toHaveLength(1);

    const secondCall = host.deferred.nextExecution();
    host.deferred.executing[0]!({ status: "completed", outcome: "ok" });
    await secondCall;
    host.deferred.executing[1]!({ status: "completed", outcome: "ok" });

    expect((await first).status).toBe("succeeded");
    expect((await host.load(second)).status).toBe("succeeded");
  });

  it("hands the slot on when an integration step suspends to wait", async () => {
    const calling = defineWorkflow({
      id: "calling",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.integration("acme.hold", { concurrency: 1, on: { ok: finish.success() } }),
      },
    });
    const host = createHost([calling]);
    const firstCall = host.deferred.nextExecution();
    const first = host.start(calling);
    await firstCall;
    const second = await host.start(calling);

    const secondCall = host.deferred.nextExecution();
    host.deferred.executing[0]!({ status: "suspended", waitKey: "key" });
    await secondCall;
    host.deferred.executing[1]!({ status: "suspended", waitKey: "key" });

    expect(lastAttempt(await first).wait?.kind).toBe("integration");
    expect(lastAttempt(await host.load(second)).wait?.kind).toBe("integration");
  });

  it("still advances a suspended run whose event lands while the next run starts", async () => {
    const calling = defineWorkflow({
      id: "calling",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.integration("acme.hold", { concurrency: 1, on: { ok: "after" } }),
        after: step.agent({ prompt: "after", on: { ok: finish.success() } }),
      },
    });
    const host = createHost([calling]);
    const firstCall = host.deferred.nextExecution();
    const first = host.start(calling);
    await firstCall;
    await host.start(calling);
    const secondCall = host.deferred.nextExecution();
    host.deferred.executing[0]!({ status: "suspended", waitKey: "key" });
    await secondCall;

    const { resumedRuns } = await host.engine.ingest({
      id: "event",
      type: "acme.done",
      payload: {},
      occurredAt: host.clock.now(),
    });

    expect(host.started()).toEqual(resumedRuns.map((run) => run.id));
    expect(resumedRuns.map((run) => run.currentState)).toEqual(["after"]);
    host.deferred.executing[1]!({ status: "suspended", waitKey: "key" });
    await first;
  });

  it("keeps retrying a leftover credential revocation while the run waits its turn", async () => {
    const host = createHost([serial]);
    host.leases.faults.unrevocable.add("vault");
    host.runner.setHandler(() => ({ status: "pending", reason: "busy", retryAfterMs: MINUTE }));
    const first = await host.start(serial);
    host.runner.setHandler(() => ({ status: "running" }));
    await host.start(serial);
    host.leases.faults.unrevocable.clear();

    host.clock.advance(MINUTE);
    await host.engine.tick();

    const parked = lastAttempt(await host.load(first));
    expect(parked.wait).toMatchObject({ reason: "step_concurrency_limit" });
    expect(parked.activeLeases).toEqual([]);
    expect(host.leases.issued).toHaveLength(2);
  });

  it("finishes the older run before waking the next run behind concurrency", async () => {
    const finishOrder: string[] = [];
    const ordered = defineWorkflow({
      id: "ordered",
      on: [{ event: "manual.run", next: "work" }],
      inputs: { name: { type: "string" } },
      steps: {
        work: step.agent({
          prompt: "work",
          concurrency: 1,
          on: { ok: finish.success({ outputs: { name: ref("inputs.name") } }) },
        }),
      },
    });
    const host = createHost([ordered]);
    const older = await host.engine.start({ workflowId: "ordered", inputs: { name: "older" } });
    const newer = await host.engine.start({ workflowId: "ordered", inputs: { name: "newer" } });
    host.runner.setHandler((req) => {
      finishOrder.push(req.runId);
      return { status: "completed", outcome: "ok", output: {} };
    });

    const olderDone = await host.finish(older);
    const newerDone = await host.load(newer);
    expect(olderDone.status).toBe("succeeded");
    expect(newerDone.status).toBe("succeeded");
    expect(olderDone.finishOutputs).toEqual({ name: "older" });
    expect(newerDone.finishOutputs).toEqual({ name: "newer" });
    expect(finishOrder).toEqual([newer.id]);
  });

  it("asks the host to wake the next run when the host schedules runs itself", async () => {
    const wakeups: { runId: string; at: Date }[] = [];
    const host = createHost([serial], {
      async scheduleRunWakeup(runId, at) {
        wakeups.push({ runId, at });
      },
    });
    const first = await host.start(serial);
    const second = await host.start(serial);
    await host.start(serial);
    host.clock.advance(1_000);

    await host.finish(first);

    expect(wakeups).toEqual([{ runId: second.id, at: host.clock.now() }]);
    expect(host.started()).toEqual([first.id]);

    await host.engine.advance(second.id);

    expect(host.started()).toEqual([first.id, second.id]);
  });

  it("finishes the step that freed the slot even when the wakeup fails", async () => {
    const host = createHost([serial], {
      async scheduleRunWakeup() {
        throw new Error("queue unavailable");
      },
    });
    const first = await host.start(serial);
    const second = await host.start(serial);

    expect((await host.finish(first)).status).toBe("succeeded");

    host.clock.advance(MINUTE);
    await host.engine.tick();

    expect(host.started()).toEqual([first.id, second.id]);
  });
});

type Host = ReturnType<typeof createHost>;

describe("step pace", () => {
  it("admits up to max starts in a rolling window and wakes when the oldest leaves it", async () => {
    const host = createHost([paced]);
    const firstStartedAt = host.clock.now();
    const first = await host.start(paced);
    host.clock.advance(10 * MINUTE);
    const second = await host.start(paced);
    host.clock.advance(10 * MINUTE);
    const third = await host.start(paced);
    const fourth = await host.start(paced);
    const wakeAt = new Date(firstStartedAt.getTime() + HOUR);

    expect(third.status).toBe("waiting");
    expect(lastAttempt(third).wait).toEqual({
      kind: "pending",
      reason: "step_pace_limit",
      wakeAt,
    });
    expect(host.started()).toEqual([first.id, second.id]);
    expect(host.leases.issued).toHaveLength(2);

    host.clock.set(new Date(wakeAt.getTime() - 1));
    await host.engine.tick();
    expect(host.started()).toEqual([first.id, second.id]);

    host.clock.set(wakeAt);
    await host.engine.tick();

    expect(host.started()).toEqual([first.id, second.id, third.id]);
    expect(lastAttempt(await host.load(third)).startedAt).toEqual(wakeAt);
    // The second start is now the oldest one still inside the window.
    expect(lastAttempt(await host.load(fourth)).wait).toMatchObject({
      reason: "step_pace_limit",
      wakeAt: new Date(wakeAt.getTime() + 10 * MINUTE),
    });
  });

  it("counts a start after its step has finished", async () => {
    const host = createHost([paced]);
    await host.finish(await host.start(paced));
    await host.finish(await host.start(paced), "boom");

    expect((await host.start(paced)).status).toBe("waiting");
  });

  it("does not count a run parked because its target is unavailable", async () => {
    const host = createHost([paced]);
    host.target.online = false;
    const offline = [await host.start(paced), await host.start(paced), await host.start(paced)];
    await host.engine.cancel(offline[0]!.id);
    host.target.online = true;

    const runs = [await host.start(paced), await host.start(paced)];

    expect(runs.map((run) => run.status)).toEqual(["running", "running"]);
  });

  it("wakes a held run when the start that blocked it never happens", async () => {
    const single = limitedAgent("single", { pace: "1 / 1h" });
    let answer = (_online: boolean): void => {};
    let probing = (): void => {};
    const probed = new Promise<void>((resolve) => {
      probing = resolve;
    });
    let probes = 0;
    const host = createHost([single], {
      canStart() {
        probes += 1;
        if (probes > 1) {
          return Promise.resolve(true);
        }
        probing();
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    const starting = host.start(single);
    await probed;
    const held = await host.start(single);
    expect(lastAttempt(held).wait).toMatchObject({ reason: "step_pace_limit" });

    answer(false);
    const offline = await starting;

    expect(lastAttempt(offline).wait).toMatchObject({ reason: "target_unavailable" });
    expect(host.started()).toEqual([held.id]);
  });

  it("does not count a run cancelled while it waited for its turn", async () => {
    const host = createHost([paced]);
    await host.start(paced);
    await host.start(paced);
    host.clock.advance(30 * MINUTE);
    const waiting = await host.start(paced);
    await host.engine.cancel(waiting.id);

    host.clock.advance(30 * MINUTE);
    const runs = [await host.start(paced), await host.start(paced)];

    expect(runs.map((run) => run.status)).toEqual(["running", "running"]);
  });

  it("does not count a branch-bypassed step against pace", async () => {
    const conditional = defineWorkflow({
      id: "conditional",
      on: [{ event: "manual.run", next: "decide" }],
      inputs: { go: { type: "boolean" } },
      steps: {
        decide: step.branch({
          cases: [{ if: "inputs.go", next: "work" }],
          else: finish.skipped({ outcome: "not_go" }),
        }),
        work: step.agent({
          prompt: "work",
          pace: "1 / 1h",
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([conditional]);
    const skipped = await host.engine.start({ workflowId: "conditional", inputs: { go: false } });
    expect(skipped.status).toBe("skipped");

    const run = await host.engine.start({ workflowId: "conditional", inputs: { go: true } });
    expect(run.status).toBe("running");
  });

  it("applies the pace and the cap together", async () => {
    const host = createHost([both]);
    const firstStartedAt = host.clock.now();
    const first = await host.start(both);
    const second = await host.start(both);
    const third = await host.start(both);

    host.clock.advance(MINUTE / 2);
    await host.finish(first);
    await host.finish(second);

    expect(host.started()).toEqual([first.id, second.id]);
    expect(lastAttempt(await host.load(third)).wait).toEqual({
      kind: "pending",
      reason: "step_pace_limit",
      wakeAt: new Date(firstStartedAt.getTime() + HOUR),
    });

    host.clock.set(new Date(firstStartedAt.getTime() + HOUR));
    await host.engine.tick();

    expect(host.started()).toEqual([first.id, second.id, third.id]);
  });
});

async function acceptRun(store: WorkflowStore, now: Date): Promise<string> {
  const accepted = await store.acceptRun({
    workflowId: "wf",
    initialState: "work",
    inputs: {},
    now,
  });
  if (accepted.action !== "started") {
    throw new Error(`expected a started run, got ${accepted.action}`);
  }
  return accepted.run.id;
}

describe("memory store step admission", () => {
  const limits: StepLimitsIR = { concurrency: 1 };

  async function createParked() {
    const clock = createFakeClock();
    const store = createMemoryWorkflowStore();
    const begin = async () =>
      store.beginStepAttempt({
        runId: await acceptRun(store, clock.now()),
        stepId: "work",
        incrementLoop: true,
        limits,
        now: clock.now(),
      });
    const running = await begin();
    const parked = await begin();
    return { clock, store, running, parked };
  }

  it("keeps a throttled attempt waiting when resumed, without counting another loop", async () => {
    const { clock, store, parked } = await createParked();
    const now = clock.advance(MINUTE);

    const again = await store.resumeStepAttempt(parked.id, { limits, now });

    expect(again).toMatchObject({
      status: "waiting",
      wait: { reason: "step_concurrency_limit", wakeAt: new Date(now.getTime() + MINUTE) },
    });
    const run = await store.loadRun(parked.runId);
    expect(run?.status).toBe("waiting");
    expect(run?.loopCounts).toEqual({ work: 1 });
  });

  it("admits one of two callers racing for a free slot", async () => {
    const { clock, store, running, parked } = await createParked();
    await store.completeStepAttempt({
      runId: running.runId,
      attemptId: running.id,
      status: "cancelled",
      now: clock.now(),
    });
    const otherRunId = await acceptRun(store, clock.now());

    const claims = await Promise.all([
      store.resumeStepAttempt(parked.id, { limits, now: clock.now() }),
      store.beginStepAttempt({
        runId: otherRunId,
        stepId: "work",
        incrementLoop: true,
        limits,
        now: clock.now(),
      }),
    ]);

    expect(claims.map((claim) => claim?.status).sort()).toEqual(["running", "waiting"]);
  });

  it.each(["full", "free"])("admits nothing for a cancelled run, slot %s", async (slot) => {
    const { clock, store, running } = await createParked();
    if (slot === "free") {
      await store.completeStepAttempt({
        runId: running.runId,
        attemptId: running.id,
        status: "cancelled",
        now: clock.now(),
      });
    }
    const runId = await acceptRun(store, clock.now());
    await store.finishRun({ runId, status: "cancelled", now: clock.now() });

    const attempt = await store.beginStepAttempt({
      runId,
      stepId: "work",
      incrementLoop: true,
      limits,
      now: clock.now(),
    });

    expect(attempt.status).toBe("cancelled");
    expect((await store.loadRun(runId))?.status).toBe("cancelled");
  });

  it.each(["paused", "cancelled", "succeeded", "failed", "skipped"] as const)(
    "refuses an unlimited attempt on a %s run without consuming pace",
    async (status) => {
      const clock = createFakeClock();
      const store = createMemoryWorkflowStore();
      const nonLiveRunId = await acceptRun(store, clock.now());
      if (status === "paused") {
        await store.transitionRun({ runId: nonLiveRunId, status: "paused", now: clock.now() });
      } else {
        await store.finishRun({ runId: nonLiveRunId, status, now: clock.now() });
      }

      const refused = await store.beginStepAttempt({
        runId: nonLiveRunId,
        stepId: "work",
        incrementLoop: true,
        now: clock.now(),
      });

      expect(refused.status).toBe("cancelled");
      expect(refused.error).toBe(status);
      expect(refused.finishedAt).toEqual(clock.now());
      const nonLiveRun = await store.loadRun(nonLiveRunId);
      expect(nonLiveRun?.status).toBe(status);
      expect(nonLiveRun?.attempts.some((attempt) => attempt.status === "running")).toBe(false);

      const liveRunId = await acceptRun(store, clock.now());
      const admitted = await store.beginStepAttempt({
        runId: liveRunId,
        stepId: "work",
        incrementLoop: true,
        limits: { pace: { max: 1, windowMs: HOUR } },
        now: clock.now(),
      });

      expect(admitted.status).toBe("running");
    },
  );
});
