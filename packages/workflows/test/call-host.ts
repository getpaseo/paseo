import {
  createWorkflowEngine,
  type IntegrationStepEventResult,
  type NormalizedIntegrationEvent,
  type WorkflowEngineOptions,
  type WorkflowIntegration,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "../src/index.js";
import type { WorkflowIR } from "../src/ir.js";
import {
  createFakeAgentRunner,
  createFakeClock,
  createFakeGateSink,
  createMemoryWorkflowStore,
} from "../src/testing.js";
import { compileWorkflowYaml } from "../src/yaml.js";

/** A host whose agents keep running until the test completes them. */
export function createHost(
  workflows: readonly (string | WorkflowIR)[],
  options: {
    readonly store?: WorkflowStore;
    readonly engine?: Partial<WorkflowEngineOptions>;
  } = {},
) {
  const store = options.store ?? createMemoryWorkflowStore();
  const clock = createFakeClock();
  const gates = createFakeGateSink();
  const runner = createFakeAgentRunner((request) => ({
    status: "running",
    executionId: request.executionId,
  }));
  const engine = createWorkflowEngine({
    store,
    runner,
    clock,
    gates,
    integrations: [],
    workflows: workflows.map((source) =>
      typeof source === "string" ? compileWorkflowYaml(source) : source,
    ),
    ...options.engine,
  });

  /** Reports the latest agent of `runId`. */
  const report = async (
    runId: string,
    outcome: string,
    output?: Record<string, string>,
  ): Promise<WorkflowRunSnapshot> => {
    const request = runner.requests.findLast((item) => item.runId === runId);
    if (request === undefined) {
      throw new Error(`no agent started for ${runId}`);
    }
    return engine.completeAgentStep({
      runId,
      executionId: request.executionId,
      outcome,
      output,
    });
  };

  const load = async (runId: string): Promise<WorkflowRunSnapshot> => {
    const run = await engine.getRun(runId);
    if (run === undefined) {
      throw new Error(`no run ${runId}`);
    }
    return run;
  };

  const runsOf = (workflowId: string): Promise<readonly WorkflowRunSnapshot[]> =>
    engine.listRuns({ workflowId });

  return { engine, store, clock, gates, runner, report, load, runsOf };
}

export type Host = ReturnType<typeof createHost>;

type StoreMethodName = {
  [K in keyof WorkflowStore]-?: NonNullable<WorkflowStore[K]> extends (
    ...args: never[]
  ) => Promise<unknown>
    ? K
    : never;
}[keyof WorkflowStore];

type StoreMethodArgs<M extends StoreMethodName> =
  NonNullable<WorkflowStore[M]> extends (...args: infer A) => Promise<unknown> ? A : never;

/** A store that runs hooks before or after the first matching call of `method` made while armed. */
export function interleave<Method extends StoreMethodName>(store: WorkflowStore, method: Method) {
  type Args = StoreMethodArgs<Method>;
  let before: ((...args: Args) => Promise<void>) | undefined;
  let beforeMatches: (...args: Args) => boolean = () => true;
  let after: ((...args: Args) => Promise<void>) | undefined;
  let afterMatches: (...args: Args) => boolean = () => true;
  const original = store[method];
  if (typeof original !== "function") {
    throw new Error(`store method "${method}" is not implemented`);
  }
  const wrapped: WorkflowStore = {
    ...store,
    [method]: async (...args: Args) => {
      let beforeHook: typeof before;
      if (before !== undefined && beforeMatches(...args)) {
        beforeHook = before;
        before = undefined;
      }
      await beforeHook?.(...args);
      const result: unknown = await Reflect.apply(original, store, args);
      let afterHook: typeof after;
      if (after !== undefined && afterMatches(...args)) {
        afterHook = after;
        after = undefined;
      }
      await afterHook?.(...args);
      return result;
    },
  };
  return {
    store: wrapped,
    arm(hook: (...args: Args) => Promise<void>, when: (...args: Args) => boolean = () => true) {
      before = hook;
      beforeMatches = when;
    },
    armAfter(
      hook: (...args: Args) => Promise<void>,
      when: (...args: Args) => boolean = () => true,
    ) {
      after = hook;
      afterMatches = when;
    },
  };
}

export function event(type: string, payload: NormalizedIntegrationEvent["payload"]) {
  return { id: "evt", type, payload, occurredAt: new Date("2026-01-01T00:00:00Z") };
}

/** Waits for a `ci.done` event, which passes it. */
export function createCi(onEvent?: () => Promise<void>): WorkflowIntegration {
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

export const review = `
id: review
inputs:
  pr: { type: string, required: true }
key: "review:\${{ inputs.pr }}"
on_conflict: { active: keep, success: keep }
on:
  - event: workflow.call
    next: work
  - event: manual.run
    on_conflict: replace
    next: work
states:
  work:
    kind: agent
    prompt: "review \${{ run.key }}"
    outcomes: [approved, rejected, draft, broken]
    on:
      approved:
        finish: success
        outcome: approved
        outputs: { pr: "\${{ inputs.pr }}" }
      rejected: { finish: success, outcome: rejected }
      draft: { finish: skipped, outcome: draft }
      broken: { finish: failed, reason: boom }
`;

export const caller = `
id: caller
on: [{ event: manual.run, next: call_review }]
states:
  call_review:
    kind: workflow
    workflow: review
    inputs: { pr: "1" }
    on:
      approved:
        finish: success
        outcome: saw_approved
        outputs: { pr: "\${{ steps.call_review.outputs.pr }}" }
      draft: { finish: skipped, outcome: saw_draft }
    on_error: { finish: failed, reason: call_failed }
`;
