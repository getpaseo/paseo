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

`on` is an ordered list of triggers. Each trigger declares an `event`, optional `connection`, `filters`, and `recurrence`, and the `next` step where matching runs start. There is no workflow-level `initial`.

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
- `defineTrigger` and the single-state `run:` YAML shorthand take the same `on` list without `next`, since their only state is `run`.
- `engine.start({ workflowId })` starts at the `manual.run` trigger's `next` step and throws if none exists. With `event`, it matches `on` in order and throws if no trigger matches.

## Outcomes and routes

A step ends with an outcome or an engine result. `on:` routes outcomes. Each engine result has its own field.

An **outcome** is a name the step can report. An **output** is data; the engine never reads it to route.

| Step            | Its outcomes                                                 |
| --------------- | ------------------------------------------------------------ |
| Agent           | The names in `outcomes`. Without the list, `ok`              |
| Integration     | The names its integration lists. Without any, `ok`           |
| Gate            | The choice ids                                               |
| Sleep           | `done`                                                       |
| `wait_workflow` | The awaited payload's `verdict`, else `outcome`, else `done` |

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
| Skipped by `when`  | `on_skipped`            | `onSkipped`          | `skipped`          |
| Loop limit reached | `on_max_loops_exceeded` | `onMaxLoopsExceeded` | No new attempt     |
| Step error         | `on_error`              | `onError`            | `failed`           |

Only gate, integration and `wait_workflow` steps can time out. `on_timeout` on an agent or sleep step is refused. Only agent and integration steps support `retry` and `on_error`.

A timed out or skipped step is stored with no outcome. Their names are not reserved: you can declare an outcome called `timeout`.

`*` in `on:` catches any declared outcome without its own route. It never catches an engine result. A step that times out without `on_timeout`, is skipped without `on_skipped`, or fails without `on_error` fails the run even if it has a `*` route.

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

- Check `limits` in `beginStepAttempt` and `resumeStepAttempt`, in the same transaction that marks the attempt running, and admit nothing for a run that has paused or ended.
- Implement `findNextStepLimitWait`. Without it a held run waits until its `wakeAt`.
- If your host lets only one process advance a run at a time, pass `scheduleRunWakeup` to `createWorkflowEngine`. Without it the engine advances the woken run inside the current call.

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

Your store must support atomic parked inserts before running workflows with `retry`. `createWorkflowEngine` refuses a workflow with `retry` unless the store sets `supportsStepRetry: true` and honors `BeginStepAttemptInput.park` without starting the attempt.

## Deploy checks

`validateWorkflowIR` refuses:

- a non-list or empty `on`
- a trigger whose `next` does not exist in `states`
- a trigger shadowed by an earlier trigger on the same `event` with no `connection` and no non-empty `filters` (including duplicate `manual.run` triggers)
- an `on:` key that is not one of the step's outcomes
- an outcome with no route and no `*`
- `max_loops` without `on_max_loops_exceeded`
- a cycle in which no step has a loop limit (including cycles through `on_error`)
- `concurrency`, `pace`, `retry`, or `on_error` on a step other than `agent` or `integration`
- invalid `retry` values (`max < 1`, negative `backoff`, `max_backoff < backoff`, unknown `strategy`)

Integration outcomes come from your integrations. `createWorkflowEngine` checks them when it registers a workflow. To check at deploy time, call `validateWorkflowIR(workflow, { integrations })`. Without the integrations, and for `wait_workflow`, the outcomes are unknown and their `on:` keys are not checked.
