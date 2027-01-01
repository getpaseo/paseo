import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  compileWorkflow,
  defineTrigger,
  defineWorkflow,
  expr,
  ref,
  step,
  finish,
  tpl,
} from "../src/dsl.js";
import {
  createWorkflowEngine,
  type JsonObject,
  type NormalizedIntegrationEvent,
  type WorkflowIntegration,
  type WorkflowIR,
} from "../src/index.js";
import { validateWorkflowIR, WorkflowValidationError } from "../src/ir.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml, WorkflowYamlError } from "../src/yaml.js";

function makeEvent(
  type: string,
  payload: JsonObject,
  options: { readonly connection?: string; readonly id?: string } = {},
): NormalizedIntegrationEvent {
  return {
    id: options.id ?? `evt_${Math.random().toString(36).slice(2)}`,
    type,
    connection: options.connection,
    payload,
    occurredAt: new Date("2026-06-01T00:00:00.000Z"),
  };
}

function issuesOf(fn: () => unknown): { path: string; message: string }[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof WorkflowValidationError) {
      return [...error.issues];
    }
    throw error;
  }
  throw new Error("expected WorkflowValidationError");
}

function createTestHost(
  workflows: readonly WorkflowIR[],
  integrations: readonly WorkflowIntegration[] = [],
) {
  const clock = createFakeClock();
  const store = createMemoryWorkflowStore();
  const runner = createFakeAgentRunner();
  const engine = createWorkflowEngine({
    store,
    runner,
    gates: createFakeGateSink(),
    integrations,
    clock,
    workflows,
  });
  return { engine, runner, store, clock };
}

describe("multi-trigger compilation", () => {
  it("compiles multi-trigger YAML and handle-first TS DSL to byte-identical IR without top-level initial", () => {
    const triage = step.agent("triage", {
      prompt: tpl`Triage #${ref("event.number")}`,
      output: z.object({ summary: z.string() }),
      on: { ok: "diagnose" },
    });
    const diagnose = step.agent("diagnose", {
      prompt: tpl`Diagnose #${ref("event.number")}: ${expr.coalesce(ref("steps.triage.outputs.summary"), "none")}`,
      on: { ok: finish.success() },
    });

    const dslIR = defineWorkflow({
      id: "acme-issue",
      on: [
        {
          event: "acme.issue_created",
          connection: "acme-main",
          filters: { repo: "acme/widget" },
          next: triage,
        },
        {
          event: "acme.issue_created",
          connection: "acme-other",
          next: diagnose,
        },
        {
          event: "manual.run",
          next: "diagnose",
        },
      ],
    });

    const yamlIR = compileWorkflowYaml(`
version: 2
name: acme-issue
on:
  - event: acme.issue_created
    connection: acme-main
    filters:
      repo: acme/widget
    next: triage
  - event: acme.issue_created
    connection: acme-other
    next: diagnose
  - event: manual.run
    next: diagnose
states:
  triage:
    kind: agent
    prompt: "Triage #\${{ event.number }}"
    output:
      schema:
        type: object
        properties:
          summary:
            type: string
        required: [summary]
        additionalProperties: false
    on:
      ok: diagnose
  diagnose:
    kind: agent
    prompt: "Diagnose #\${{ event.number }}: \${{ steps.triage.outputs.summary ?? 'none' }}"
    on:
      ok: success
`);

    expect(JSON.stringify(dslIR)).toBe(JSON.stringify(yamlIR));
    expect("initial" in yamlIR).toBe(false);
    expect(yamlIR.on).toEqual([
      {
        event: "acme.issue_created",
        connection: "acme-main",
        filters: { repo: "acme/widget" },
        next: "triage",
      },
      {
        event: "acme.issue_created",
        connection: "acme-other",
        next: "diagnose",
      },
      {
        event: "manual.run",
        next: "diagnose",
      },
    ]);
    expect(Object.keys(yamlIR.states)).toEqual(["triage", "diagnose"]);
  });

  it("compiles single-state run shorthand list without next identically from YAML and DSL", () => {
    const dslIR = defineTrigger({
      name: "acme-short",
      on: [
        { event: "manual.run" },
        { event: "acme.ping", connection: "acme-main", filters: { repo: "acme/widget" } },
      ],
      run: { prompt: "hi" },
    });

    const yamlIR = compileWorkflowYaml(`
name: acme-short
on:
  - event: manual.run
  - event: acme.ping
    connection: acme-main
    filters:
      repo: acme/widget
run:
  prompt: hi
`);

    expect(JSON.stringify(dslIR)).toBe(JSON.stringify(yamlIR));
    expect(yamlIR.on).toEqual([
      { event: "manual.run", next: "run" },
      {
        event: "acme.ping",
        connection: "acme-main",
        filters: { repo: "acme/widget" },
        next: "run",
      },
    ]);
  });

  it("rejects map-shaped on in YAML and DSL", () => {
    expect(() =>
      compileWorkflowYaml(`
name: old-map
on:
  manual.run: {}
run:
  prompt: hi
`),
    ).toThrow(WorkflowYamlError);

    expect(() =>
      defineWorkflow({
        id: "old-map",
        on: { "manual.run": {} } as never,
        steps: { work: step.agent({ prompt: "hi", on: { ok: finish.success() } }) },
      }),
    ).toThrow(WorkflowValidationError);
  });

  it("rejects next on single-state run shorthand triggers in YAML", () => {
    expect(() =>
      compileWorkflowYaml(`
name: bad-shorthand
on:
  - event: manual.run
    next: run
run:
  prompt: hi
`),
    ).toThrow(WorkflowYamlError);
  });
});

describe("multi-trigger static validation", () => {
  const baseStates = {
    a: {
      id: "a",
      kind: "agent",
      prompt: { kind: "literal", value: "a" },
      on: { ok: { finish: "success" } },
    },
    b: {
      id: "b",
      kind: "agent",
      prompt: { kind: "literal", value: "b" },
      on: { ok: { finish: "success" } },
    },
  };

  it("rejects non-list or empty on", () => {
    expect(
      issuesOf(() =>
        validateWorkflowIR({
          version: 1,
          id: "empty-on",
          enabled: true,
          on: [],
          states: baseStates,
        }),
      ).map((i) => i.path),
    ).toContain("on");

    expect(
      issuesOf(() =>
        validateWorkflowIR({
          version: 1,
          id: "map-on",
          enabled: true,
          on: { "manual.run": {} },
          states: baseStates,
        }),
      ).map((i) => i.path),
    ).toContain("on");
  });

  it("rejects legacy top-level initial field on WorkflowIR", () => {
    expect(() =>
      validateWorkflowIR({
        version: 1,
        id: "has-initial",
        enabled: true,
        on: [{ event: "manual.run", next: "a" }],
        initial: "a",
        states: baseStates,
      }),
    ).toThrow(WorkflowValidationError);
  });

  it("rejects triggers whose next step does not exist in states", () => {
    const issues = issuesOf(() =>
      defineWorkflow({
        id: "missing-next",
        on: [
          { event: "acme.a", next: "a" },
          { event: "acme.b", next: "ghost" },
        ],
        steps: {
          a: step.agent({ prompt: "a", on: { ok: finish.success() } }),
        },
      }),
    );
    expect(issues).toEqual([
      { path: "on.1.next", message: 'step "ghost" does not exist in states' },
    ]);
  });

  it("rejects shadowed triggers including empty filters and duplicate manual.run", () => {
    const shadowedByUnconditioned = issuesOf(() =>
      defineWorkflow({
        id: "shadowed",
        on: [
          { event: "acme.issue", next: "a" },
          { event: "acme.issue", filters: { repo: "acme/widget" }, next: "b" },
        ],
        steps: {
          a: step.agent({ prompt: "a", on: { ok: finish.success() } }),
          b: step.agent({ prompt: "b", on: { ok: finish.success() } }),
        },
      }),
    );
    expect(shadowedByUnconditioned).toEqual([
      {
        path: "on.1",
        message: 'never runs: an earlier "acme.issue" trigger always matches first',
      },
    ]);

    const shadowedByEmptyFilters = issuesOf(() =>
      defineWorkflow({
        id: "shadowed-empty-filters",
        on: [
          { event: "acme.issue", filters: {}, next: "a" },
          { event: "acme.issue", connection: "acme-main", next: "b" },
        ],
        steps: {
          a: step.agent({ prompt: "a", on: { ok: finish.success() } }),
          b: step.agent({ prompt: "b", on: { ok: finish.success() } }),
        },
      }),
    );
    expect(shadowedByEmptyFilters[0]?.path).toBe("on.1");

    const duplicateManual = issuesOf(() =>
      defineWorkflow({
        id: "dup-manual",
        on: [
          { event: "manual.run", next: "a" },
          { event: "manual.run", next: "b" },
        ],
        steps: {
          a: step.agent({ prompt: "a", on: { ok: finish.success() } }),
          b: step.agent({ prompt: "b", on: { ok: finish.success() } }),
        },
      }),
    );
    expect(duplicateManual).toEqual([
      {
        path: "on.1",
        message: 'never runs: an earlier "manual.run" trigger always matches first',
      },
    ]);
  });

  it("allows multiple triggers on the same event when earlier triggers are constrained", () => {
    const ir = defineWorkflow({
      id: "multi-same-event",
      on: [
        { event: "acme.issue", connection: "conn-a", next: "a" },
        { event: "acme.issue", filters: { label: "fast" }, next: "b" },
        { event: "acme.issue", next: "a" },
      ],
      steps: {
        a: step.agent({ prompt: "a", on: { ok: finish.success() } }),
        b: step.agent({ prompt: "b", on: { ok: finish.success() } }),
      },
    });
    expect(ir.on).toHaveLength(3);
  });

  it("validates unguarded cycles reachable from a secondary trigger entry step", () => {
    expect(() =>
      defineWorkflow({
        id: "secondary-cycle",
        on: [
          { event: "acme.safe", next: "safe" },
          { event: "acme.loop", next: "loop_a" },
        ],
        steps: {
          safe: step.agent({ prompt: "safe", on: { ok: finish.success() } }),
          loop_a: step.agent({ prompt: "a", on: { ok: "loop_b" } }),
          loop_b: step.agent({ prompt: "b", on: { ok: "loop_a" } }),
        },
      }),
    ).toThrowError(/unguarded cycle/i);
  });
});

describe("multi-trigger runtime routing", () => {
  const twoEntryWorkflow = compileWorkflow(
    defineWorkflow({
      id: "multi-entry",
      on: [
        { event: "acme.created", next: "triage" },
        { event: "acme.labeled", filters: { label: "fast-track" }, next: "diagnose" },
        { event: "acme.labeled", filters: { label: "escalate" }, next: "escalate" },
        { event: "acme.labeled", next: "triage" },
        { event: "manual.run", next: "diagnose" },
      ],
      steps: {
        triage: step.agent({
          prompt: "triage",
          output: z.object({ summary: z.string() }),
          on: { ok: "diagnose" },
        }),
        diagnose: step.agent({
          prompt: tpl`diagnose:${expr.coalesce(ref("steps.triage.outputs.summary"), "fallback")}`,
          on: { ok: finish.success("diagnosed") },
        }),
        escalate: step.agent({
          prompt: "escalate",
          on: { ok: finish.success("escalated") },
        }),
      },
    }),
  );

  it("starts runs at different steps depending on the matched trigger", async () => {
    const { engine, runner } = createTestHost([twoEntryWorkflow]);
    runner.setHandler((req) => {
      if (req.stepId === "triage") {
        return { status: "completed", outcome: "ok", output: { summary: "confirmed bug" } };
      }
      return { status: "completed", outcome: "ok" };
    });

    const created = await engine.ingest(makeEvent("acme.created", {}));
    expect(created.matchedRuns).toHaveLength(1);
    expect(created.matchedRuns[0]?.attempts.map((a) => a.stepId)).toEqual(["triage", "diagnose"]);
    expect(runner.requests[1]?.prompt).toBe("diagnose:confirmed bug");

    const fast = await engine.ingest(makeEvent("acme.labeled", { label: "fast-track" }));
    expect(fast.matchedRuns).toHaveLength(1);
    expect(fast.matchedRuns[0]?.attempts.map((a) => a.stepId)).toEqual(["diagnose"]);
    expect(runner.requests[2]?.prompt).toBe("diagnose:fallback");

    const manual = await engine.start({ workflowId: "multi-entry" });
    expect(manual.attempts.map((a) => a.stepId)).toEqual(["diagnose"]);
    expect(runner.requests[3]?.prompt).toBe("diagnose:fallback");
  });

  it("uses declaration-order first-match-wins for multiple triggers on the same event", async () => {
    const orderedWorkflow = compileWorkflow(
      defineWorkflow({
        id: "ordered",
        on: [
          {
            event: "acme.issue",
            filters: { repo: "acme/widget", label: "bug" },
            next: "first",
          },
          {
            event: "acme.issue",
            filters: { repo: "acme/widget" },
            next: "second",
          },
          {
            event: "acme.issue",
            next: "fallback",
          },
        ],
        steps: {
          first: step.agent({ prompt: "first", on: { ok: finish.success("first") } }),
          second: step.agent({ prompt: "second", on: { ok: finish.success("second") } }),
          fallback: step.agent({ prompt: "fallback", on: { ok: finish.success("fallback") } }),
        },
      }),
    );

    const { engine } = createTestHost([orderedWorkflow]);

    const both = await engine.ingest(
      makeEvent("acme.issue", { repo: "acme/widget", label: "bug" }),
    );
    expect(both.matchedRuns).toHaveLength(1);
    expect(both.matchedRuns[0]?.terminalReason).toBe("first");

    const repoOnly = await engine.ingest(
      makeEvent("acme.issue", { repo: "acme/widget", label: "docs" }),
    );
    expect(repoOnly.matchedRuns).toHaveLength(1);
    expect(repoOnly.matchedRuns[0]?.terminalReason).toBe("second");

    const other = await engine.ingest(makeEvent("acme.issue", { repo: "other/repo" }));
    expect(other.matchedRuns).toHaveLength(1);
    expect(other.matchedRuns[0]?.terminalReason).toBe("fallback");
  });

  it("throws when engine.start has no manual.run trigger or no matching event trigger", async () => {
    const noManual = compileWorkflow(
      defineWorkflow({
        id: "event-only",
        on: [{ event: "acme.ping", connection: "acme-main", next: "work" }],
        steps: {
          work: step.agent({ prompt: "work", on: { ok: finish.success() } }),
        },
      }),
    );

    const { engine } = createTestHost([noManual]);

    await expect(engine.start({ workflowId: "event-only" })).rejects.toThrow(
      'workflow "event-only" has no trigger for manual.run',
    );
    await expect(
      engine.start({
        workflowId: "event-only",
        event: makeEvent("acme.other", {}, { connection: "acme-main" }),
      }),
    ).rejects.toThrow('workflow "event-only" has no trigger for acme.other');
    await expect(
      engine.start({
        workflowId: "event-only",
        event: makeEvent("acme.ping", {}, { connection: "wrong-conn" }),
      }),
    ).rejects.toThrow('workflow "event-only" has no trigger for acme.ping');

    const matched = await engine.start({
      workflowId: "event-only",
      event: makeEvent("acme.ping", {}, { connection: "acme-main" }),
    });
    expect(matched.status).toBe("succeeded");
  });

  it("skips disabled workflows during ingest while allowing explicit engine.start", async () => {
    const disabled = compileWorkflow(
      defineWorkflow({
        id: "disabled-wf",
        enabled: false,
        on: [
          { event: "acme.ping", next: "work" },
          { event: "manual.run", next: "work" },
        ],
        steps: {
          work: step.agent({ prompt: "work", on: { ok: finish.success("ok") } }),
        },
      }),
    );

    const { engine } = createTestHost([disabled]);

    const ingested = await engine.ingest(makeEvent("acme.ping", {}));
    expect(ingested.matchedRuns).toHaveLength(0);

    const started = await engine.start({ workflowId: "disabled-wf" });
    expect(started.status).toBe("succeeded");
  });

  it("fails the parent run cleanly when wait_workflow dispatchIfMissing targets an event-only child", async () => {
    const child = compileWorkflow(
      defineWorkflow({
        id: "event-only-child",
        on: [{ event: "acme.ping", next: "work" }],
        steps: {
          work: step.agent({ prompt: "work", on: { ok: finish.success() } }),
        },
        publish: { key: "child-key", payload: { verdict: "ok" } },
      }),
    );
    const parent = compileWorkflow(
      defineWorkflow({
        id: "parent-wf",
        on: [{ event: "manual.run", next: "wait_child" }],
        steps: {
          wait_child: step.waitWorkflow({
            workflow: "event-only-child",
            outputKey: "child-key",
            dispatchIfMissing: true,
            on: { ok: finish.success() },
          }),
        },
      }),
    );

    const baseStore = createMemoryWorkflowStore();
    let suspendCalls = 0;
    const store = {
      ...baseStore,
      async suspendStepAttempt(...args: Parameters<typeof baseStore.suspendStepAttempt>) {
        suspendCalls += 1;
        return baseStore.suspendStepAttempt(...args);
      },
    };
    const engine = createWorkflowEngine({
      store,
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [child, parent],
    });

    const run = await engine.start({ workflowId: "parent-wf" });
    expect(suspendCalls).toBe(0);
    expect(run.status).toBe("failed");
    expect(run.terminalReason).toBe('workflow "event-only-child" has no trigger for manual.run');

    const stored = await store.loadRun(run.id);
    expect(stored?.status).toBe("failed");
    expect(stored?.attempts[0]?.status).toBe("failed");
    expect(stored?.attempts[0]?.error).toBe(
      'workflow "event-only-child" has no trigger for manual.run',
    );
    expect(await store.listSuspendedWaits()).toHaveLength(0);
  });

  it("preserves failed wait_workflow child dispatch when resume completes before the failure write", async () => {
    const child = compileWorkflow(
      defineWorkflow({
        id: "manual-child",
        on: [{ event: "manual.run", next: "work" }],
        steps: {
          work: step.agent({ prompt: "work", on: { ok: finish.success() } }),
        },
        publish: { key: "child-key", payload: { verdict: "ok" } },
      }),
    );
    const parent = compileWorkflow(
      defineWorkflow({
        id: "parent-wf",
        on: [{ event: "manual.run", next: "wait_child" }],
        steps: {
          wait_child: step.waitWorkflow({
            workflow: "manual-child",
            outputKey: "child-key",
            dispatchIfMissing: true,
            on: { ok: finish.success() },
          }),
        },
      }),
    );

    const store = createMemoryWorkflowStore();
    let paused = false;
    let parentRunId = "";
    let markFailureEntered!: () => void;
    const failureEntered = new Promise<void>((resolve) => {
      markFailureEntered = resolve;
    });
    let releaseFailure!: () => void;
    const failureGate = new Promise<void>((resolve) => {
      releaseFailure = resolve;
    });

    const engine = createWorkflowEngine({
      store: {
        ...store,
        async acceptRun(input) {
          if (input.workflowId === "manual-child") {
            throw new Error("child accept failed");
          }
          return store.acceptRun(input);
        },
        async suspendStepAttempt(...args) {
          const suspended = await store.suspendStepAttempt(...args);
          if (suspended !== undefined && !paused) {
            paused = true;
            parentRunId = suspended.runId;
            await engine.pause(suspended.runId);
          }
          return suspended;
        },
        async completeStepAttempt(input) {
          if (input.status === "failed") {
            markFailureEntered();
            await failureGate;
          }
          return store.completeStepAttempt(input);
        },
      },
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [child, parent],
    });

    const startPromise = engine.start({ workflowId: "parent-wf" });
    await failureEntered;

    // Resume runs while the failure write is held, restoring `waiting` before failure lands.
    const resumed = await engine.resume(parentRunId);
    expect(resumed.status).toBe("waiting");

    releaseFailure();
    const finalRun = await startPromise;
    expect(finalRun.status).toBe("failed");
    expect(finalRun.terminalReason).toBe("child accept failed");
    expect((await store.loadRun(parentRunId))?.status).toBe("failed");
    expect(await store.listSuspendedWaits()).toHaveLength(0);
  });

  it("settles a failed wait_workflow child dispatch that lands during resume's output lookup", async () => {
    const child = compileWorkflow(
      defineWorkflow({
        id: "manual-child",
        on: [{ event: "manual.run", next: "work" }],
        steps: {
          work: step.agent({ prompt: "work", on: { ok: finish.success() } }),
        },
        publish: { key: "child-key", payload: { verdict: "ok" } },
      }),
    );
    const parent = compileWorkflow(
      defineWorkflow({
        id: "parent-wf",
        on: [{ event: "manual.run", next: "wait_child" }],
        steps: {
          wait_child: step.waitWorkflow({
            workflow: "manual-child",
            outputKey: "child-key",
            dispatchIfMissing: true,
            on: { ok: finish.success() },
          }),
        },
      }),
    );

    const store = createMemoryWorkflowStore();
    let paused = false;
    let parentRunId = "";
    let markPaused!: () => void;
    const pausedSignal = new Promise<void>((resolve) => {
      markPaused = resolve;
    });
    let holdNextLookup = false;
    let markLookupEntered!: () => void;
    const lookupEntered = new Promise<void>((resolve) => {
      markLookupEntered = resolve;
    });
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let markDispatchFailed!: () => void;
    const dispatchFailed = new Promise<void>((resolve) => {
      markDispatchFailed = resolve;
    });
    let releaseFailureWrite!: () => void;
    const failureWriteGate = new Promise<void>((resolve) => {
      releaseFailureWrite = resolve;
    });

    const engine = createWorkflowEngine({
      store: {
        ...store,
        async acceptRun(input) {
          if (input.workflowId === "manual-child") {
            throw new Error("child accept failed");
          }
          return store.acceptRun(input);
        },
        async suspendStepAttempt(...args) {
          const suspended = await store.suspendStepAttempt(...args);
          if (suspended !== undefined && !paused) {
            paused = true;
            parentRunId = suspended.runId;
            await engine.pause(suspended.runId);
            markPaused();
          }
          return suspended;
        },
        async findWorkflowOutput(...args) {
          if (holdNextLookup) {
            holdNextLookup = false;
            markLookupEntered();
            await lookupGate;
          }
          return store.findWorkflowOutput(...args);
        },
        async completeStepAttempt(input) {
          if (input.status === "failed") {
            await failureWriteGate;
            const completed = await store.completeStepAttempt(input);
            markDispatchFailed();
            return completed;
          }
          return store.completeStepAttempt(input);
        },
      },
      runner: createFakeAgentRunner(),
      gates: createFakeGateSink(),
      integrations: [],
      clock: createFakeClock(),
      workflows: [child, parent],
    });

    // Trigger start and let it pause during suspension; hold the failure write until resume is inside findWorkflowOutput.
    const startPromise = engine.start({ workflowId: "parent-wf" });
    await pausedSignal;
    holdNextLookup = true;
    const resumePromise = engine.resume(parentRunId);
    await lookupEntered;

    // Failure write lands while resume is parked inside findWorkflowOutput (seeing `paused`).
    releaseFailureWrite();
    await dispatchFailed;

    // Release findWorkflowOutput; resume restores `waiting`, sees the failed attempt on `restored`, and settles it.
    releaseLookup();
    const resumed = await resumePromise;
    await startPromise;

    expect(resumed.status).toBe("failed");
    expect(resumed.terminalReason).toBe("child accept failed");
    expect((await store.loadRun(parentRunId))?.status).toBe("failed");
    expect(await store.listSuspendedWaits()).toHaveLength(0);
  });
});
