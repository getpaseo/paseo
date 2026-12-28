import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTrigger, defineWorkflow, step, terminal } from "../src/dsl.js";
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

/** `check` reports whatever `ticket` says, so a test picks the outcome through the input. */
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
  on: { "manual.run": {} },
  initial: "triage",
  steps: {
    triage: step.agent({
      prompt: "triage it",
      auth: { vault: {} },
      outcomes: ["bug", "duplicate"],
      output: z.object({ summary: z.string(), outcome: z.string().optional() }),
      on: { bug: terminal.done("bug"), duplicate: terminal.done("duplicate") },
    }),
  },
});

const undeclared = defineTrigger({
  name: "undeclared",
  on: { "manual.run": {} },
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

    expect(done.terminalReason).toBe("duplicate");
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
    expect(done.terminalReason).toBe("bug");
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

    expect(done.status).toBe("done");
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
    expect(run.terminalReason).toContain("outcome must be one of: bug, duplicate");
    expect(leases.active.size).toBe(0);
  });

  it("catches declared outcomes with *", async () => {
    const { engine } = createHost([
      defineWorkflow({
        id: "star",
        on: { "manual.run": {} },
        initial: "work",
        steps: {
          work: step.agent({
            prompt: "work",
            outcomes: ["yes", "no"],
            on: { yes: terminal.done("yes"), "*": terminal.done("other") },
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

    expect(done.terminalReason).toBe("other");
  });

  it("leaves no room for a collision with engine result names", async () => {
    const { engine } = createHost([
      defineWorkflow({
        id: "names",
        on: { "manual.run": {} },
        initial: "work",
        steps: {
          work: step.agent({
            prompt: "work",
            maxLoops: 2,
            outcomes: ["timeout", "skipped", "max_loops_exceeded"],
            on: {
              timeout: terminal.done("reported timeout"),
              skipped: terminal.done("reported skipped"),
              max_loops_exceeded: terminal.done("reported limit"),
            },
            onMaxLoopsExceeded: terminal.failed("real limit"),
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

    expect(done.terminalReason).toBe("reported limit");
  });
});

describe("outcomes named like Object properties", () => {
  const compile = (on: string) => () =>
    compileWorkflowYaml(`
id: inherited
on: { manual.run: {} }
initial: work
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
    const { engine } = createHost([compile('{ "*": cancelled }')()]);
    const run = await engine.start({ workflowId: "inherited" });

    const done = await engine.completeAgentStep({
      runId: run.id,
      executionId: lastAttempt(run).executionId,
      outcome: "constructor",
    });

    expect(done.status).toBe("cancelled");
  });
});

describe("integration step outcomes", () => {
  const checking = (report: string) =>
    defineWorkflow({
      id: "checking",
      on: { "manual.run": {} },
      initial: "check",
      steps: {
        check: step.integration("acme.check", {
          input: { report },
          on: { found: terminal.done("found"), "*": terminal.done("other") },
        }),
      },
    });

  it("fails an integration that reports an outcome it does not list", async () => {
    const { engine } = createHost([checking("surprise")]);

    const run = await engine.start({ workflowId: "checking" });

    expect(run.status).toBe("failed");
    expect(run.terminalReason).toContain("outcome must be one of: found, missing");
  });

  it("checks routes against the integration's list when it knows the integration", () => {
    const workflow = defineWorkflow({
      id: "checking",
      on: { "manual.run": {} },
      initial: "check",
      steps: {
        check: step.integration("acme.check", {
          on: { found: terminal.done(), lost: terminal.done() },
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
    on: { "manual.run": {} },
    initial: "ci",
    steps: { ci: step.integration("acme.wait", { on: { green: terminal.done() } }) },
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
    expect(failed.terminalReason).toContain("outcome must be one of: green");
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
    expect(resumed.terminalReason).toContain("outcome must be one of: green");
  });
});

describe("engine results", () => {
  const gate = defineWorkflow({
    id: "gate",
    on: { "manual.run": {} },
    initial: "ask",
    steps: {
      ask: step.gate({
        title: "Go?",
        choices: [{ id: "timeout", label: "A choice that happens to be called timeout" }],
        timeout: "1m",
        onTimeout: "after",
        on: { timeout: terminal.failed("chose timeout") },
      }),
      after: step.gate({
        title: "Again?",
        choices: [{ id: "go", label: "Go" }],
        when: "steps.ask.outcome == null",
        on: { go: terminal.done("after") },
      }),
    },
  });

  const waits = defineWorkflow({
    id: "waits",
    on: { "manual.run": {} },
    initial: "ci",
    steps: {
      ci: step.integration("acme.wait", {
        timeout: "1m",
        onTimeout: "review",
        on: { green: terminal.done() },
      }),
      review: step.waitWorkflow({
        workflow: "missing",
        outputKey: "key",
        timeout: "1m",
        onTimeout: terminal.done("both timed out"),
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
    const { engine, clock } = createHost([waits]);
    const run = await engine.start({ workflowId: "waits" });

    clock.advance(60_000);
    await engine.tick();
    clock.advance(60_000);
    await engine.tick();

    const done = (await engine.getRun(run.id))!;
    expect(done.terminalReason).toBe("both timed out");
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

  it("stores a skipped step with no outcome and follows onSkipped", async () => {
    const { engine } = createHost([
      defineWorkflow({
        id: "skip",
        on: { "manual.run": {} },
        initial: "maybe",
        steps: {
          maybe: step.agent({
            prompt: "maybe",
            when: "false",
            onSkipped: terminal.done("skipped"),
            on: { ok: terminal.failed("ran") },
          }),
        },
      }),
    ]);

    const run = await engine.start({ workflowId: "skip" });

    expect(run.terminalReason).toBe("skipped");
    expect(lastAttempt(run).status).toBe("skipped");
    expect(lastAttempt(run).outcome).toBeUndefined();
  });

  it.each([
    ["the step routes back into itself", { again: "work" }],
    ["another step routes back to it", { again: "other" }],
  ])("follows onMaxLoopsExceeded when %s", async (_name, on) => {
    const { engine, runner, clock } = createHost([
      defineWorkflow({
        id: "loop",
        on: { "manual.run": {} },
        initial: "work",
        steps: {
          work: step.agent({
            prompt: "work",
            maxLoops: 2,
            outcomes: ["again"],
            onMaxLoopsExceeded: terminal.failed("limit"),
            on,
          }),
          other: step.sleep({ duration: "1m", on: { done: "work" } }),
        },
      }),
    ]);
    runner.setHandler(() => ({ status: "completed", outcome: "again" }));
    const started = await engine.start({ workflowId: "loop" });

    // At most two sleeps come before the limit, and ticking a finished run does nothing.
    for (let tick = 0; tick < 2; tick += 1) {
      clock.advance(60_000);
      await engine.tick();
    }

    const run = (await engine.getRun(started.id))!;
    expect(run.terminalReason).toBe("limit");
    expect(runner.requests).toHaveLength(2);
  });

  // `*` is for outcomes. Each engine result has only its own field.
  it("does not catch a skip with *", async () => {
    const { engine } = createHost([
      defineWorkflow({
        id: "star-skip",
        on: { "manual.run": {} },
        initial: "maybe",
        steps: {
          maybe: step.agent({
            prompt: "maybe",
            when: "false",
            on: { "*": terminal.done("caught") },
          }),
        },
      }),
    ]);

    const run = await engine.start({ workflowId: "star-skip" });

    expect(run.status).toBe("failed");
    expect(run.terminalReason).toBe('step "maybe" was skipped and has no on_skipped route');
  });

  it("does not catch a timeout with *", async () => {
    const { engine, clock } = createHost([
      defineWorkflow({
        id: "star-gate",
        on: { "manual.run": {} },
        initial: "ask",
        steps: {
          ask: step.gate({
            title: "Go?",
            choices: [{ id: "go", label: "Go" }],
            timeout: "1m",
            on: { "*": terminal.done("caught") },
          }),
        },
      }),
    ]);
    const run = await engine.start({ workflowId: "star-gate" });

    clock.advance(60_000);
    await engine.tick();

    const failed = (await engine.getRun(run.id))!;
    expect(failed.status).toBe("failed");
    expect(failed.terminalReason).toBe('step "ask" timed out and has no on_timeout route');
  });
});

describe("deploy checks", () => {
  const compile = (body: string) => () =>
    compileWorkflowYaml(`
id: checked
on: { manual.run: {} }
initial: work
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
on: { bug: done, nope: done }`,
      'states.work.on.nope: step "work": "nope" is not a declared outcome',
    ],
    [
      "a declared outcome with no route and no *",
      `kind: agent
prompt: work
outcomes: [bug, duplicate]
on: { bug: done }`,
      'states.work.on: step "work": outcome "duplicate" has no route',
    ],
    [
      "max_loops without on_max_loops_exceeded",
      `kind: agent
prompt: work
max_loops: 3
on: { ok: done }`,
      'states.work: step "work": max_loops needs on_max_loops_exceeded',
    ],
    [
      "max_loops_exceeded in on:",
      `kind: agent
prompt: work
max_loops: 3
on: { ok: done, max_loops_exceeded: failed }`,
      'states.work.on.max_loops_exceeded: step "work": "max_loops_exceeded" is not a declared outcome; route the loop limit with on_max_loops_exceeded',
    ],
    [
      "timeout in a gate's on:",
      `kind: gate
title: Go?
choices: [{ id: go, label: Go }]
timeout: 1m
on: { go: done, timeout: failed }`,
      'states.work.on.timeout: step "work": "timeout" is not a declared outcome; route a timeout with on_timeout',
    ],
    [
      "skipped in on:",
      `kind: agent
prompt: work
when: "false"
on: { ok: done, skipped: failed }`,
      'states.work.on.skipped: step "work": "skipped" is not a declared outcome; route a skipped step with on_skipped',
    ],
    [
      "timeout in a workflow wait's on:",
      `kind: wait.workflow
workflow: child
output_key: key
timeout: 1m
on: { approved: done, timeout: failed }`,
      'states.work.on.timeout: step "work": "on" routes outcomes; route a timeout with on_timeout',
    ],
    [
      "timeout in an integration wait's on:",
      `kind: acme.wait
timeout: 1m
on: { green: done, timeout: failed }`,
      'states.work.on.timeout: step "work": "on" routes outcomes; route a timeout with on_timeout',
    ],
    [
      "a repeated outcome",
      `kind: agent
prompt: work
outcomes: [bug, bug]
on: { bug: done }`,
      'states.work.outcomes: step "work": duplicate outcome "bug"',
    ],
    [
      "an outcome named *",
      `kind: agent
prompt: work
outcomes: ["*"]
on: { "*": done }`,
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
on: { go: done }`),
      ),
    ).toEqual(['states.work.on: step "work": outcome "stop" has no route']);
    expect(issuesOf(compile(`kind: sleep\nduration: 1m`))).toEqual([
      'states.work.on: step "work": outcome "done" has no route',
    ]);
  });

  it("requires the loop guard and existing targets on the new route fields", () => {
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
when: "true"
max_loops: 1
on_max_loops_exceeded: work
on_skipped: nowhere
on: { ok: done }`),
      ),
    ).toEqual([
      'states.work.on_skipped: transition target "nowhere" does not exist in states',
      'states.work.on_max_loops_exceeded: on_max_loops_exceeded on "work" cannot target itself',
    ]);
  });

  it("compiles the file keys and the TypeScript options to the same workflow", () => {
    const fromYaml = compileWorkflowYaml(`
id: same
on: { manual.run: {} }
initial: rework
states:
  rework:
    kind: agent
    prompt: rework
    when: "true"
    max_loops: 3
    outcomes: [pr_ready, needs_maintainer]
    on: { pr_ready: done, needs_maintainer: failed }
    on_max_loops_exceeded: cancelled
    on_skipped: done
`);
    const fromTypeScript = defineWorkflow({
      id: "same",
      on: { "manual.run": {} },
      initial: "rework",
      steps: {
        rework: step.agent({
          prompt: "rework",
          when: "true",
          maxLoops: 3,
          outcomes: ["pr_ready", "needs_maintainer"],
          on: { pr_ready: "done", needs_maintainer: "failed" },
          onMaxLoopsExceeded: "cancelled",
          onSkipped: "done",
        }),
      },
    });

    expect(fromTypeScript).toEqual(fromYaml);
    expect(fromYaml.states["rework"]).toMatchObject({
      outcomes: [{ id: "pr_ready" }, { id: "needs_maintainer" }],
      onMaxLoopsExceeded: { terminal: "cancelled" },
      onSkipped: { terminal: "done" },
    });
  });

  // `npm run typecheck` is the assertion: an unused `@ts-expect-error` fails it.
  it("types on: keys by the declared outcomes", () => {
    step.agent({
      prompt: "work",
      outcomes: ["pr_ready"],
      // @ts-expect-error -- "merged" is not a declared outcome
      on: { pr_ready: "done", merged: "done" },
    });
    step.agent("work", {
      prompt: "work",
      outcomes: ["pr_ready"],
      // @ts-expect-error -- "ok" is only the outcome of a step that declares none
      on: { ok: "done" },
    });
    step.agent({
      prompt: "work",
      // @ts-expect-error -- a step that declares no outcomes has only "ok"
      on: { pr_ready: "done" },
    });
    step.gate({
      title: "Go?",
      choices: [{ id: "go", label: "Go" }],
      // @ts-expect-error -- "timeout" is not a choice; it is routed with onTimeout
      on: { go: "done", timeout: "failed" },
    });
    // @ts-expect-error -- a sleep reports only "done"
    step.sleep({ duration: "1m", on: { ok: "done" } });
    expect(() =>
      defineTrigger({
        name: "typed",
        on: { "manual.run": {} },
        run: {
          prompt: "work",
          outcomes: ["pr_ready"],
          // @ts-expect-error -- "merged" is not a declared outcome
          on: { pr_ready: "done", merged: "done" },
        },
      }),
    ).toThrow('"merged" is not a declared outcome');
  });
});

describe("steps that cannot time out", () => {
  const file = (body: string) => () =>
    compileWorkflowYaml(`
id: untimed
on: { manual.run: {} }
initial: work
states:
  work:
${body.replace(/^/gm, "    ")}
`);

  it.each([
    ["agent", "on_timeout", "kind: agent\nprompt: work\non_timeout: failed"],
    ["agent", "on_timeout", "kind: agent\nprompt: work\nonTimeout: failed"],
    ["sleep", "on_timeout", "kind: sleep\nduration: 1m\non: { done: done }\non_timeout: failed"],
    ["sleep", "on_timeout", "kind: sleep\nduration: 1m\non: { done: done }\nonTimeout: failed"],
  ])("refuses a workflow file that sets %s %s", (kind, _field, body) => {
    expect(file(body)).toThrow(
      `cannot time out; on_timeout is for gate, integration and wait_workflow steps`,
    );
    expect(file(body)).toThrow(kind);
  });

  it("refuses a trigger file whose run sets on_timeout", () => {
    expect(() =>
      compileWorkflowYaml(`
name: untimed
on: { manual.run: {} }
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
        on: { "manual.run": {} },
        // @ts-expect-error an agent step cannot time out
        run: { prompt: "work", onTimeout: terminal.failed() },
      }),
    ).toThrow("an agent step cannot time out; onTimeout is for gate, integration");
  });

  it("refuses a sleep step that sets onTimeout in TypeScript", () => {
    expect(() =>
      defineWorkflow({
        id: "untimed",
        on: { "manual.run": {} },
        initial: "nap",
        steps: {
          // @ts-expect-error a sleep step cannot time out
          nap: step.sleep({ duration: "1m", on: { done: "done" }, onTimeout: "failed" }),
        },
      }),
    ).toThrow("a sleep step cannot time out; onTimeout is for gate, integration");
  });

  it("refuses a compiled agent step that carries onTimeout", () => {
    const compiled = file("kind: agent\nprompt: work\non: { ok: done }")();
    const withTimeout = {
      ...compiled,
      states: { work: { ...compiled.states["work"], onTimeout: { terminal: "failed" } } },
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
      // @ts-expect-error a skipped attempt has none
      { ...ids, status: "skipped", outcome: "ok" },
    ];

    expect(writes).toHaveLength(5);
  });
});
