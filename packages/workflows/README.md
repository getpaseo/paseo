# @getpaseo/workflows

The workflow engine library behind Paseo automations. You write a workflow in TypeScript or YAML, and the engine runs it against a store, runner and gate sink that your host supplies.

| Entry point                   | What it holds                                          |
| ----------------------------- | ------------------------------------------------------ |
| `@getpaseo/workflows`         | The engine and the host interfaces                     |
| `@getpaseo/workflows/dsl`     | TypeScript workflows: `defineWorkflow`, `step`         |
| `@getpaseo/workflows/yaml`    | Workflow files: `compileWorkflowYaml`                  |
| `@getpaseo/workflows/ir`      | The compiled workflow and `validateWorkflowIR`         |
| `@getpaseo/workflows/testing` | In-memory store, fake runner, fake gate sink and clock |

## Triggers

`on` is an ordered list of triggers. Each trigger declares an `event` and the `next` step where matching runs start. It can also set `connection`, `filters`, `recurrence`, `inputs` and `on_conflict`. There is no workflow-level `initial`.

```yaml
on:
  - event: acme.issue_created
    connection: acme-main
    filters:
      repo: acme/widget
    next: triage
  - event: acme.issue_label_added
    connection: acme-main
    filters:
      repo: acme/widget
      label: fast-track
    next: diagnose
  - event: manual.run
    next: diagnose
```

```ts
defineWorkflow({
  id: "acme-issue",
  on: [
    {
      event: "acme.issue_created",
      connection: "acme-main",
      filters: { repo: "acme/widget" },
      next: triage,
    },
    { event: "manual.run", next: "diagnose" },
  ],
  steps: { triage, diagnose },
});
```

- Multiple triggers may share an `event`. Triggers are matched in declaration order; the first match wins and starts the run at `trigger.next`.
- An earlier trigger on an `event` with no `connection` and no non-empty `filters` shadows any later trigger on the same `event` (including duplicate `manual.run` triggers) and is refused by `validateWorkflowIR`.
- `defineTrigger` and the single-state `run:` YAML shorthand take the same `on` list without `next`, since their only state is `run`. They take `inputs`, `key` and `on_conflict` like any workflow.
- `engine.start({ workflowId })` starts at the `manual.run` trigger's `next` step and throws if none exists. With `event`, it matches `on` in order and throws if no trigger matches.

## Inputs

Declare `inputs` on the workflow. A trigger's `inputs` maps its event to them.

```yaml
inputs:
  pr: { type: number, required: true }
on:
  - event: acme.pr_opened
    inputs:
      pr: ${{ event.pull_request.number }}
    next: review
```

An input the caller passes wins over the trigger's mapping. A mapping that reads nothing leaves the input to its `default`. A `required` input must end up with a value other than `null`, however the run starts.

A value other than `null` must have the declared `type` and, with `choices`, be one of them. Nothing is converted: `"7"` is not a `number`. Otherwise the start is refused.

## Keys

`key` names what a run works on, such as one pull request. `on_conflict` decides what a new start does when that key of the workflow already has a run.

```yaml
key: pr-${{ inputs.pr }}
on_conflict:
  active: queue
  success: replace
```

| Rule      | When it applies                           | `keep`                     | `queue`         | `replace`                   |
| --------- | ----------------------------------------- | -------------------------- | --------------- | --------------------------- |
| `active`  | A run is `running`, `waiting` or `paused` | Returns that run (default) | Waits behind it | Cancels it and starts a run |
| `success` | The key's last finished run succeeded     | Returns that run           | Not allowed     | Starts a run (default)      |

- `on_conflict: replace` sets both rules to `replace`.
- `active: queue` cannot be combined with `success: keep`.
- A trigger's `on_conflict` overrides the workflow's, rule by rule.
- A `failed`, `skipped` or `cancelled` run does not hold its key. If the last finished run ended that way, `success: keep` starts a new run, even when an earlier one succeeded.
- Every `${{ }}` in `key`, including those in the `values` it reads, has to evaluate to a value that is not blank. Otherwise the start is refused. A fallback such as `inputs.pr ?? event.pull_request.number` is evaluated first.
- `${{ run.key }}` is the run's key, or its id when the workflow has none.

## Calling another workflow

A `workflow` step starts another workflow and waits for it to finish. The called workflow accepts calls with a `workflow.call` trigger, which takes no `connection` or `filters`.

```yaml
review:
  kind: workflow
  workflow: acme-review
  inputs:
    pr: ${{ inputs.pr }}
  on_conflict:
    success: keep
  timeout: 1h
  on:
    approved: merge
    changes_requested: fix
    skipped: merge
  on_timeout: ask
  on_error: ask
```

```ts
step.workflow({
  workflow: "acme-review",
  inputs: { pr: ref("inputs.pr") },
  onConflict: { success: "keep" },
  timeout: "1h",
  on: { approved: "merge", changes_requested: "fix", skipped: "merge" },
  onTimeout: "ask",
  onError: "ask",
});
```

`on` routes the called run's finish outcome, whether it ended `succeeded` or `skipped`. `steps.<id>.outputs` holds its `outputs`.

Everything else is a step error, which follows `on_error` or fails the caller. That covers a called run that ends `failed` or `cancelled`, an outcome with no route, and a start that is refused, for example for a disabled workflow or a missing input.

After `timeout` the step times out on the next `tick()`, or sooner if the run is advanced or resumed. A called run that has ended by then still counts. The called run itself goes on.

A call can override `on_conflict.success` only. It cannot queue behind or replace an active run unless the called workflow says so.

## Outcomes and routes

A step ends with an outcome or an engine result. `on:` routes outcomes. Each engine result has its own field.

An **outcome** is a name the step can report. An **output** is data; the engine never reads it to route.

| Step        | Its outcomes                                       |
| ----------- | -------------------------------------------------- |
| Agent       | The names in `outcomes`. Without the list, `ok`    |
| Integration | The names its integration lists. Without any, `ok` |
| Gate        | The choice ids                                     |
| Sleep       | `done`                                             |
| Workflow    | The called run's finish outcome                    |

```yaml
fix:
  kind: agent
  prompt: Fix the issue.
  max_loops: 3
  outcomes: [pr_ready, needs_maintainer]
  on:
    pr_ready: wait_ci
    needs_maintainer: ask
  on_max_loops_exceeded: ask
```

```ts
step.agent({
  prompt: "Fix the issue.",
  maxLoops: 3,
  outcomes: ["pr_ready", "needs_maintainer"],
  on: { pr_ready: "wait_ci", needs_maintainer: "ask" },
  onMaxLoopsExceeded: "ask",
});
```

In TypeScript, an `on` key that is not a declared outcome is a type error.

The host gets the declared list as `AgentStepRequest.outcomes`, a list of `{ id }`, and reports one of them in `completeAgentStep({ outcome, output })`. An outcome outside the list is refused and the step stays running, so the agent can report again. A runner that returns a completed result with an undeclared outcome fails the run.

### Engine results

| Engine result      | Workflow file           | TypeScript           | Stored step status |
| ------------------ | ----------------------- | -------------------- | ------------------ |
| Timed out          | `on_timeout`            | `onTimeout`          | `timed_out`        |
| Loop limit reached | `on_max_loops_exceeded` | `onMaxLoopsExceeded` | No new attempt     |
| Step error         | `on_error`              | `onError`            | `failed`           |

Only gate, integration and `workflow` steps can time out. `on_timeout` on an agent or sleep step is refused. Agent, integration and `workflow` steps support `on_error`. Only agent and integration steps support `retry`.

A timed out step is stored with no outcome. The name is not reserved: you can declare an outcome called `timeout`.

`*` in `on:` catches any declared outcome without its own route. It never catches an engine result. A step that times out without `on_timeout`, or fails without `on_error`, fails the run even if it has a `*` route.

## Branch steps

A `branch` step chooses where the run goes next from data it already has. It starts no agent and calls nothing.

```yaml
decide:
  kind: branch
  cases:
    - if: steps.triage.outputs.draft == true
      finish: skipped
      outcome: draft_pr
      reason: PR is still a draft
    - if: steps.triage.outputs.priority == 'p0'
      next: urgent
  else: normal
```

```ts
step.branch({
  cases: [
    {
      if: "steps.triage.outputs.draft == true",
      finish: "skipped",
      outcome: "draft_pr",
      reason: "PR is still a draft",
    },
    { if: "steps.triage.outputs.priority == 'p0'", next: "urgent" },
  ],
  else: "normal",
});
```

The first case whose `if` holds wins, and `else` is required. A case or `else` takes a `next` step or a `finish`. A branch takes `max_loops` with `on_max_loops_exceeded`, and no `concurrency`, `pace`, `retry` or timeout. Use a branch to route around a step.

## Finishing a run

A route names a step or finishes the run. `success`, `failed` and `skipped` are the shorthand for `finish:`, so no step can have one of those names.

| `finish:` | Run status  | Takes                          |
| --------- | ----------- | ------------------------------ |
| `success` | `succeeded` | `outcome`, `reason`, `outputs` |
| `failed`  | `failed`    | `reason`                       |
| `skipped` | `skipped`   | `outcome`, `reason`, `outputs` |

A run is `cancelled` only when something outside the workflow stops it.

```yaml
on:
  merged:
    finish: success
    outcome: merged
    reason: The pull request was merged.
    outputs:
      sha: ${{ steps.merge.outputs.sha }}
```

```ts
finish.success({ outcome: "merged", outputs: { sha: ref("steps.merge.outputs.sha") } });
finish.failed("CI stayed red");
```

`outcome` is a literal name, never an expression. It is stored as the run's `finishOutcome` and defaults to `success` or `skipped`. `reason` is a diagnostic for people and nothing routes on it. Passing a string to a `finish` helper sets `reason`.

## Step results in expressions

`steps.<id>.outcome` and `steps.<id>.outputs` hold what the step last reported. `steps.<id>.status` and `steps.<id>.error` describe its latest attempt. A failed or running retry therefore changes `status` and `error`, and leaves the earlier `outcome` and `outputs` in place.

## Step limits

`agent` and `integration` steps can cap how much they run across every run of a workflow. Use a limit when the step shares something scarce, such as a test device or a rate limited API.

```yaml
qa:
  kind: agent
  prompt: Test the pull request on the device.
  concurrency: 1
  pace: 5 / 1h
```

```ts
step.agent({
  prompt: "Test the pull request on the device.",
  concurrency: 1,
  pace: { max: 5, per: "1h" },
});
```

- `concurrency` is how many runs can be running the step at once. A run that stops to wait, for example for an integration event, gives up its place. Pausing or cancelling a run frees its place too, even if an integration call it made has not returned.
- `pace` is how many attempts can start in any window of that length. With `5 / 1h`, the sixth start comes no sooner than an hour after the first. TypeScript also takes the string form.

A held run is `waiting`, with a `pending` wait whose reason is `step_concurrency_limit` or `step_pace_limit`. Nothing is started and no credential is minted for it, and it counts once against `max_loops` however often it is retried. When a place frees under `concurrency`, or a start is withdrawn because the agent could not start, the engine wakes the held run whose attempt is oldest. `tick()` wakes the rest when their `wakeAt` passes, so call it on a timer.

Your store enforces the limits. `createWorkflowEngine` refuses a workflow with a limit unless the store sets `enforcesStepLimits: true`. Before you set it:

- Check `limits` in `beginStepAttempt` and `resumeStepAttempt`, in the same transaction that marks the attempt running, and admit nothing for a run that has paused or ended. Count only `running` attempts of runs that have not ended towards `concurrency`.
- Implement `findNextStepLimitWait`. Without it a held run waits until its `wakeAt`.

## Step retry and backoff

`agent` and `integration` steps can retry transient failures before failing the run or following `on_error`.

```yaml
diagnose:
  kind: agent
  prompt: Diagnose the failure.
  retry:
    max: 2
    backoff: 30s
    strategy: exponential
    max_backoff: 10m
  on_error: escalate
```

```ts
step.agent({
  prompt: "Diagnose the failure.",
  retry: {
    max: 2,
    backoff: "30s",
    strategy: "exponential",
    maxBackoff: "10m",
  },
  onError: "escalate",
});
```

- `max` is required and counts retries after the first failure (`2` allows up to 3 attempts per visit to the step; each visit in a loop gets a fresh budget).
- `backoff` defaults to `"30s"`. `"0s"` retries immediately while still honoring `concurrency` and `pace`.
- `strategy` defaults to `"exponential"` (factor `2`), or `"fixed"`. `max_backoff` / `maxBackoff` caps exponential delay and must be `>= backoff`.

On failure, auth leases are revoked, the attempt is recorded as `failed`, and any `concurrency` slot is freed immediately. While backing off, the next attempt is parked as `waiting` with a `pending` wait (`reason: "step_retry_backoff"`, `wakeAt: now + delayMs`). Retries never consume `max_loops`, and parked backoff waits never consume `pace` starts.

Engine-detected contract and schema errors (unregistered integration, invalid input/output/outcome/auth-grant schema) and errors marked `retryable: false` are never retried.

`createWorkflowEngine` refuses a workflow with `retry` unless the store sets `supportsStepRetry: true` and applies `next.kind === "retry"` inside `settleStepAttempt`: the write that records the failure also parks the next attempt, so a pause cannot separate the two.

## Writing a store

`WorkflowStore` documents all 20 methods, and `createMemoryWorkflowStore` is a reference implementation. Eight rules keep runs correct when a host stops halfway or two things happen at once:

- `acceptRun`, `callWorkflow`, `settleStepAttempt`, `openGate`, `pauseRun`, `resumeRun`, `cancelRun` and `transitionState` are each one atomic transaction. At most one run of a workflow's key is active.
- A `paused` or terminal run never holds a `running` attempt: `pauseRun` atomically cancels `running` attempts while leaving `waiting` attempts intact; `cancelRun`, `transitionState` (when ending) and `acceptRun` (`replace`) atomically cancel live attempts and open gates.
- `settleStepAttempt` ends the attempt, updates an open `gate` (recording `lastGate` on resolve) when given, checks `expectedTargetRunId` for `workflow` waits, and routes, parks a retry or ends the run in one write. On a `paused` run (`allowPaused !== false`), it keeps `status: "paused"` and holds a final-step `end` until `resumeRun` commits it. It resolves to `undefined` and writes nothing if any guard fails.
- `openGate` inserts the open gate and suspends the `running` attempt in one write, resolving to `undefined` with no orphan gate if the attempt or run was taken first.
- `transitionState` writes only while the run matches `expectedStatus` (and `expectedState` when set), returning `cancelledExecutions` when ending.
- `setAttemptExecutionId` persists a changed `executionId` on `running` or `cancelled` attempts (so cancel and pause retries target the real ID), skips the write when unchanged, and reports `{ active: true } | { active: false, reason }`.
- `acceptRun` (`replace`), `pauseRun`, `cancelRun` and `transitionState` (when ending) return `cancelledExecutions` for the attempts that were `running` before the write. The engine stops those agents afterwards.
- Record `finishOutcome` on `succeeded` and `skipped` runs only (never on `failed` or `cancelled`). A waiting caller routes on it. Once a run has ended, it and its attempts stay as they are; an agent the runner could not stop may still report afterwards.

If your host lets only one process advance a run at a time, pass `scheduleRunWakeup` to `createWorkflowEngine`. The engine calls it when a step limit has room, a called run ends, or a run is started by a call or leaves the queue. Without it the engine advances those runs one after another before the current call returns. One that fails to advance is logged, and `advance(runId)` tries it again.

`ingest` resumes the runs waiting on an event, then starts the workflows it triggers. A host that starts runs itself calls `deliverEvent` instead, which only does the first part.

Such a host calls `resolveWorkflowStart` to get the inputs, key and conflict rules the engine would use. It throws `WorkflowStartError` when the workflow cannot start. When `acceptRun` then returns `replaced`, open gates are already closed in the store; call `engine.cancel(cancelledRun.id)` to stop the old run's agents and revoke its leases. Repeat it if a stop failed. The old run's workflow need not be registered.

## Deploy checks

`validateWorkflowIR` refuses:

- a non-list or empty `on`
- a trigger whose `next` does not exist in `states`
- a trigger shadowed by an earlier trigger on the same `event` with no `connection` and no non-empty `filters` (including duplicate `manual.run` triggers)
- a state named `success`, `failed` or `skipped`
- `when`, `on_skipped` or `terminal`, which were replaced by branch steps and `finish`
- a `finish` that is not `success`, `failed` or `skipped`, or an `outcome` that is an expression
- a `steps.<id>.outputs.<path>` reference that the step's output schema does not declare
- an `on:` key that is not one of the step's outcomes
- an outcome with no route and no `*`
- `max_loops` without `on_max_loops_exceeded`
- a cycle in which no step has a loop limit (including cycles through `on_error`)
- `concurrency`, `pace` or `retry` on a step other than `agent` or `integration`
- `on_error` on a gate or sleep step
- an unknown key on a `workflow` step in YAML, such as `input` for `inputs`
- `active: queue` with `success: keep`
- a `workflow.call` trigger with a `connection` or `filters`
- a workflow that calls itself
- `subject`, `publish` and `wait_workflow`, which were replaced by `key` and `workflow` steps
- invalid `retry` values (`max < 1`, negative `backoff`, `max_backoff < backoff`, unknown `strategy`)

The output check follows `properties`, `additionalProperties` and `$ref` on object schemas. A schema that lists `properties` without `additionalProperties` counts as declaring only those names. Anything under `allOf`, `anyOf`, `oneOf` or `patternProperties` is not checked. A run keeps an integration output as it was returned, so a Zod output schema is not checked below a transform, `pipe`, preprocess or `catch`.

Integration outcomes come from your integrations. `createWorkflowEngine` checks them when it registers a workflow. To check at deploy time, call `validateWorkflowIR(workflow, { integrations })`. Without the integrations, and for a `workflow` step, the outcomes are unknown and their `on:` keys are not checked. Check the routes of a `workflow` step, and call cycles across several workflows, when you deploy the set together.
