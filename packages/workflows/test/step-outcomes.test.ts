import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTrigger, defineWorkflow, finish, step } from "../src/dsl.js";
import {
  createWorkflowEngine,
  validateWorkflowIR,
  WorkflowValidationError,
  type AgentStepStartResult,
  type CompleteStepAttemptInput,
  type WorkflowIntegration,
  type WorkflowIR,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "../src/index.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml } from "../src/yaml.js";
import { createLeaseRecorder } from "./lease-recorder.js";

/** `check` reports whatever `report` says, so a test picks the outcome through the input. */
function createAcme(outcomes: readonly string[] = ["found", "missing"]): WorkflowIntegration {
  return {
    id: "acme",
    steps: {
      check: {
        inputSchema: z.object({ report: z.string() }),
        outcomes,
        async execute(input) {
          return { status: "completed", outcome: String(input["report"]) };
        },
      },
      wait: {
        inputSchema: z.object({}),
        outcomes: ["green"],
        async execute() {
          return { status: "suspended", waitKey: "key" };
        },
        async onEvent(event) {
          return { status: "completed", outcome: String(event.payload["report"]) };
        },
      },
    },
  };
}

function createHost(workflows: readonly WorkflowIR[]) {
  const clock = createFakeClock();
  const store = createMemoryWorkflowStore();
  const runner = createFakeAgentRunner(() => ({ status: "running" }));
  const leases = createLeaseRecorder();
  const createEngine = (engineStore: WorkflowStore = store) =>
    createWorkflowEngine({
      store: engineStore,
      runner,
      gates: createFakeGateSink(),
      integrations: [createAcme(), { id: "vault", auth: leases.auth("vault") }],
      clock,
      workflows,
    });
  return { clock, store, runner, leases, createEngine, engine: createEngine() };
}

function lastAttempt(run: WorkflowRunSnapshot) {
  return run.attempts[run.attempts.length - 1]!;
}

function issuesOf(compile: () => unknown): string[] {
  try {
    compile();
  } catch (error) {
    if (error instanceof WorkflowValidationError) {
      return error.issues.map((issue) => `${issue.path}: ${issue.message}`);
    }
    throw error;
  }
  return [];
}

const triage = defineWorkflow({
  id: "triage",
  on: [{ event: "manual.run", next: "triage" }],
  steps: {
    triage: step.agent({
      prompt: "triage it",
      auth: { vault: {} },
      outcomes: ["bug", "duplicate"],
      output: z.object({ summary: z.string(), outcome: z.string().optional() }),
      on: {
        bug: finish.success({ reason: "bug" }),
        duplicate: finish.success({ reason: "duplicate" }),
      },
    }),
  },
});

const undeclared = defineTrigger({
  name: "undeclared",
  on: [{ event: "manual.run" }],
  run: { prompt: "work" },
});

describe("agent step outcomes", () => {
  it("hands the declared outcomes to the host", async () => {
    const { engine, runner } = createHost([triage, undeclared]);

    await engine.start({ workflowId: "triage" });
    await engine.start({ workflowId: "undeclared" });

    expect(runner.requests.map((request) => request.outcomes)).toEqual([
      [{ id: "bug" }, { id: "duplicate" }],
      undefined,
    ]);
  });

  it("routes the reported outcome and never reads one from output", async () => {
    const { engine } = createHost([triage]);
    const run = await engine.start({ workflowId: "triage" });

    const done = await engine.completeAgentStep({
      runId: run.id,
      executionId: lastAttempt(run).executionId,
      outcome: "duplicate",
      output: { summary: "seen before", outcome: "bug" },
    });

    expect(done.finishReason).toBe("duplicate");
    expect(lastAttempt(done).outcome).toBe("duplicate");
  });

  it.each([
    ["an undeclared outcome", "wontfix"],
    ["no outcome", undefined],
  ])("rejects %s and lets the agent call again", async (_name, outcome) => {
    const { engine, leases } = createHost([triage]);
    const run = await engine.start({ workflowId: "triage" });
    const { executionId } = lastAttempt(run);
    const output = { summary: "s", outcome: "bug" };

    await expect(
      engine.completeAgentStep({ runId: run.id, executionId, outcome, output }),
    ).rejects.toThrow('step "triage": outcome must be one of: bug, duplicate');

    const untouched = await engine.getRun(run.id);
    expect(lastAttempt(untouched!).status).toBe("running");
    expect(leases.active.size).toBe(1);

    const done = await engine.completeAgentStep({
      runId: run.id,
      executionId,
      outcome: "bug",
      output,
    });
    expect(done.finishReason).toBe("bug");
    expect(leases.active.size).toBe(0);
  });

  it("gives a step that declares none the single outcome ok", async () => {
    const { engine } = createHost([undeclared]);
    const run = await engine.start({ workflowId: "undeclared" });
    const { executionId } = lastAttempt(run);

    await expect(
      engine.completeAgentStep({ runId: run.id, executionId, outcome: "approved" }),
    ).rejects.toThrow("outcome must be one of: ok");
    const done = await engine.completeAgentStep({
      runId: run.id,
      executionId,
      output: { outcome: "approved" },
    });

    expect(done.status).toBe("succeeded");
    expect(lastAttempt(done).outcome).toBe("ok");
  });

  it.each<[string, AgentStepStartResult]>([
    ["an undeclared outcome", { status: "completed", outcome: "wontfix" }],
    ["no outcome", { status: "completed", output: { summary: "s", outcome: "bug" } }],
  ])("fails a runner that completes on the spot with %s", async (_name, result) => {
    const { engine, runner, leases } = createHost([triage]);
    runner.setHandler(() => result);

    const run = await engine.start({ workflowId: "triage" });

    expect(run.status).toBe("failed");
    expect(run.finishReason).toContain("outcome must be one of: bug, duplicate");
    expect(leases.active.size).toBe(0);
  });

  it("catches declared outcomes with *", async () => {
    const { engine } = createHost([
      defineWorkflow({
        id: "star",
        on: [{ event: "manual.run", next: "work" }],
        steps: {
          work: step.agent({
            prompt: "work",
            outcomes: ["yes", "no"],
            on: {
              yes: finish.success({ reason: "yes" }),
              "*": finish.success({ reason: "other" }),
            },
          }),
        },
      }),
    ]);
    const run = await engine.start({ workflowId: "star" });

    const done = await engine.completeAgentStep({
      runId: run.id,
      executionId: lastAttempt(run).executionId,
      outcome: "no",
    });

    expect(done.finishReason).toBe("other");
  });

  it("leaves no room for a collision with engine result names", async () => {
    const { engine } = createHost([
      defineWorkflow({
        id: "names",
        on: [{ event: "manual.run", next: "work" }],
        steps: {
          work: step.agent({
            prompt: "work",
            maxLoops: 2,
            outcomes: ["timeout", "skipped", "max_loops_exceeded"],
            on: {
              timeout: finish.success({ reason: "reported timeout" }),
              skipped: finish.success({ reason: "reported skipped" }),
              max_loops_exceeded: finish.success({ reason: "reported limit" }),
            },
            onMaxLoopsExceeded: finish.failed("real limit"),
          }),
        },
      }),
    ]);
    const run = await engine.start({ workflowId: "names" });

    const done = await engine.completeAgentStep({
      runId: run.id,
      executionId: lastAttempt(run).executionId,
      outcome: "max_loops_exceeded",
    });

    expect(done.finishReason).toBe("reported limit");
  });
});

describe("outcomes named like Object properties", () => {
  const compile = (on: string) => () =>
    compileWorkflowYaml(`
id: inherited
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: work
    outcomes: [constructor]
    on: ${on}
`);

  it("needs a route like any other outcome", () => {
    expect(issuesOf(compile("{}"))).toEqual([
      'states.work.on: step "work": outcome "constructor" has no route',
    ]);
  });

  it("routes through * like any other outcome", async () => {
    const { engine } = createHost([compile('{ "*": skipped }')()]);
    const run = await engine.start({ workflowId: "inherited" });

    const done = await engine.completeAgentStep({
      runId: run.id,
      executionId: lastAttempt(run).executionId,
      outcome: "constructor",
    });

    expect(done.status).toBe("skipped");
  });
});

describe("integration step outcomes", () => {
  const checking = (report: string) =>
    defineWorkflow({
      id: "checking",
      on: [{ event: "manual.run", next: "check" }],
      steps: {
        check: step.integration("acme.check", {
          input: { report },
          on: {
            found: finish.success({ reason: "found" }),
            "*": finish.success({ reason: "other" }),
          },
        }),
      },
    });

  it("fails an integration that reports an outcome it does not list", async () => {
    const { engine } = createHost([checking("surprise")]);

    const run = await engine.start({ workflowId: "checking" });

    expect(run.status).toBe("failed");
    expect(run.finishReason).toContain("outcome must be one of: found, missing");
  });

  it("checks routes against the integration's list when it knows the integration", () => {
    const workflow = defineWorkflow({
      id: "checking",
      on: [{ event: "manual.run", next: "check" }],
      steps: {
        check: step.integration("acme.check", {
          on: { found: finish.success(), lost: finish.success() },
        }),
      },
    });
    const expected = [
      'states.check.on.lost: step "check": "lost" is not a declared outcome',
      'states.check.on: step "check": outcome "missing" has no route',
    ];

    expect(issuesOf(() => validateWorkflowIR(workflow, { integrations: [createAcme()] }))).toEqual(
      expected,
    );
    expect(issuesOf(() => createHost([workflow]))).toEqual(expected);
    expect(issuesOf(() => validateWorkflowIR(workflow))).toEqual([]);
  });

  it("refuses two integrations with one id, as the engine does", () => {
    const integrations = [createAcme(), createAcme()];

    expect(() => validateWorkflowIR(checking("found"), { integrations })).toThrow(
      'duplicate workflow integration id "acme"',
    );
  });
});

describe("a suspended integration that reports an outcome it does not list", () => {
  const waiting = defineWorkflow({
    id: "waiting",
    on: [{ event: "manual.run", next: "ci" }],
    steps: { ci: step.integration("acme.wait", { on: { green: finish.success() } }) },
  });
  const event = {
    id: "evt-1",
    type: "acme.ci",
    connection: "acme",
    actor: { id: "u1", login: "alice", isBot: false, isSelfApp: false },
    payload: { report: "surprise" },
    occurredAt: new Date("2026-01-01T00:00:00.000Z"),
  };

  it("fails a waiting run at once", async () => {
    const { engine } = createHost([waiting]);
    const run = await engine.start({ workflowId: "waiting" });

    await engine.ingest(event);

    const failed = (await engine.getRun(run.id))!;
    expect(failed.status).toBe("failed");
    expect(failed.finishReason).toContain("outcome must be one of: green");
    expect(lastAttempt(failed).status).toBe("failed");
  });

  it("fails a paused run when it resumes", async () => {
    const { engine } = createHost([waiting]);
    const run = await engine.start({ workflowId: "waiting" });
    await engine.pause(run.id);

    await engine.ingest(event);
    const held = (await engine.getRun(run.id))!;
    const resumed = await engine.resume(run.id);

    expect(held.status).toBe("paused");
    expect(lastAttempt(held).status).toBe("failed");
    expect(resumed.status).toBe("failed");
    expect(resumed.finishReason).toContain("outcome must be one of: green");
  });
});

describe("engine results", () => {
  const gate = defineWorkflow({
    id: "gate",
    on: [{ event: "manual.run", next: "ask" }],
    steps: {
      ask: step.gate({
        title: "Go?",
        choices: [{ id: "timeout", label: "A choice that happens to be called timeout" }],
        timeout: "1m",
        onTimeout: "check_after",
        on: { timeout: finish.failed("chose timeout") },
      }),
      check_after: step.branch({
        cases: [{ if: "steps.ask.outcome == null", next: "after" }],
        else: "failed",
      }),
      after: step.gate({
        title: "Again?",
        choices: [{ id: "go", label: "Go" }],
        on: { go: finish.success({ reason: "after" }) },
      }),
    },
  });

  const slowChild = defineWorkflow({
    id: "slow-child",
    on: [{ event: "workflow.call", next: "nap" }],
    steps: {
      nap: step.sleep({ duration: "10m", on: { done: finish.success() } }),
    },
  });

  const waits = defineWorkflow({
    id: "waits",
    on: [{ event: "manual.run", next: "ci" }],
    steps: {
      ci: step.integration("acme.wait", {
        timeout: "1m",
        onTimeout: "review",
        on: { green: finish.success() },
      }),
      review: step.workflow({
        workflow: "slow-child",
        timeout: "1m",
        on: { success: finish.success() },
        onTimeout: finish.success({ reason: "both timed out" }),
      }),
    },
  });

  it("stores a timed out gate with no outcome and follows onTimeout", async () => {
    const { engine, clock } = createHost([gate]);
    const run = await engine.start({ workflowId: "gate" });

    clock.advance(60_000);
    await engine.tick();

    const after = (await engine.getRun(run.id))!;
    expect(after.currentState).toBe("after");
    expect(after.attempts[0]).toMatchObject({ stepId: "ask", status: "timed_out" });
    expect(after.attempts[0]?.outcome).toBeUndefined();
  });

  it("does the same for integration and workflow waits", async () => {
    const { engine, clock } = createHost([slowChild, waits]);
    const run = await engine.start({ workflowId: "waits" });

    clock.advance(60_000);
    await engine.tick();
    clock.advance(60_000);
    await engine.tick();

    const done = (await engine.getRun(run.id))!;
    expect(done.finishReason).toBe("both timed out");
    expect(done.attempts.map((attempt) => [attempt.status, attempt.outcome])).toEqual([
      ["timed_out", undefined],
      ["timed_out", undefined],
    ]);
  });

  it("follows onTimeout from the stored attempt after a restart", async () => {
    const { engine, clock, store, createEngine } = createHost([gate]);
    const run = await engine.start({ workflowId: "gate" });
    // The host stops after the attempt is written and before the run moves on.
    const stopping = createEngine({
      ...store,
      async completeStepAttempt(input) {
        await store.completeStepAttempt(input);
        throw new Error("host stopped");
      },
    });
    clock.advance(60_000);
    await expect(stopping.tick()).rejects.toThrow("host stopped");

    const restarted = createEngine();
    await restarted.pause(run.id);
    const resumed = await restarted.resume(run.id);

    expect(resumed.currentState).toBe("after");
    expect(resumed.status).toBe("waiting");
  });

  it.each([
    ["the step routes back into itself", { again: "work" }],
    ["another step routes back to it", { again: "other" }],
  ])("follows onMaxLoopsExceeded when %s", async (_name, on) => {
    const { engine, runner, clock } = createHost([
      defineWorkflow({
        id: "loop",
        on: [{ event: "manual.run", next: "work" }],
        steps: {
          work: step.agent({
            prompt: "work",
            maxLoops: 2,
            outcomes: ["again"],
            onMaxLoopsExceeded: finish.failed("limit"),
            on,
          }),
          other: step.sleep({ duration: "1m", on: { done: "work" } }),
        },
      }),
    ]);
    runner.setHandler(() => ({ status: "completed", outcome: "again" }));
    const started = await engine.start({ workflowId: "loop" });

    for (let tick = 0; tick < 2; tick += 1) {
      clock.advance(60_000);
      await engine.tick();
    }

    const run = (await engine.getRun(started.id))!;
    expect(run.finishReason).toBe("limit");
    expect(runner.requests).toHaveLength(2);
  });

  it("does not catch a timeout with *", async () => {
    const { engine, clock } = createHost([
      defineWorkflow({
        id: "star-gate",
        on: [{ event: "manual.run", next: "ask" }],
        steps: {
          ask: step.gate({
            title: "Go?",
            choices: [{ id: "go", label: "Go" }],
            timeout: "1m",
            on: { "*": finish.success({ reason: "caught" }) },
          }),
        },
      }),
    ]);
    const run = await engine.start({ workflowId: "star-gate" });

    clock.advance(60_000);
    await engine.tick();

    const failed = (await engine.getRun(run.id))!;
    expect(failed.status).toBe("failed");
    expect(failed.finishReason).toBe('step "ask" timed out and has no on_timeout route');
  });
});

describe("deploy checks", () => {
  const compile = (body: string) => () =>
    compileWorkflowYaml(`
id: checked
on: [{ event: manual.run, next: work }]
states:
  work:
${body.replace(/^/gm, "    ")}
`);

  it.each([
    [
      "an on: key that is not a declared outcome",
      `kind: agent
prompt: work
outcomes: [bug]
on: { bug: success, nope: success }`,
      'states.work.on.nope: step "work": "nope" is not a declared outcome',
    ],
    [
      "a declared outcome with no route and no *",
      `kind: agent
prompt: work
outcomes: [bug, duplicate]
on: { bug: success }`,
      'states.work.on: step "work": outcome "duplicate" has no route',
    ],
    [
      "max_loops without on_max_loops_exceeded",
      `kind: agent
prompt: work
max_loops: 3
on: { ok: success }`,
      'states.work: step "work": max_loops needs on_max_loops_exceeded',
    ],
    [
      "max_loops_exceeded in on:",
      `kind: agent
prompt: work
max_loops: 3
on: { ok: success, max_loops_exceeded: failed }`,
      'states.work.on.max_loops_exceeded: step "work": "max_loops_exceeded" is not a declared outcome; route the loop limit with on_max_loops_exceeded',
    ],
    [
      "timeout in a gate's on:",
      `kind: gate
title: Go?
choices: [{ id: go, label: Go }]
timeout: 1m
on: { go: success, timeout: failed }`,
      'states.work.on.timeout: step "work": "timeout" is not a declared outcome; route a timeout with on_timeout',
    ],
    [
      "timeout in a workflow call's on:",
      `kind: workflow
workflow: child
timeout: 1m
on: { approved: success, timeout: failed }`,
      'states.work.on.timeout: step "work": "on" routes outcomes; route a timeout with on_timeout',
    ],
    [
      "timeout in an integration wait's on:",
      `kind: acme.wait
timeout: 1m
on: { green: success, timeout: failed }`,
      'states.work.on.timeout: step "work": "on" routes outcomes; route a timeout with on_timeout',
    ],
    [
      "a repeated outcome",
      `kind: agent
prompt: work
outcomes: [bug, bug]
on: { bug: success }`,
      'states.work.outcomes: step "work": duplicate outcome "bug"',
    ],
    [
      "an outcome named *",
      `kind: agent
prompt: work
outcomes: ["*"]
on: { "*": success }`,
      'states.work.outcomes: step "work": "*" is the catch-all route, not an outcome name',
    ],
  ])("refuses %s", (_name, body, issue) => {
    expect(issuesOf(compile(body))).toContain(issue);
  });

  it("refuses a gate choice and a sleep with no route", () => {
    expect(
      issuesOf(
        compile(`kind: gate
title: Go?
choices: [{ id: go, label: Go }, { id: stop, label: Stop }]
on: { go: success }`),
      ),
    ).toEqual(['states.work.on: step "work": outcome "stop" has no route']);
    expect(issuesOf(compile(`kind: sleep\nduration: 1m`))).toEqual([
      'states.work.on: step "work": outcome "done" has no route',
    ]);
  });

  it("requires the loop guard and existing targets on the route fields", () => {
    expect(
      issuesOf(
        compile(`kind: agent
prompt: work
on: { ok: work }`),
      ).join(),
    ).toContain("maxLoops and onMaxLoopsExceeded");
    expect(
      issuesOf(
        compile(`kind: agent
prompt: work
max_loops: 1
on_max_loops_exceeded: work
on_error: nowhere
on: { ok: success }`),
      ),
    ).toEqual([
      'states.work.on_error: transition target "nowhere" does not exist in states',
      'states.work.on_max_loops_exceeded: on_max_loops_exceeded on "work" cannot target itself',
    ]);
  });

  it("compiles the file keys and the TypeScript options to the same workflow", () => {
    const fromYaml = compileWorkflowYaml(`
id: same
on: [{ event: manual.run, next: rework }]
states:
  rework:
    kind: agent
    prompt: rework
    max_loops: 3
    outcomes: [pr_ready, needs_maintainer]
    on: { pr_ready: success, needs_maintainer: failed }
    on_max_loops_exceeded: skipped
`);
    const fromTypeScript = defineWorkflow({
      id: "same",
      on: [{ event: "manual.run", next: "rework" }],
      steps: {
        rework: step.agent({
          prompt: "rework",
          maxLoops: 3,
          outcomes: ["pr_ready", "needs_maintainer"],
          on: { pr_ready: "success", needs_maintainer: "failed" },
          onMaxLoopsExceeded: "skipped",
        }),
      },
    });

    expect(fromTypeScript).toEqual(fromYaml);
    expect(fromYaml.states["rework"]).toMatchObject({
      outcomes: [{ id: "pr_ready" }, { id: "needs_maintainer" }],
      onMaxLoopsExceeded: { finish: "skipped" },
    });
  });

  // `npm run typecheck` is the assertion: an unused `@ts-expect-error` fails it.
  it("types on: keys by the declared outcomes", () => {
    step.agent({
      prompt: "work",
      outcomes: ["pr_ready"],
      // @ts-expect-error -- "merged" is not a declared outcome
      on: { pr_ready: "success", merged: "success" },
    });
    step.agent("work", {
      prompt: "work",
      outcomes: ["pr_ready"],
      // @ts-expect-error -- "ok" is only the outcome of a step that declares none
      on: { ok: "success" },
    });
    step.agent({
      prompt: "work",
      // @ts-expect-error -- a step that declares no outcomes has only "ok"
      on: { pr_ready: "success" },
    });
    step.gate({
      title: "Go?",
      choices: [{ id: "go", label: "Go" }],
      // @ts-expect-error -- "timeout" is not a choice; it is routed with onTimeout
      on: { go: "success", timeout: "failed" },
    });
    // @ts-expect-error -- a sleep reports only "done"
    step.sleep({ duration: "1m", on: { ok: "success" } });
    expect(() =>
      defineTrigger({
        name: "typed",
        on: [{ event: "manual.run" }],
        run: {
          prompt: "work",
          outcomes: ["pr_ready"],
          // @ts-expect-error -- "merged" is not a declared outcome
          on: { pr_ready: "success", merged: "success" },
        },
      }),
    ).toThrow('"merged" is not a declared outcome');
  });
});

describe("steps that cannot time out", () => {
  const file = (body: string) => () =>
    compileWorkflowYaml(`
id: untimed
on: [{ event: manual.run, next: work }]
states:
  work:
${body.replace(/^/gm, "    ")}
`);

  it.each([
    ["agent", "on_timeout", "kind: agent\nprompt: work\non_timeout: failed"],
    ["agent", "on_timeout", "kind: agent\nprompt: work\nonTimeout: failed"],
    ["sleep", "on_timeout", "kind: sleep\nduration: 1m\non: { done: success }\non_timeout: failed"],
    ["sleep", "on_timeout", "kind: sleep\nduration: 1m\non: { done: success }\nonTimeout: failed"],
  ])("refuses a workflow file that sets %s %s", (kind, _field, body) => {
    expect(file(body)).toThrow(
      `cannot time out; on_timeout is for gate, integration and workflow steps`,
    );
    expect(file(body)).toThrow(kind);
  });

  it("refuses a trigger file whose run sets on_timeout", () => {
    expect(() =>
      compileWorkflowYaml(`
name: untimed
on: [{ event: manual.run }]
run:
  prompt: work
  on_timeout: failed
`),
    ).toThrow("an agent step cannot time out");
  });

  it("refuses an agent step that sets onTimeout in TypeScript", () => {
    expect(() =>
      defineTrigger({
        name: "untimed",
        on: [{ event: "manual.run" }],
        // @ts-expect-error an agent step cannot time out
        run: { prompt: "work", onTimeout: finish.failed() },
      }),
    ).toThrow("an agent step cannot time out; onTimeout is for gate, integration");
  });

  it("refuses a sleep step that sets onTimeout in TypeScript", () => {
    expect(() =>
      defineWorkflow({
        id: "untimed",
        on: [{ event: "manual.run", next: "nap" }],
        steps: {
          // @ts-expect-error a sleep step cannot time out
          nap: step.sleep({ duration: "1m", on: { done: "success" }, onTimeout: "failed" }),
        },
      }),
    ).toThrow("a sleep step cannot time out; onTimeout is for gate, integration");
  });

  it("refuses a compiled agent step that carries onTimeout", () => {
    const compiled = file("kind: agent\nprompt: work\non: { ok: success }")();
    const withTimeout = {
      ...compiled,
      states: { work: { ...compiled.states["work"], onTimeout: { finish: "failed" } } },
    };

    expect(() => validateWorkflowIR(withTimeout)).toThrow(WorkflowValidationError);
  });
});

describe("the attempt the engine writes", () => {
  const ids = { runId: "run", attemptId: "attempt", now: new Date(0) };

  it("types an outcome onto completed attempts only", () => {
    const writes: CompleteStepAttemptInput[] = [
      { ...ids, status: "completed", outcome: "ok" },
      { ...ids, status: "timed_out" },
      // @ts-expect-error a completed attempt has an outcome
      { ...ids, status: "completed" },
      // @ts-expect-error a timed out attempt has none
      { ...ids, status: "timed_out", outcome: "ok" },
      // @ts-expect-error a failed attempt has none
      { ...ids, status: "failed", outcome: "ok" },
    ];

    expect(writes).toHaveLength(5);
  });
});
