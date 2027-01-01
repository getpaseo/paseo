import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, finish, ref, step } from "../src/dsl.js";
import {
  createWorkflowEngine,
  validateWorkflowIR,
  WorkflowValidationError,
  type AgentStepStartResult,
  type WorkflowIntegration,
  type WorkflowIR,
  type WorkflowRunEnd,
  type WorkflowStore,
} from "../src/index.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
  type FakeAgentHandler,
} from "../src/testing.js";
import { compileWorkflowObject, compileWorkflowYaml } from "../src/yaml.js";

function createEngine(
  workflow: WorkflowIR,
  options: {
    readonly handler?: FakeAgentHandler;
    readonly store?: WorkflowStore;
  } = {},
) {
  const runner = createFakeAgentRunner(options.handler);
  const store = options.store ?? createMemoryWorkflowStore();
  const engine = createWorkflowEngine({
    store,
    runner,
    gates: createFakeGateSink(),
    integrations: [],
    clock: createFakeClock(),
    workflows: [JSON.parse(JSON.stringify(workflow)) as WorkflowIR],
  });
  return { engine, runner, store };
}

const completed = (output?: Record<string, string | number | boolean>): AgentStepStartResult => ({
  status: "completed",
  outcome: "ok",
  output,
});

describe("kind: branch", () => {
  const triageYaml = `
id: triage-branch
on:
  - event: manual.run
    next: triage
states:
  triage:
    kind: agent
    prompt: triage
    output:
      schema:
        type: object
        properties:
          priority:
            type: string
          draft:
            type: boolean
        required: [priority, draft]
        additionalProperties: false
    on:
      ok: decide
  decide:
    kind: branch
    cases:
      - if: "steps.triage.outputs.draft == true"
        finish: skipped
        outcome: draft_pr
        reason: PR is still a draft
        outputs:
          priority: "\${{ steps.triage.outputs.priority }}"
      - if: "steps.triage.outputs.priority == 'p0'"
        next: urgent
      - if: "steps.triage.outputs.priority == 'p3'"
        finish: success
    else: normal
  urgent:
    kind: agent
    prompt: urgent
    on:
      ok:
        finish: success
        outcome: handled_urgent
  normal:
    kind: agent
    prompt: normal
    on:
      ok: success
`;

  it("compiles the same IR from YAML and the DSL", () => {
    const dsl = defineWorkflow({
      id: "triage-branch",
      on: [{ event: "manual.run", next: "triage" }],
      steps: {
        triage: step.agent({
          prompt: "triage",
          output: z.object({ priority: z.string(), draft: z.boolean() }),
          on: { ok: "decide" },
        }),
        decide: step.branch({
          cases: [
            {
              if: "steps.triage.outputs.draft == true",
              finish: "skipped",
              outcome: "draft_pr",
              reason: "PR is still a draft",
              outputs: { priority: ref("steps.triage.outputs.priority") },
            },
            { if: "steps.triage.outputs.priority == 'p0'", next: "urgent" },
            { if: "steps.triage.outputs.priority == 'p3'", finish: "success" },
          ],
          else: "normal",
        }),
        urgent: step.agent({
          prompt: "urgent",
          on: { ok: finish.success({ outcome: "handled_urgent" }) },
        }),
        normal: step.agent({ prompt: "normal", on: { ok: "success" } }),
      },
    });

    expect(JSON.stringify(dsl)).toBe(JSON.stringify(compileWorkflowYaml(triageYaml)));
  });

  it.each([
    {
      name: "a finish case ends the run as skipped with its outcome, reason and outputs",
      triage: { priority: "p0", draft: true },
      steps: ["triage", "decide"],
      run: {
        status: "skipped",
        finishOutcome: "draft_pr",
        terminalReason: "PR is still a draft",
        terminalOutputs: { priority: "p0" },
      },
    },
    {
      name: "a next case continues at that step",
      triage: { priority: "p0", draft: false },
      steps: ["triage", "decide", "urgent"],
      run: { status: "succeeded", finishOutcome: "handled_urgent" },
    },
    {
      name: "finish: success defaults the outcome",
      triage: { priority: "p3", draft: false },
      steps: ["triage", "decide"],
      run: { status: "succeeded", finishOutcome: "success" },
    },
    {
      name: "no matching case takes else",
      triage: { priority: "p2", draft: false },
      steps: ["triage", "decide", "normal"],
      run: { status: "succeeded", finishOutcome: "success" },
    },
  ])("$name", async ({ triage, steps, run: expected }) => {
    const { engine } = createEngine(compileWorkflowYaml(triageYaml), {
      handler: (request) => completed(request.stepId === "triage" ? triage : undefined),
    });

    const run = await engine.start({ workflowId: "triage-branch" });

    expect(run).toMatchObject(expected);
    expect(run.attempts.map((attempt) => attempt.stepId)).toEqual(steps);
  });

  it("stops a branch loop at max_loops through on_max_loops_exceeded", async () => {
    const { engine } = createEngine(
      defineWorkflow({
        id: "branch-loop",
        on: [{ event: "manual.run", next: "again" }],
        steps: {
          again: step.branch({
            maxLoops: 2,
            onMaxLoopsExceeded: finish.skipped({ outcome: "loop_done" }),
            cases: [{ if: "true", next: "again" }],
            else: "failed",
          }),
        },
      }),
    );

    const run = await engine.start({ workflowId: "branch-loop" });

    expect(run).toMatchObject({ status: "skipped", finishOutcome: "loop_done" });
    expect(run.loopCounts["again"]).toBe(2);
  });

  it.each([
    ["concurrency", 1],
    ["pace", "1 / 1h"],
    ["retry", { max: 1 }],
    ["timeout", "1m"],
    ["on_timeout", "failed"],
    ["on_error", "failed"],
    ["on", { ok: "success" }],
  ])("refuses %s, which a pure decision has no use for", (key, value) => {
    const branch = { kind: "branch", cases: [{ if: "true", finish: "success" }], else: "failed" };

    expect(() =>
      compileWorkflowObject({
        id: "bad-branch",
        on: [{ event: "manual.run", next: "decide" }],
        states: { decide: { ...branch, [key]: value } },
      }),
    ).toThrow(`states.decide.${key}`);
  });

  const work = step.agent("work", { prompt: "work", on: { ok: finish.success() } });

  it.each([
    ["neither next nor finish", { cases: [{ if: "true" }], else: "failed" }, "cases.0"],
    [
      "both next and finish",
      { cases: [{ if: "true", next: "work", finish: "success" }], else: "failed" },
      "cases.0.next",
    ],
    ["no condition", { cases: [{ finish: "success" }], else: "failed" }, "cases.0.if"],
    ["no cases", { cases: [], else: "failed" }, "cases"],
    ["no else", { cases: [{ if: "true", finish: "success" }] }, "else"],
  ])("refuses a branch with %s", (_name, branch, at) => {
    expect(() =>
      compileWorkflowObject({
        id: "bad-branch",
        on: [{ event: "manual.run", next: "decide" }],
        states: {
          decide: { kind: "branch", ...branch },
          work: { kind: "agent", prompt: "work", on: { ok: "success" } },
        },
      }),
    ).toThrow(`states.decide.${at}:`);
  });

  it("refuses a case that names a step by handle and also finishes", () => {
    expect(() =>
      defineWorkflow({
        id: "bad-handle",
        on: [{ event: "manual.run", next: "decide" }],
        steps: {
          decide: step.branch({
            cases: [{ if: "true", next: work, finish: "success" }],
            else: "failed",
          }),
          work,
        },
      }),
    ).toThrow('"next" does not apply to a "finish" target');
  });

  // `npm run typecheck` is the assertion: the helpers promise a finish, never a next step.
  it("types a finish helper as a finish", () => {
    const targets = [finish.success(), finish.failed(), finish.skipped()];

    expect(targets.map((target) => target.finish)).toEqual(["success", "failed", "skipped"]);
  });

  it("refuses DSL outcome routes, which would never run", () => {
    expect(() =>
      defineWorkflow({
        id: "branch-routes",
        on: [{ event: "manual.run", next: "decide" }],
        steps: {
          decide: step.branch({ cases: [{ if: "true", finish: "success" }], else: "failed" }),
        },
        transitions: { decide: { ok: "success" } },
      }),
    ).toThrow(WorkflowValidationError);
  });
});

describe("finish targets", () => {
  const literalOne = { kind: "literal", value: 1 } as const;
  const badTargets: readonly (readonly [string, object])[] = [
    ["cancelled is not a finish", { finish: "cancelled" }],
    ["an unknown status", { finish: "done" }],
    ["an expression outcome", { finish: "success", outcome: "${{ inputs.a }}" }],
    ["the catch-all as outcome", { finish: "success", outcome: "*" }],
    ["an empty outcome", { finish: "skipped", outcome: "" }],
    ["an outcome on failed", { finish: "failed", outcome: "oops" }],
    ["outputs on failed", { finish: "failed", outputs: { a: literalOne } }],
    ["an empty reason", { finish: "skipped", reason: "" }],
    ["an unknown key", { finish: "success", surprise: true }],
    ["both next and finish", { next: "work", finish: "success" }],
  ];
  const document = (target: unknown) => ({
    id: "finish-rules",
    on: [{ event: "manual.run", next: "work" }],
    states: { work: { kind: "agent", prompt: "work", on: { ok: target } } },
  });

  it.each(badTargets)("the YAML compiler, DSL and IR validation all refuse %s", (_name, target) => {
    expect(() => compileWorkflowObject(document(target))).toThrow("states.work.on.ok");
    expect(() =>
      defineWorkflow({
        id: "finish-rules",
        on: [{ event: "manual.run", next: "work" }],
        steps: { work: step.agent({ prompt: "work", on: { ok: target as never } }) },
      }),
    ).toThrow();
    const valid = compileWorkflowObject(document("success"));
    const ir = {
      ...valid,
      states: { work: { ...valid.states["work"]!, on: { ok: target } } },
    } as unknown as WorkflowIR;
    expect(() => validateWorkflowIR(ir)).toThrow(WorkflowValidationError);
  });

  it.each(["success", "failed", "skipped"])("reserves the step name %s", (name) => {
    expect(() =>
      compileWorkflowObject({
        id: "reserved",
        on: [{ event: "manual.run", next: name }],
        states: { [name]: { kind: "agent", prompt: "work", on: { ok: "success" } } },
      }),
    ).toThrow("reserved");
  });

  it("finish: failed fails the run with its reason and no outcome", async () => {
    const { engine } = createEngine(
      defineWorkflow({
        id: "fails",
        on: [{ event: "manual.run", next: "work" }],
        steps: { work: step.agent({ prompt: "work", on: { ok: finish.failed("not mergeable") } }) },
      }),
    );

    const run = await engine.start({ workflowId: "fails" });

    expect(run).toMatchObject({ status: "failed", terminalReason: "not mergeable" });
    expect(run.finishOutcome).toBeUndefined();
  });
});

describe("steps.<id>.status and steps.<id>.error", () => {
  it("describe the latest attempt and keep the earlier outcome and outputs", async () => {
    const workflow = compileWorkflowYaml(`
id: retried
on: [{ event: manual.run, next: work }]
states:
  work:
    kind: agent
    prompt: work
    outcomes: [again]
    max_loops: 3
    on_max_loops_exceeded: failed
    on: { again: work }
    on_error: report
  report:
    kind: branch
    cases:
      - if: "steps.work.status == 'failed'"
        finish: success
        outputs:
          error: "\${{ steps.work.error }}"
          outcome: "\${{ steps.work.outcome }}"
          draft: "\${{ steps.work.outputs.draft }}"
    else: failed
`);
    let attempts = 0;
    const { engine } = createEngine(workflow, {
      handler: () => {
        attempts += 1;
        return attempts === 1
          ? { status: "completed", outcome: "again", output: { draft: "v1" } }
          : { status: "failed", error: "boom" };
      },
    });

    const run = await engine.start({ workflowId: "retried" });

    expect(run.terminalOutputs).toEqual({ error: "boom", outcome: "again", draft: "v1" });
  });
});

describe("removed step language", () => {
  const agent = { kind: "agent", prompt: "work", on: { ok: "success" } };
  const gate = {
    kind: "gate",
    title: "Go?",
    choices: [{ id: "go", label: "Go" }],
    on: { go: "success" },
  };

  it.each([
    ["when on an agent step", { ...agent, when: "true" }, "kind: branch"],
    ["if on an agent step", { ...agent, if: "true" }, "kind: branch"],
    ["when on a gate step", { ...gate, when: "true" }, "kind: branch"],
    ["on_skipped", { ...agent, on_skipped: "success" }, "kind: branch"],
    ["a terminal target", { ...agent, on: { ok: { terminal: "done" } } }, "finish"],
  ])("refuses %s and says what replaces it", (_name, state, replacement) => {
    expect(() =>
      compileWorkflowObject({
        id: "removed",
        on: [{ event: "manual.run", next: "work" }],
        states: { work: state },
      }),
    ).toThrow(replacement);
  });

  it.each(["when", "onSkipped"])("refuses %s from an untyped DSL caller", (key) => {
    expect(() =>
      defineWorkflow({
        id: "removed-dsl",
        on: [{ event: "manual.run", next: "work" }],
        steps: { work: step.agent({ prompt: "work", on: { ok: "success" }, [key]: "true" }) },
      }),
    ).toThrow("branch");
  });
});

describe("step output paths", () => {
  const closed = (properties: object) => ({
    type: "object",
    properties,
    additionalProperties: false,
  });
  const text = { type: "string" };

  const reading = (schema: object, path: string) => () =>
    compileWorkflowObject({
      id: "paths",
      on: [{ event: "manual.run", next: "triage" }],
      states: {
        triage: {
          kind: "agent",
          prompt: "triage",
          output: { schema },
          on: { ok: "decide" },
        },
        decide: {
          kind: "branch",
          cases: [{ if: `steps.triage.outputs.${path} == 'x'`, finish: "success" }],
          else: "failed",
        },
      },
    });

  it.each([
    ["a closed object", closed({ priority: text }), "priorty"],
    ["an object that lists properties", { type: "object", properties: { a: text } }, "typo"],
    ["a nested object", closed({ meta: closed({ owner: text }) }), "meta.ownr"],
    ["a closed object without properties", { type: "object", additionalProperties: false }, "a"],
    [
      "a $ref",
      { ...closed({ meta: { $ref: "#/$defs/meta" } }), $defs: { meta: closed({ owner: text }) } },
      "meta.ownr",
    ],
    ["a schema that refers to itself", closed({ child: { $ref: "#" }, name: text }), "child.nmae"],
    [
      "the values of an open map",
      { type: "object", additionalProperties: closed({ owner: text }) },
      "anyone.ownr",
    ],
  ])("catches a typo in %s", (_name, schema, path) => {
    expect(reading(schema, path)).toThrow("is not declared");
  });

  it.each([
    ["a declared property", closed({ priority: text }), "priority"],
    ["an open object", { ...closed({ a: text }), additionalProperties: true }, "extra"],
    ["a map", { type: "object", additionalProperties: text }, "anything"],
    ["an untyped schema", {}, "anything"],
    ["a nullable object", closed({ meta: { type: ["object", "null"] } }), "meta.owner"],
    ["allOf", { type: "object", allOf: [closed({ a: text }), { type: "object" }] }, "a"],
    [
      "two allOf branches describing one property",
      {
        type: "object",
        allOf: [
          { type: "object", properties: { meta: { type: "object", properties: { a: text } } } },
          { type: "object", properties: { meta: { type: "object", properties: { b: text } } } },
        ],
      },
      "meta.a",
    ],
    [
      "properties beside anyOf",
      {
        type: "object",
        properties: { a: text },
        anyOf: [{ type: "object", properties: { extra: text } }],
      },
      "extra",
    ],
    [
      "properties beside oneOf",
      {
        type: "object",
        properties: { kind: text },
        oneOf: [{ type: "object", properties: { extra: text } }],
      },
      "extra",
    ],
    [
      "a pattern-only schema",
      { type: "object", patternProperties: { "^label_": text }, additionalProperties: false },
      "label_build",
    ],
    [
      "a $ref with its own constraints",
      {
        ...closed({ meta: { $ref: "#/$defs/meta", type: "object", properties: { b: text } } }),
        $defs: { meta: { type: "object" } },
      },
      "meta.b",
    ],
    [
      "a nested $id with definitions of its own",
      {
        type: "object",
        definitions: { item: closed({ outer: text }) },
        properties: {
          nested: {
            $id: "https://example.com/nested",
            type: "object",
            definitions: { item: closed({ inner: text }) },
            properties: { item: { $ref: "#/definitions/item" } },
          },
        },
      },
      "nested.item.inner",
    ],
  ])("accepts a path through %s", (_name, schema, path) => {
    expect(reading(schema, path)).not.toThrow();
  });

  const validateReading = (outputSchema: z.ZodType, field: string) => () => {
    const acme: WorkflowIntegration = {
      id: "acme",
      steps: {
        inspect: {
          inputSchema: z.object({}),
          outputSchema,
          outcomes: ["ok"],
          async execute() {
            return { status: "completed", outcome: "ok", output: { head_sha: "abc" } };
          },
        },
      },
    };
    const ir = defineWorkflow({
      id: "integration-output-paths",
      on: [{ event: "manual.run", next: "inspect" }],
      steps: {
        inspect: step.integration("acme.inspect", { on: { ok: "decide" } }),
        decide: step.branch({
          cases: [{ if: `steps.inspect.outputs.${field} == 'abc'`, finish: "success" }],
          else: "failed",
        }),
      },
    });
    validateWorkflowIR(ir, { integrations: [acme] });
  };

  it.each([
    ["", z.object({ head_sha: z.string() })],
    [" with a field JSON Schema cannot express", z.object({ head_sha: z.string(), at: z.date() })],
  ])("checks an integration output schema%s", (_name, outputSchema) => {
    expect(validateReading(outputSchema, "head_sah")).toThrow("head_sah");
  });

  // The run keeps an output as the integration returned it, not as parsing reshapes it.
  it.each([
    [
      "a pipe that drops a field",
      z
        .object({ head_sha: z.string(), tag: z.string() })
        .transform(({ head_sha }) => ({ head_sha }))
        .pipe(z.object({ head_sha: z.string() })),
      "tag",
    ],
    [
      "a pipe into a record",
      z
        .object({ head_sha: z.string() })
        .transform((output): Record<string, string> => output)
        .pipe(z.record(z.string(), z.string())),
      "tag",
    ],
    [
      "a preprocess",
      z.object({
        meta: z.preprocess(() => ({ name: "x" }), z.object({ name: z.string() })),
      }),
      "meta.raw",
    ],
    ["a catch", z.object({ head_sha: z.string() }).catch({ head_sha: "" }), "tag"],
  ])("accepts any path through %s in an integration output schema", (_name, outputSchema, path) => {
    expect(validateReading(outputSchema, path)).not.toThrow();
  });
});

describe("the memory store", () => {
  async function endedRun() {
    const store = createMemoryWorkflowStore();
    const now = new Date("2027-01-01T00:00:00.000Z");
    const accepted = await store.acceptRun({
      workflowId: "w",
      initialState: "work",
      inputs: {},
      onConflict: { active: "keep", success: "replace" },
      now,
    });
    if (accepted.action !== "started") {
      throw new Error("expected a new run");
    }
    const runId = accepted.run.id;
    const attempt = (await store.beginStepAttempt({
      runId,
      stepId: "work",
      incrementLoop: true,
      now,
    }))!;
    return { store, runId, attemptId: attempt.id, now };
  }

  const ends: WorkflowRunEnd[] = [
    { status: "succeeded", finishOutcome: "success" },
    { status: "failed" },
    { status: "skipped", finishOutcome: "skipped" },
    { status: "cancelled" },
  ];

  it.each(ends)("changes neither a $status run nor its attempts", async (end) => {
    const { store, runId, attemptId, now } = await endedRun();
    const { status } = end;
    await store.finishRun({ runId, expectedStatus: ["running"], now, ...end });
    const ended = await store.loadRun(runId);

    await store.transitionRun({
      runId,
      expectedStatus: ["running", "waiting", status],
      status: "running",
      currentState: "other",
      now,
    });
    const again = await store.finishRun({
      runId,
      expectedStatus: [status],
      status: "failed",
      now,
    });
    expect(again).toBeUndefined();
    await store.completeStepAttempt({
      runId,
      attemptId,
      status: "completed",
      outcome: "ok",
      now,
    });

    expect(await store.loadRun(runId)).toEqual(ended);
  });

  it("does not rewrite an attempt that already ended", async () => {
    const { store, runId, attemptId, now } = await endedRun();
    await store.completeStepAttempt({ runId, attemptId, status: "cancelled", error: "stop", now });

    await store.completeStepAttempt({ runId, attemptId, status: "completed", outcome: "ok", now });

    const run = await store.loadRun(runId);
    expect(run?.attempts[0]).toMatchObject({ status: "cancelled", error: "stop" });
  });
});

describe("a run taken away while its branch step completes", () => {
  const guarded = () =>
    compileWorkflowYaml(`
id: guarded
on: [{ event: manual.run, next: decide }]
states:
  decide:
    kind: branch
    cases: [{ if: "true", next: work }]
    else: failed
  work:
    kind: agent
    prompt: work
    on: { ok: success }
`);

  /** Runs `interrupt` once, just before or just after the store saves the branch's end. */
  function startInterrupted(
    moment: "before" | "after",
    interrupt: (
      engine: ReturnType<typeof createEngine>["engine"],
      runId: string,
      store: WorkflowStore,
    ) => unknown,
  ) {
    const memory = createMemoryWorkflowStore();
    let interrupted = false;
    const store: WorkflowStore = {
      ...memory,
      async completeStepAttempt(input) {
        const first = !interrupted;
        interrupted = true;
        if (first && moment === "before") {
          await interrupt(host.engine, input.runId, memory);
        }
        const saved = await memory.completeStepAttempt(input);
        if (first && moment === "after") {
          await interrupt(host.engine, input.runId, memory);
        }
        return saved;
      },
    };
    const host = createEngine(guarded(), { store });
    return { ...host, start: () => host.engine.start({ workflowId: "guarded" }) };
  }

  it.each(["before", "after"] as const)(
    "stays cancelled when cancelled %s the branch is saved",
    async (moment) => {
      const host = startInterrupted(moment, (engine, runId) => engine.cancel(runId));

      const run = await host.start();

      expect(run.status).toBe("cancelled");
      expect(run.attempts.map((attempt) => attempt.stepId)).toEqual(["decide"]);
      expect(host.runner.requests).toEqual([]);
    },
  );

  it.each(["before", "after"] as const)(
    "stays paused when paused %s the branch is saved, and continues on resume",
    async (moment) => {
      const host = startInterrupted(moment, (engine, runId) => engine.pause(runId));

      const run = await host.start();

      expect(run.status).toBe("paused");
      expect(host.runner.requests).toEqual([]);

      const resumed = await host.engine.resume(run.id);

      expect(resumed.status).toBe("succeeded");
      expect(host.runner.requests.map((request) => request.stepId)).toEqual(["work"]);
    },
  );

  it("continues when the pause had read the run while it was still waiting", async () => {
    const host = startInterrupted("after", (_engine, runId, store) =>
      store.transitionRun({
        runId,
        expectedStatus: ["running", "waiting"],
        status: "paused",
        pausedFromStatus: "waiting",
        now: new Date(0),
      }),
    );
    const run = await host.start();

    const resumed = await host.engine.resume(run.id);

    expect(resumed.status).toBe("succeeded");
  });
});

describe("a run that ended while it was being cancelled", () => {
  it("keeps the end that landed first", async () => {
    const memory = createMemoryWorkflowStore();
    const store: WorkflowStore = {
      ...memory,
      async finishRun(input) {
        // The run succeeds after the cancel has read it and before the cancel writes.
        if (input.status === "cancelled") {
          await memory.finishRun({ ...input, status: "succeeded", finishOutcome: "success" });
        }
        return memory.finishRun(input);
      },
    };
    const workflow = defineWorkflow({
      id: "races",
      on: [{ event: "manual.run", next: "work" }],
      steps: { work: step.agent({ prompt: "work", on: { ok: finish.success() } }) },
    });
    const { engine } = createEngine(workflow, {
      store,
      handler: () => ({ status: "running" }),
    });
    const run = await engine.start({ workflowId: "races" });

    const cancelled = await engine.cancel(run.id);

    expect(cancelled.status).toBe("succeeded");
  });
});
