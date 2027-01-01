import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineWorkflow, finish, step, type StepBlueprint } from "../src/dsl.js";
import {
  createWorkflowEngine,
  validateWorkflowIR,
  WorkflowValidationError,
  type AgentStepStartResult,
  type WorkflowIntegration,
  type WorkflowIR,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "../src/index.js";
import type { StepRetryIR } from "../src/ir.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml, WorkflowYamlError } from "../src/yaml.js";
import { createLeaseRecorder } from "./lease-recorder.js";

const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;

interface HostOptions {
  readonly scheduleRunWakeup?: (runId: string, at: Date) => Promise<void>;
  readonly integrations?: readonly WorkflowIntegration[];
  readonly storeOverride?: Partial<WorkflowStore>;
}

function createHost(workflows: readonly WorkflowIR[], options: HostOptions = {}) {
  const clock = createFakeClock();
  const baseStore = createMemoryWorkflowStore();
  const store: WorkflowStore = { ...baseStore, ...options.storeOverride };
  const runner = createFakeAgentRunner(() => ({ status: "running" }));
  const leases = createLeaseRecorder();
  const wakeups: { runId: string; at: Date }[] = [];
  const scheduleRunWakeup =
    options.scheduleRunWakeup ??
    (async (runId: string, at: Date) => {
      wakeups.push({ runId, at: new Date(at.getTime()) });
    });

  const engine = createWorkflowEngine({
    store,
    runner,
    gates: createFakeGateSink(),
    integrations: [...(options.integrations ?? []), { id: "vault", auth: leases.auth("vault") }],
    clock,
    workflows,
    scheduleRunWakeup,
  });

  const start = (workflow: WorkflowIR) => engine.start({ workflowId: workflow.id });
  const load = async (run: WorkflowRunSnapshot) => (await engine.getRun(run.id))!;
  const after = (ms: number) => new Date(clock.now().getTime() + ms);
  const lastAttempt = (run: WorkflowRunSnapshot) => run.attempts[run.attempts.length - 1]!;

  return {
    clock,
    store,
    runner,
    leases,
    wakeups,
    engine,
    start,
    load,
    after,
    lastAttempt,
  };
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

function makeNonRetryableError(message: string): Error & { retryable: false } {
  return Object.assign(new Error(message), { retryable: false as const });
}

describe("step retry YAML, DSL, and IR validation", () => {
  it("compiles retry defaults and produces byte-identical YAML and DSL IR", () => {
    const yamlIr = compileWorkflowYaml(`
id: retry-defaults
on:
  - event: manual.run
    next: work
states:
  work:
    kind: agent
    prompt: do work
    retry:
      max: 2
    on:
      ok: success
`);
    const dslIr = defineWorkflow({
      id: "retry-defaults",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "do work",
          retry: { max: 2 },
          on: { ok: finish.success() },
        }),
      },
    });

    expect(yamlIr).toEqual(dslIr);
    expect(JSON.stringify(yamlIr)).toBe(JSON.stringify(dslIr));
    const stepIr = yamlIr.states["work"]!;
    expect(stepIr.kind).toBe("agent");
    if (stepIr.kind === "agent") {
      expect(stepIr.retry).toEqual({
        max: 2,
        backoffMs: 30_000,
        strategy: "exponential",
      } satisfies StepRetryIR);
    }
  });

  it("compiles full retry and on_error on agent and integration steps identically", () => {
    const yamlIr = compileWorkflowYaml(`
id: retry-full
on:
  - event: manual.run
    next: diagnose
states:
  diagnose:
    kind: agent
    concurrency: 2
    pace: 3 / 1h
    retry:
      max: 3
      backoff: 10s
      strategy: fixed
      max_backoff: 1m
    prompt: diagnose
    on:
      ok: notify
    on_error:
      next: escalate
  notify:
    kind: acme.ping
    retry:
      max: 2
      backoff: 0s
      strategy: exponential
      max_backoff: 0s
    input: {}
    on:
      ok: success
    on_error: escalate
  escalate:
    kind: agent
    prompt: escalate
    on:
      ok: success
`);
    const dslIr = defineWorkflow({
      id: "retry-full",
      on: [{ event: "manual.run", next: "diagnose" }],

      steps: {
        diagnose: step.agent({
          concurrency: 2,
          pace: "3 / 1h",
          retry: {
            max: 3,
            backoff: "10s",
            strategy: "fixed",
            maxBackoff: "1m",
          },
          prompt: "diagnose",
          on: { ok: "notify" },
          onError: "escalate",
        }),
        notify: step.integration("acme.ping", {
          retry: {
            max: 2,
            backoff: "0s",
            strategy: "exponential",
            maxBackoff: "0s",
          },
          input: {},
          on: { ok: finish.success() },
          onError: "escalate",
        }),
        escalate: step.agent({
          prompt: "escalate",
          on: { ok: finish.success() },
        }),
      },
    });

    expect(JSON.stringify(yamlIr)).toBe(JSON.stringify(dslIr));
    const notify = yamlIr.states["notify"]!;
    expect(notify.kind).toBe("integration");
    if (notify.kind === "integration") {
      expect(notify.retry).toEqual({
        max: 2,
        backoffMs: 0,
        strategy: "exponential",
        maxBackoffMs: 0,
      } satisfies StepRetryIR);
      expect(notify.onError).toEqual({ next: "escalate" });
    }
  });

  it("refuses retry on sleep, gate, branch, and workflow steps, and refuses on_error on sleep, gate, and branch steps", () => {
    const unsupportedKinds = [
      `
  s:
    kind: sleep
    duration: 1m
    retry: { max: 1 }
    on: { done: success }`,
      `
  s:
    kind: sleep
    duration: 1m
    on_error: success
    on: { done: success }`,
      `
  s:
    kind: gate
    title: approve
    choices: [{ id: yes, label: Yes }]
    retry: { max: 1 }
    on: { yes: success }`,
      `
  s:
    kind: gate
    title: approve
    choices: [{ id: yes, label: Yes }]
    on_error: success
    on: { yes: success }`,
      `
  s:
    kind: workflow
    workflow: other
    retry: { max: 1 }
    on: { ok: success }`,
      `
  s:
    kind: branch
    cases: [{ if: "true", finish: success }]
    else: failed
    retry: { max: 1 }`,
      `
  s:
    kind: branch
    cases: [{ if: "true", finish: success }]
    else: failed
    on_error: success`,
    ];

    for (const body of unsupportedKinds) {
      expect(() =>
        compileWorkflowYaml(`id: bad\non: [{ event: manual.run, next: s }]\nstates:${body}`),
      ).toThrow(WorkflowYamlError);
    }

    const withUntypedRetry = (blueprint: StepBlueprint) =>
      defineWorkflow({
        id: "bad-dsl",
        on: [{ event: "manual.run", next: "s" }],
        steps: { s: blueprint },
      });

    const extraRetry = { retry: { max: 1 } };
    expect(issuesOf(() => withUntypedRetry(step.sleep({ duration: "1m", ...extraRetry })))).toEqual(
      [expect.stringContaining("retry is only supported on agent and integration steps")],
    );
    expect(
      issuesOf(() =>
        withUntypedRetry(
          step.gate({ title: "ok", choices: [{ id: "y", label: "Y" }], ...extraRetry }),
        ),
      ),
    ).toEqual([expect.stringContaining("retry is only supported on agent and integration steps")]);
    expect(
      issuesOf(() => withUntypedRetry(step.workflow({ workflow: "other", ...extraRetry }))),
    ).toEqual([expect.stringContaining("retry is only supported on agent and integration steps")]);

    const rawIr = {
      version: 1,
      id: "bad-ir",
      enabled: true,
      on: [{ event: "manual.run", next: "s" }],
      states: {
        s: {
          id: "s",
          kind: "sleep",
          durationMs: 1_000,
          retry: { max: 1, backoffMs: 1_000, strategy: "fixed" },
          on: { done: { finish: "success" } },
        },
      },
    };
    expect(() => validateWorkflowIR(rawIr)).toThrow(WorkflowValidationError);
  });

  it("refuses invalid retry values in YAML, DSL, and IR", () => {
    const badYaml = [
      `retry: { max: 0 }`,
      `retry: { max: -2 }`,
      `retry: { max: 1.5 }`,
      `retry: { backoff: 10s }`,
      `retry: { max: 2, backoff: -5s }`,
      `retry: { max: 2, backoff: 30s, max_backoff: 10s }`,
      `retry: { max: 2, backoff: 10s, max_backoff: -1s }`,
      `retry: { max: 2, strategy: linear }`,
      `retry: 2`,
    ];

    for (const retryYaml of badYaml) {
      expect(
        () =>
          compileWorkflowYaml(`
id: bad-retry
on: [{ event: manual.run, next: s }]
states:
  s:
    kind: agent
    prompt: hi
    ${retryYaml}
    on: { ok: success }
`),
        retryYaml,
      ).toThrow(WorkflowYamlError);
    }

    expect(() =>
      defineWorkflow({
        id: "bad-dsl-max-backoff",
        on: [{ event: "manual.run", next: "s" }],

        steps: {
          s: step.agent({
            prompt: "hi",
            retry: { max: 2, backoff: "30s", maxBackoff: "10s" },
            on: { ok: finish.success() },
          }),
        },
      }),
    ).toThrow(WorkflowValidationError);

    expect(() =>
      defineWorkflow({
        id: "bad-dsl-max",
        on: [{ event: "manual.run", next: "s" }],

        steps: {
          s: step.agent({
            prompt: "hi",
            retry: { max: 0 },
            on: { ok: finish.success() },
          }),
        },
      }),
    ).toThrow(WorkflowValidationError);

    expect(() =>
      defineWorkflow({
        id: "bad-dsl-negative-backoff",
        on: [{ event: "manual.run", next: "s" }],

        steps: {
          s: step.agent({
            prompt: "hi",
            retry: { max: 1, backoff: "-5s" },
            on: { ok: finish.success() },
          }),
        },
      }),
    ).toThrow();

    // Direct IR validation must reject maxBackoffMs < backoffMs even when bypassing YAML/DSL.
    expect(
      issuesOf(() =>
        validateWorkflowIR({
          version: 1,
          id: "bad-ir-max-backoff",
          enabled: true,
          on: [{ event: "manual.run", next: "s" }],

          states: {
            s: {
              id: "s",
              kind: "agent",
              prompt: { kind: "literal", value: "hi" },
              retry: { max: 2, backoffMs: 30_000, strategy: "exponential", maxBackoffMs: 10_000 },
              on: { ok: { finish: "success" } },
            },
          },
        }),
      ),
    ).toEqual([
      'states.s.retry.maxBackoffMs: step "s": retry.max_backoff must be >= retry.backoff',
    ]);

    // Explicit null strategy is rejected by both YAML and DSL via shared normalization.
    expect(() =>
      compileWorkflowYaml(`
id: null-strategy
on: [{ event: manual.run, next: s }]
states:
  s:
    kind: agent
    prompt: hi
    retry: { max: 1, strategy: null }
    on: { ok: success }
`),
    ).toThrow(WorkflowYamlError);
  });

  it("refuses unknown retry properties in YAML and accepts every known spelling", () => {
    const compile = (retryYaml: string) =>
      compileWorkflowYaml(`
id: retry-keys
on: [{ event: manual.run, next: s }]
states:
  s:
    kind: agent
    prompt: hi
    retry: ${retryYaml}
    on: { ok: success }
`);

    for (const key of ["max_backof", "retries", "delay"]) {
      expect(() => compile(`{ max: 2, ${key}: 5m }`), key).toThrow(
        new WorkflowYamlError(`states.s.retry.${key}`, `unknown retry property "${key}"`),
      );
    }

    for (const capKey of ["max_backoff", "maxBackoff"]) {
      const stepIr = compile(`{ max: 2, backoff: 10s, strategy: fixed, ${capKey}: 1m }`).states[
        "s"
      ];
      expect(stepIr, capKey).toMatchObject({
        retry: { max: 2, backoffMs: 10_000, strategy: "fixed", maxBackoffMs: 60_000 },
      });
    }
  });

  it("validates on_error targets and cycles through on_error", () => {
    expect(
      issuesOf(() =>
        compileWorkflowYaml(`
id: missing-on-error-target
on: [{ event: manual.run, next: a }]
states:
  a:
    kind: agent
    prompt: work
    on: { ok: success }
    on_error: ghost
`),
      ),
    ).toEqual([expect.stringContaining('transition target "ghost" does not exist in states')]);

    expect(
      issuesOf(() =>
        compileWorkflowYaml(`
id: unguarded-on-error-cycle
on: [{ event: manual.run, next: a }]
states:
  a:
    kind: agent
    prompt: a
    on: { ok: success }
    on_error: b
  b:
    kind: agent
    prompt: b
    on: { ok: a }
`),
      ),
    ).toEqual([expect.stringContaining("unguarded cycle detected")]);

    const guarded = compileWorkflowYaml(`
id: guarded-on-error-cycle
on: [{ event: manual.run, next: a }]
states:
  a:
    kind: agent
    prompt: a
    on: { ok: success }
    on_error: b
  b:
    kind: agent
    prompt: b
    max_loops: 2
    on: { ok: a }
    on_max_loops_exceeded: failed
`);
    expect(guarded.states["a"]?.kind).toBe("agent");
  });

  it("hints on_error when an agent or integration routes on.error without declaring it", () => {
    expect(
      issuesOf(() =>
        compileWorkflowYaml(`
id: hint-error
on: [{ event: manual.run, next: a }]
states:
  a:
    kind: agent
    prompt: a
    on:
      ok: success
      error: success
`),
      ),
    ).toEqual([expect.stringContaining("route errors with on_error")]);
  });
});

describe("supportsStepRetry capability", () => {
  it("refuses registering a workflow with retry on a store without supportsStepRetry", () => {
    const withRetry = defineWorkflow({
      id: "with-retry",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 1 },
          on: { ok: finish.success() },
        }),
      },
    });
    const withOnErrorOnly = defineWorkflow({
      id: "with-on-error-only",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          on: { ok: finish.success() },
          onError: finish.success({ reason: "handled" }),
        }),
      },
    });

    const baseStore = createMemoryWorkflowStore();
    const unsupportedStore: WorkflowStore = {
      ...baseStore,
      supportsStepRetry: undefined,
    };

    expect(baseStore.supportsStepRetry).toBe(true);
    expect(() =>
      createHost([withRetry], { storeOverride: { supportsStepRetry: undefined } }),
    ).toThrow(WorkflowValidationError);
    expect(() =>
      createWorkflowEngine({
        store: unsupportedStore,
        runner: createFakeAgentRunner(),
        gates: createFakeGateSink(),
        integrations: [],
        clock: createFakeClock(),
        workflows: [withOnErrorOnly],
      }),
    ).not.toThrow();
  });
});

describe("step retry backoff execution", () => {
  it("retries with exponential backoff (default factor 2), revokes leases, and succeeds", async () => {
    const workflow = defineWorkflow({
      id: "exp-retry",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          auth: { vault: {} },
          retry: { max: 3, backoff: "10s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow]);
    const results: AgentStepStartResult[] = [
      { status: "failed", error: "blip 1" },
      { status: "failed", error: "blip 2" },
      { status: "failed", error: "blip 3" },
      { status: "completed", outcome: "ok" },
    ];
    host.runner.setHandler(() => results.shift()!);

    const run = await host.start(workflow);
    expect(run.status).toBe("waiting");
    expect(run.attempts).toHaveLength(2);
    expect(run.attempts[0]!.status).toBe("failed");
    expect(run.attempts[0]!.error).toBe("blip 1");
    expect(run.attempts[0]!.activeLeases).toEqual([]);
    expect(run.attempts[1]!.status).toBe("waiting");
    expect(run.attempts[1]!.wait).toEqual({
      kind: "pending",
      reason: "step_retry_backoff",
      wakeAt: host.after(10 * SECOND),
    });
    expect(host.leases.issued).toHaveLength(1);
    expect(host.leases.revoked).toHaveLength(1);
    expect(host.wakeups).toEqual([{ runId: run.id, at: host.after(10 * SECOND) }]);

    // Early advance() and tick() never fire backoff early.
    host.clock.advance(9 * SECOND);
    expect((await host.engine.advance(run.id))?.status).toBe("waiting");
    expect((await host.engine.tick()).wokenRuns).toHaveLength(0);
    expect(host.runner.requests).toHaveLength(1);

    // At 10s -> failure 2 -> next backoff is 20s (factor 2).
    host.clock.advance(1 * SECOND);
    await host.engine.tick();
    const afterFail2 = await host.load(run);
    expect(afterFail2.status).toBe("waiting");
    expect(afterFail2.attempts[1]!.status).toBe("failed");
    expect(afterFail2.attempts[1]!.error).toBe("blip 2");
    expect(afterFail2.attempts[2]!.wait).toEqual({
      kind: "pending",
      reason: "step_retry_backoff",
      wakeAt: host.after(20 * SECOND),
    });
    expect(host.leases.issued).toHaveLength(2);
    expect(host.leases.revoked).toHaveLength(2);

    // At +20s -> failure 3 -> next backoff is 40s.
    host.clock.advance(20 * SECOND);
    await host.engine.tick();
    const afterFail3 = await host.load(run);
    expect(afterFail3.attempts[2]!.status).toBe("failed");
    expect(afterFail3.attempts[3]!.wait).toEqual({
      kind: "pending",
      reason: "step_retry_backoff",
      wakeAt: host.after(40 * SECOND),
    });

    // At +40s -> attempt 4 succeeds.
    host.clock.advance(40 * SECOND);
    await host.engine.tick();
    const finished = await host.load(run);
    expect(finished.status).toBe("succeeded");
    expect(finished.attempts.map((a) => a.status)).toEqual([
      "failed",
      "failed",
      "failed",
      "completed",
    ]);
    expect(host.leases.issued).toHaveLength(4);
    expect(host.leases.revoked).toHaveLength(4);
  });

  it("caps exponential backoff at maxBackoff and supports fixed strategy", async () => {
    const capped = defineWorkflow({
      id: "capped",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 3, backoff: "10s", strategy: "exponential", maxBackoff: "25s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const fixed = defineWorkflow({
      id: "fixed",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 2, backoff: "15s", strategy: "fixed" },
          on: { ok: finish.success() },
        }),
      },
    });

    const host = createHost([capped, fixed]);
    host.runner.setHandler(() => ({ status: "failed", error: "boom" }));

    const cappedRun = await host.start(capped);
    const cappedDelays: number[] = [];
    cappedDelays.push(host.wakeups[0]!.at.getTime() - host.clock.now().getTime());
    host.clock.set(host.wakeups[0]!.at);
    await host.engine.tick();
    cappedDelays.push(host.wakeups[1]!.at.getTime() - host.clock.now().getTime());
    host.clock.set(host.wakeups[1]!.at);
    await host.engine.tick();
    cappedDelays.push(host.wakeups[2]!.at.getTime() - host.clock.now().getTime());
    host.clock.set(host.wakeups[2]!.at);
    await host.engine.tick();

    expect(cappedDelays).toEqual([10 * SECOND, 20 * SECOND, 25 * SECOND]);
    expect((await host.load(cappedRun)).status).toBe("failed");

    host.wakeups.length = 0;
    const fixedRun = await host.start(fixed);
    const fixedDelays: number[] = [];
    fixedDelays.push(host.wakeups[0]!.at.getTime() - host.clock.now().getTime());
    host.clock.set(host.wakeups[0]!.at);
    await host.engine.tick();
    fixedDelays.push(host.wakeups[1]!.at.getTime() - host.clock.now().getTime());
    host.clock.set(host.wakeups[1]!.at);
    await host.engine.tick();

    expect(fixedDelays).toEqual([15 * SECOND, 15 * SECOND]);
    expect((await host.load(fixedRun)).status).toBe("failed");
  });

  it("retries immediately with backoff 0s without scheduling a wakeup", async () => {
    let calls = 0;
    const integration: WorkflowIntegration = {
      id: "acme",
      steps: {
        flaky: {
          inputSchema: z.object({}),
          outcomes: ["ok"],
          async execute() {
            calls += 1;
            if (calls < 3) {
              throw new Error(`network ${calls}`);
            }
            return { status: "completed", outcome: "ok" };
          },
        },
      },
    };
    const workflow = defineWorkflow({
      id: "zero-backoff",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.flaky", {
          retry: { max: 2, backoff: "0s" },
          input: {},
          on: { ok: finish.success() },
        }),
      },
    });

    const host = createHost([workflow], { integrations: [integration] });
    const run = await host.start(workflow);

    expect(run.status).toBe("succeeded");
    expect(run.attempts.map((a) => a.status)).toEqual(["failed", "failed", "completed"]);
    expect(host.wakeups).toEqual([]);
  });

  it("retries async completeAgentStep failures with backoff and supports 0s immediate retry", async () => {
    const delayed = defineWorkflow({
      id: "async-delayed",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          auth: { vault: {} },
          retry: { max: 1, backoff: "30s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const immediate = defineWorkflow({
      id: "async-immediate",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 1, backoff: "0s" },
          on: { ok: finish.success() },
        }),
      },
    });

    const host = createHost([delayed, immediate]);
    const run1 = await host.start(delayed);
    const failed1 = await host.engine.completeAgentStep({
      runId: run1.id,
      executionId: host.lastAttempt(run1).executionId,
      error: "agent_interrupted",
    });
    expect(failed1.status).toBe("waiting");
    expect(host.leases.revoked).toHaveLength(1);
    expect(host.wakeups).toHaveLength(1);

    host.clock.advance(30 * SECOND);
    await host.engine.tick();
    const afterWake = await host.load(run1);
    expect(afterWake.status).toBe("running");
    expect(afterWake.attempts[1]!.status).toBe("running");
    const done1 = await host.engine.completeAgentStep({
      runId: run1.id,
      executionId: afterWake.attempts[1]!.executionId,
      outcome: "ok",
    });
    expect(done1.status).toBe("succeeded");

    const run2 = await host.start(immediate);
    const retried2 = await host.engine.completeAgentStep({
      runId: run2.id,
      executionId: host.lastAttempt(run2).executionId,
      error: "transient",
    });
    expect(retried2.status).toBe("running");
    expect(retried2.attempts).toHaveLength(2);
    expect(retried2.attempts[0]!.status).toBe("failed");
    expect(retried2.attempts[1]!.status).toBe("running");
  });
});

describe("retry interaction with concurrency, pace, and max_loops", () => {
  it("frees concurrency slot immediately while backing off and honors limits on wake", async () => {
    const workflow = defineWorkflow({
      id: "limited-retry",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          concurrency: 1,
          retry: { max: 1, backoff: "10s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow]);

    const runA = await host.start(workflow);
    const runB = await host.start(workflow);
    expect(runA.status).toBe("running");
    expect(runB.status).toBe("waiting");
    const waitB = host.lastAttempt(runB).wait;
    expect(waitB?.kind).toBe("pending");
    if (waitB?.kind === "pending") {
      expect(waitB.reason).toBe("step_concurrency_limit");
    }

    // Run A fails -> frees concurrency slot -> Run B is woken immediately.
    const failedA = await host.engine.completeAgentStep({
      runId: runA.id,
      executionId: host.lastAttempt(runA).executionId,
      error: "crash",
    });
    expect(failedA.status).toBe("waiting");
    expect(host.lastAttempt(failedA).wait).toEqual({
      kind: "pending",
      reason: "step_retry_backoff",
      wakeAt: host.after(10 * SECOND),
    });

    const wakeupB = host.wakeups.find((w) => w.runId === runB.id);
    expect(wakeupB).toBeDefined();
    await host.engine.advance(runB.id);
    expect((await host.load(runB)).status).toBe("running");

    // Backoff expires for Run A while Run B still holds the slot -> Run A re-parks on concurrency.
    host.clock.advance(10 * SECOND);
    await host.engine.tick();
    const afterWakeA = await host.load(runA);
    expect(afterWakeA.status).toBe("waiting");
    const waitAfterWakeA = host.lastAttempt(afterWakeA).wait;
    expect(waitAfterWakeA?.kind).toBe("pending");
    if (waitAfterWakeA?.kind === "pending") {
      expect(waitAfterWakeA.reason).toBe("step_concurrency_limit");
    }
    expect(host.runner.requests.map((r) => r.runId)).toEqual([runA.id, runB.id]);

    // Run B finishes -> Run A gets the slot and runs its retry.
    await host.engine.completeAgentStep({
      runId: runB.id,
      executionId: host.lastAttempt(await host.load(runB)).executionId,
      outcome: "ok",
    });
    await host.engine.advance(runA.id);
    expect((await host.load(runA)).status).toBe("running");
    expect(host.runner.requests.map((r) => r.runId)).toEqual([runA.id, runB.id, runA.id]);
  });

  it("honors pace on immediate 0s retries without charging parked waits", async () => {
    const workflow = defineWorkflow({
      id: "paced-retry",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          pace: "2 / 1h",
          retry: { max: 2, backoff: "0s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow]);
    let calls = 0;
    host.runner.setHandler(() => {
      calls += 1;
      if (calls <= 2) {
        return { status: "failed", error: `fail ${calls}` };
      }
      return { status: "completed", outcome: "ok" };
    });

    const run = await host.start(workflow);
    // Attempts 1 and 2 consumed pace (2/2). Attempt 3 is re-parked on step_pace_limit until +1h.
    expect(run.status).toBe("waiting");
    expect(calls).toBe(2);
    expect(run.attempts).toHaveLength(3);
    expect(run.attempts[2]!.wait).toEqual({
      kind: "pending",
      reason: "step_pace_limit",
      wakeAt: host.after(HOUR),
    });

    host.clock.advance(HOUR - SECOND);
    await host.engine.tick();
    expect(calls).toBe(2);

    host.clock.advance(SECOND);
    await host.engine.tick();
    expect(calls).toBe(3);
    expect((await host.load(run)).status).toBe("succeeded");
  });

  it("does not consume max_loops on retries and gives a fresh budget per loop visit", async () => {
    let calls = 0;
    const workflow = defineWorkflow({
      id: "loop-retry",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          maxLoops: 2,
          retry: { max: 1, backoff: "0s" },
          outcomes: ["rework", "ok"],
          on: { rework: "work", ok: finish.success() },
          onMaxLoopsExceeded: finish.failed("max_loops"),
        }),
      },
    });
    const host = createHost([workflow]);
    host.runner.setHandler(() => {
      calls += 1;
      if (calls === 1) return { status: "failed", error: "visit 1 fail" };
      if (calls === 2) return { status: "completed", outcome: "rework" };
      if (calls === 3) return { status: "failed", error: "visit 2 fail" };
      return { status: "completed", outcome: "ok" };
    });

    const run = await host.start(workflow);
    expect(run.status).toBe("succeeded");
    expect(run.loopCounts["work"]).toBe(2);
    expect(calls).toBe(4);
    expect(run.attempts.map((a) => a.status)).toEqual([
      "failed",
      "completed",
      "failed",
      "completed",
    ]);
  });

  it("gives a guarded on_error self-loop a fresh retry budget on each visit", async () => {
    let calls = 0;
    const workflow = defineWorkflow({
      id: "self-loop-on-error",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          maxLoops: 2,
          retry: { max: 1, backoff: "0s" },
          on: { ok: finish.success() },
          onError: "work",
          onMaxLoopsExceeded: finish.failed("exhausted_loops"),
        }),
      },
    });
    const host = createHost([workflow]);
    host.runner.setHandler(() => {
      calls += 1;
      return { status: "failed", error: `boom ${calls}` };
    });

    const run = await host.start(workflow);
    expect(run.status).toBe("failed");
    expect(run.finishReason).toBe("exhausted_loops");
    expect(run.loopCounts["work"]).toBe(2);
    // 2 visits * (1 initial + 1 retry) = 4 attempts total.
    expect(calls).toBe(4);
    expect(run.attempts.map((a) => [a.attempt, a.status])).toEqual([
      [1, "failed"],
      [1, "failed"],
      [2, "failed"],
      [2, "failed"],
    ]);
  });
});

describe("pause, resume, and cancel during backoff", () => {
  it("stays waiting when resumed before wakeAt and runs when resumed after wakeAt", async () => {
    const workflow = defineWorkflow({
      id: "pause-backoff",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 1, backoff: "30s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow]);
    let calls = 0;
    host.runner.setHandler(() => {
      calls += 1;
      return calls === 1
        ? { status: "failed", error: "blip" }
        : { status: "completed", outcome: "ok" };
    });

    const run = await host.start(workflow);
    expect(run.status).toBe("waiting");
    const wakeAt = host.after(30 * SECOND);

    await host.engine.pause(run.id);
    host.clock.advance(10 * SECOND);
    const resumedEarly = await host.engine.resume(run.id);
    expect(resumedEarly.status).toBe("waiting");
    expect(calls).toBe(1);
    expect(host.wakeups[host.wakeups.length - 1]).toEqual({ runId: run.id, at: wakeAt });

    await host.engine.pause(run.id);
    host.clock.advance(25 * SECOND);
    const resumedLate = await host.engine.resume(run.id);
    expect(resumedLate.status).toBe("succeeded");
    expect(calls).toBe(2);
  });

  it("cancels parked retry cleanly and ignores subsequent tick or advance", async () => {
    const workflow = defineWorkflow({
      id: "cancel-backoff",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 2, backoff: "30s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow]);
    host.runner.setHandler(() => ({ status: "failed", error: "blip" }));

    const run = await host.start(workflow);
    const cancelled = await host.engine.cancel(run.id, "stop");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.attempts[1]!.status).toBe("cancelled");

    host.clock.advance(MINUTE);
    expect((await host.engine.tick()).wokenRuns).toHaveLength(0);
    expect((await host.engine.advance(run.id))?.status).toBe("cancelled");
    expect(host.runner.requests).toHaveLength(1);
  });

  it("does not park a retry or schedule a wakeup if cancelled while failing", async () => {
    let cancelDuringExecute: (() => Promise<void>) | undefined;
    const integration: WorkflowIntegration = {
      id: "acme",
      steps: {
        failAfterCancel: {
          inputSchema: z.object({}),
          outcomes: ["ok"],
          async execute() {
            await cancelDuringExecute?.();
            throw new Error("late error");
          },
        },
      },
    };
    const workflow = defineWorkflow({
      id: "race-cancel",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.failAfterCancel", {
          retry: { max: 2, backoff: "30s" },
          input: {},
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow], { integrations: [integration] });
    const accepted = await host.store.acceptRun({
      workflowId: workflow.id,
      initialState: "call",
      inputs: {},
      now: host.clock.now(),
    });
    if (accepted.action !== "started") {
      throw new Error("expected started");
    }
    cancelDuringExecute = async () => {
      await host.engine.cancel(accepted.run.id, "user_cancel");
    };

    const result = await host.engine.advance(accepted.run.id);
    expect(result?.status).toBe("cancelled");
    expect(host.wakeups).toEqual([]);
  });

  it("refuses parking a retry atomically if cancelled at the park write", async () => {
    const workflow = defineWorkflow({
      id: "race-cancel-at-park",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 2, backoff: "30s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const baseStore = createMemoryWorkflowStore();
    let engineRef: ReturnType<typeof createWorkflowEngine> | undefined;
    let cancelledOnce = false;
    const host = createHost([workflow], {
      storeOverride: {
        ...baseStore,
        async beginStepAttempt(input) {
          if (input.park !== undefined && !cancelledOnce && engineRef !== undefined) {
            cancelledOnce = true;
            await engineRef.cancel(input.runId, "cancel_at_park");
          }
          return baseStore.beginStepAttempt(input);
        },
      },
    });
    engineRef = host.engine;
    host.runner.setHandler(() => ({ status: "failed", error: "transient" }));

    const run = await host.start(workflow);
    expect(run.status).toBe("cancelled");
    expect(run.attempts.some((a) => a.status === "waiting")).toBe(false);
    expect(run.attempts.map((a) => a.status)).toEqual(["failed", "cancelled"]);
    expect(host.wakeups).toEqual([]);
  });
});

describe("non-retryable errors and on_error routing", () => {
  it("never retries retryable: false from agent start, completeAgentStep, or integration", async () => {
    let intCalls = 0;
    const integration: WorkflowIntegration = {
      id: "acme",
      steps: {
        denied: {
          inputSchema: z.object({}),
          outcomes: ["ok"],
          async execute() {
            intCalls += 1;
            throw makeNonRetryableError("entitlement_denied");
          },
        },
      },
    };
    const agentWf = defineWorkflow({
      id: "agent-non-retryable",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 3, backoff: "0s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const intWf = defineWorkflow({
      id: "int-non-retryable",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.denied", {
          retry: { max: 3, backoff: "0s" },
          input: {},
          on: { ok: finish.success() },
          onError: finish.success({ reason: "handled" }),
        }),
      },
    });

    const host = createHost([agentWf, intWf], { integrations: [integration] });

    // 1. Agent start returns retryable: false
    host.runner.setHandler(() => ({
      status: "failed",
      error: "billing_blocked",
      retryable: false,
    }));
    const run1 = await host.start(agentWf);
    expect(run1.status).toBe("failed");
    expect(run1.finishReason).toBe("billing_blocked");
    expect(run1.attempts).toHaveLength(1);

    // 2. completeAgentStep passes retryable: false
    host.runner.setHandler(() => ({ status: "running" }));
    const run2 = await host.start(agentWf);
    const done2 = await host.engine.completeAgentStep({
      runId: run2.id,
      executionId: host.lastAttempt(run2).executionId,
      error: "permanent_error",
      retryable: false,
    });
    expect(done2.status).toBe("failed");
    expect(done2.finishReason).toBe("permanent_error");
    expect(done2.attempts).toHaveLength(1);

    // 3. Integration throws retryable: false -> skips retry, follows onError
    const run3 = await host.start(intWf);
    expect(run3.status).toBe("succeeded");
    expect(run3.finishReason).toBe("handled");
    expect(intCalls).toBe(1);
    expect(run3.attempts).toHaveLength(1);
  });

  it("never retries engine-detected contract and schema errors", async () => {
    let calls = 0;
    const integration: WorkflowIntegration = {
      id: "acme",
      auth: {
        grantSchema: z.object({ scope: z.string() }),
        async mint() {
          return { leaseId: "l1", env: {} };
        },
        async revoke() {},
      },
      steps: {
        badOutcome: {
          inputSchema: z.object({ n: z.number() }),
          outputSchema: z.object({ ok: z.boolean() }),
          outcomes: ["ok"],
          async execute() {
            calls += 1;
            return { status: "completed", outcome: "surprise" };
          },
        },
        badOutput: {
          inputSchema: z.object({}),
          outputSchema: z.object({ count: z.number() }),
          outcomes: ["ok"],
          async execute() {
            calls += 1;
            return { status: "completed", outcome: "ok", output: { count: "nope" } };
          },
        },
      },
    };

    const unregistered = defineWorkflow({
      id: "unregistered",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.missing", {
          retry: { max: 3, backoff: "0s" },
          input: {},
          on: { ok: finish.success() },
        }),
      },
    });
    const badInput = defineWorkflow({
      id: "bad-input",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.badOutcome", {
          retry: { max: 3, backoff: "0s" },
          input: { n: "not-a-number" },
          on: { ok: finish.success() },
        }),
      },
    });
    const badOutcome = defineWorkflow({
      id: "bad-outcome",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.badOutcome", {
          retry: { max: 3, backoff: "0s" },
          input: { n: 1 },
          on: { ok: finish.success() },
        }),
      },
    });
    const badOutput = defineWorkflow({
      id: "bad-output",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.badOutput", {
          retry: { max: 3, backoff: "0s" },
          input: {},
          on: { ok: finish.success() },
        }),
      },
    });
    const badAgentAuth = defineWorkflow({
      id: "bad-agent-auth",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          auth: { acme: { scope: 123 } },
          retry: { max: 3, backoff: "0s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const badAgentOutput = defineWorkflow({
      id: "bad-agent-output",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          output: z.object({ score: z.number() }),
          retry: { max: 3, backoff: "0s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const badAgentOutcome = defineWorkflow({
      id: "bad-agent-outcome",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          outcomes: ["ok"],
          retry: { max: 3, backoff: "0s" },
          on: { ok: finish.success() },
        }),
      },
    });

    const host = createHost(
      [
        unregistered,
        badInput,
        badOutcome,
        badOutput,
        badAgentAuth,
        badAgentOutput,
        badAgentOutcome,
      ],
      { integrations: [integration] },
    );

    const expectNonRetryableFailure = (run: WorkflowRunSnapshot, expectedReason: string): void => {
      expect(run.status).toBe("failed");
      expect(run.finishReason).toContain(expectedReason);
      expect(run.attempts).toHaveLength(1);
    };

    expectNonRetryableFailure(await host.start(unregistered), "not registered");
    expectNonRetryableFailure(await host.start(badInput), "input validation failed");
    expectNonRetryableFailure(await host.start(badOutcome), "outcome validation failed");
    expectNonRetryableFailure(await host.start(badOutput), "output validation failed");
    expect(calls).toBe(2);

    expectNonRetryableFailure(await host.start(badAgentAuth), "auth grant validation failed");

    host.runner.setHandler(() => ({
      status: "completed",
      outcome: "ok",
      output: { score: "not-a-number" },
    }));
    expectNonRetryableFailure(await host.start(badAgentOutput), "output validation failed");

    host.runner.setHandler(() => ({
      status: "completed",
      outcome: "unknown_outcome",
    }));
    expectNonRetryableFailure(await host.start(badAgentOutcome), "outcome validation failed");
  });

  it("keeps wakeup failure outside retry handling so only one retry is parked", async () => {
    const workflow = defineWorkflow({
      id: "wakeup-failure",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 2, backoff: "30s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow], {
      async scheduleRunWakeup() {
        throw new Error("queue unavailable");
      },
    });
    host.runner.setHandler(() => ({ status: "failed", error: "agent_boom" }));

    const accepted = await host.store.acceptRun({
      workflowId: workflow.id,
      initialState: "work",
      inputs: {},
      now: host.clock.now(),
    });
    if (accepted.action !== "started") {
      throw new Error("expected started");
    }

    await expect(host.engine.advance(accepted.run.id)).rejects.toThrow("queue unavailable");

    const loaded = await host.load(accepted.run);
    expect(loaded.status).toBe("waiting");
    expect(loaded.attempts).toHaveLength(2);
    expect(loaded.attempts[0]!.status).toBe("failed");
    expect(loaded.attempts[0]!.error).toBe("agent_boom");
    expect(loaded.attempts[1]!.status).toBe("waiting");
  });

  it("propagates a store error after successful integration execute instead of retrying", async () => {
    let execCalls = 0;
    let failCompleteOnce = true;
    const integration: WorkflowIntegration = {
      id: "acme",
      steps: {
        sideEffect: {
          inputSchema: z.object({}),
          outcomes: ["ok"],
          async execute() {
            execCalls += 1;
            return { status: "completed", outcome: "ok" };
          },
        },
      },
    };
    const workflow = defineWorkflow({
      id: "no-repeat-after-success",
      on: [{ event: "manual.run", next: "call" }],

      steps: {
        call: step.integration("acme.sideEffect", {
          retry: { max: 2, backoff: "0s" },
          input: {},
          on: { ok: finish.success() },
        }),
      },
    });
    const baseStore = createMemoryWorkflowStore();
    const host = createHost([workflow], {
      integrations: [integration],
      storeOverride: {
        ...baseStore,
        async completeStepAttempt(input) {
          if (failCompleteOnce) {
            failCompleteOnce = false;
            throw new Error("db timeout");
          }
          return baseStore.completeStepAttempt(input);
        },
      },
    });

    await expect(host.start(workflow)).rejects.toThrow("db timeout");
    expect(execCalls).toBe(1);
  });

  it("revokes each lease once on invalid asynchronous agent output", async () => {
    const workflow = defineWorkflow({
      id: "async-bad-output",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          auth: { vault: {} },
          output: z.object({ count: z.number() }),
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow]);
    const run = await host.start(workflow);
    const failed = await host.engine.completeAgentStep({
      runId: run.id,
      executionId: host.lastAttempt(run).executionId,
      outcome: "ok",
      output: { count: "wrong" },
    });

    expect(failed.status).toBe("failed");
    expect(failed.finishReason).toContain("output validation failed");
    expect(host.leases.issued).toHaveLength(1);
    expect(host.leases.calls.filter((call) => call.op === "revoke")).toHaveLength(1);
  });

  it("fails the step and frees its slot on a runner pending reason reserved for engine retry backoff", async () => {
    const workflow = defineWorkflow({
      id: "reserved-reason",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          concurrency: 1,
          retry: { max: 2, backoff: "0s" },
          on: { ok: finish.success() },
        }),
      },
    });
    const host = createHost([workflow]);
    host.runner.setHandler(() => ({
      status: "pending",
      reason: "step_retry_backoff",
      retryAfterMs: 30_000,
    }));

    const failed = await host.start(workflow);
    expect(failed.status).toBe("failed");
    expect(failed.finishReason).toContain("reserved by the engine");
    expect(failed.attempts.map((a) => a.status)).toEqual(["failed"]);

    // The concurrency slot was released, so a subsequent run executes immediately.
    host.runner.setHandler(() => ({ status: "completed", outcome: "ok" }));
    const next = await host.start(workflow);
    expect(next.status).toBe("succeeded");
  });

  it("routes exhausted retries to on_error without matching wildcard *", async () => {
    const workflow = defineWorkflow({
      id: "exhaust-to-fallback",
      on: [{ event: "manual.run", next: "work" }],

      steps: {
        work: step.agent({
          prompt: "work",
          retry: { max: 1, backoff: "5s" },
          outcomes: ["ok"],
          on: { "*": finish.success({ reason: "wildcard" }) },
          onError: "fallback",
        }),
        fallback: step.agent({
          prompt: "escalate",
          on: { ok: finish.success({ reason: "escalated" }) },
        }),
      },
    });
    const host = createHost([workflow]);
    host.runner.setHandler((req) =>
      req.stepId === "work"
        ? { status: "failed", error: "still broken" }
        : { status: "completed", outcome: "ok" },
    );

    const run = await host.start(workflow);
    expect(run.status).toBe("waiting");
    expect(run.currentState).toBe("work");

    host.clock.advance(5 * SECOND);
    await host.engine.tick();
    const done = await host.load(run);
    expect(done.status).toBe("succeeded");
    expect(done.finishReason).toBe("escalated");
    expect(done.attempts.map((a) => [a.stepId, a.status])).toEqual([
      ["work", "failed"],
      ["work", "failed"],
      ["fallback", "completed"],
    ]);
  });

  it("routes integration wait onEvent schema failure to on_error", async () => {
    const integration: WorkflowIntegration = {
      id: "acme",
      steps: {
        awaitHook: {
          inputSchema: z.object({}),
          outputSchema: z.object({ n: z.number() }),
          outcomes: ["ok"],
          async execute() {
            return { status: "suspended", waitKey: "k" };
          },
          async onEvent() {
            return { status: "completed", outcome: "ok", output: { n: "bad" } };
          },
        },
      },
    };
    const workflow = defineWorkflow({
      id: "wait-on-error",
      on: [{ event: "manual.run", next: "wait" }],

      steps: {
        wait: step.integration("acme.awaitHook", {
          input: {},
          on: { ok: finish.success() },
          onError: finish.success({ reason: "recovered_wait" }),
        }),
      },
    });
    const host = createHost([workflow], { integrations: [integration] });
    const run = await host.start(workflow);
    expect(run.status).toBe("waiting");

    await host.engine.ingest({
      id: "evt_1",
      type: "acme.hook",
      payload: {},
      occurredAt: host.clock.now(),
    });
    const finished = await host.load(run);
    expect(finished.status).toBe("succeeded");
    expect(finished.finishReason).toBe("recovered_wait");
  });
});

// Type-level assertions: `npm run typecheck` fails if any `@ts-expect-error` stops failing.
export const _retryTypeChecks = (): void => {
  step.sleep({
    duration: "1m",
    // @ts-expect-error sleep steps do not support retry
    retry: { max: 1 },
  });
  step.sleep({
    duration: "1m",
    // @ts-expect-error sleep steps do not support onError
    onError: finish.success(),
  });
  step.gate({
    title: "approve",
    choices: [{ id: "yes", label: "Yes" }],
    // @ts-expect-error gate steps do not support retry
    retry: { max: 1 },
  });
  step.workflow({
    workflow: "other",
    // @ts-expect-error workflow steps do not support retry
    retry: { max: 1 },
  });
  step.branch({
    cases: [{ if: "true", finish: "success" }],
    else: "failed",
    // @ts-expect-error branch steps do not support onError
    onError: finish.success(),
  });
};
