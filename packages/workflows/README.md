# @getpaseo/workflows

The workflow engine library behind Paseo automations. You write a workflow in TypeScript or YAML, and the engine runs it against a store, runner and gate sink that your host supplies.

| Entry point                   | What it holds                                            |
| ----------------------------- | -------------------------------------------------------- |
| `@getpaseo/workflows`         | The engine, key/input helpers, and host interfaces       |
| `@getpaseo/workflows/dsl`     | TypeScript workflows: `defineWorkflow`, `step`, `finish` |
| `@getpaseo/workflows/yaml`    | Workflow files: `compileWorkflowYaml`                    |
| `@getpaseo/workflows/ir`      | The compiled workflow and `validateWorkflowIR`           |
| `@getpaseo/workflows/testing` | In-memory store, fake runner, fake gate sink and clock   |

## Triggers, inputs, and keys

`on` is an ordered list of triggers. Each trigger declares an `event`, optional `connection`, `filters`, `recurrence`, `inputs` mapping, `on_conflict` override, and the `next` step where matching runs start.

Top-level `key` identifies a unit of work across runs (defaulting to the run ID when omitted). `on_conflict` governs concurrent `active` runs (`keep`, `queue`, or `replace`, default `keep`) and previously `succeeded` runs (`keep` or `replace`, default `replace`). `failed`, `skipped`, and `cancelled` runs never hold a key.

```yaml
inputs:
  pr_number:
    type: number
    required: true
  head_sha:
    type: string
    required: true
key: "acme/widget#${{ inputs.pr_number }}@${{ inputs.head_sha }}"
on_conflict:
  active: keep
  success: keep
on:
  - event: acme.pr_synchronized
    connection: acme-main
    filters:
      repo: acme/widget
    inputs:
      pr_number: ${{ event.pull_request.number }}
      head_sha: ${{ event.pull_request.head.sha }}
    next: review
  - event: manual.run
    on_conflict: replace
    next: review
  - event: workflow.call
    next: review
```

- Triggers match in declaration order; the first match wins.
- An earlier trigger on an `event` with no `connection` and no non-empty `filters` shadows any later trigger on the same `event` and is refused by `validateWorkflowIR`.
- `on[i].inputs` maps webhook fields into top-level `inputs` once at start time. `required: true`, primitive `type`, and `choices` are enforced uniformly across event triggers, `manual.run`, and `workflow.call`.
- `evaluateWorkflowKey` refuses a start if any interpolated expression in `key` evaluates to `null`, `undefined`, or an empty/whitespace-only string.
- Inside a run, `${{ run.key }}` resolves to the evaluated key (or the run ID if `key` was omitted).
- Combining `active: queue` with `success: keep` is refused at validation time. Shorthand `on_conflict: replace` expands to `{ active: replace, success: replace }`.
- `defineTrigger` and the single-state `run:` YAML shorthand take the same `on` list without `next`, since their only state is `run`.

## Finish targets

Runs end in one of four terminal statuses: `succeeded`, `failed`, `skipped`, or `cancelled`.

- Workflows finish themselves with `finish: success | failed | skipped` (or shorthand strings `success`, `failed`, `skipped`). `cancelled` is produced only by external cancellation or `replace`, never by `finish`.
- `outcome` is a literal string only (never an expression). It defaults to `"success"` on `finish: success` and `"skipped"` on `finish: skipped`, and is not allowed on `finish: failed`.
- `reason` is human-readable diagnostic text and is never routed on.
- `outputs` is allowed on `finish: success` and `finish: skipped`.
- Step names `success`, `failed`, and `skipped` are reserved.

```yaml
on:
  approved:
    finish: success
    outcome: approved
    outputs:
      confidence: ${{ steps.review.outputs.confidence }}
  draft:
    finish: skipped
    outcome: draft_pr
    reason: Pull request is still a draft.
```

## Branching (`kind: branch`)

Use `kind: branch` for conditional routing. `cases` are evaluated in order and accept any transition target (`next` or `finish`). `else` is required and accepts any transition target.

```yaml
decide:
  kind: branch
  cases:
    - if: "steps.triage.outputs.draft == true"
      finish: skipped
      outcome: draft_pr
    - if: "steps.triage.outputs.priority == 'p0'"
      next: urgent
  else: normal
```

When a referenced step declares an `output` JSON Schema (or Zod schema in TypeScript), `validateWorkflowIR` validates property paths in `steps.<id>.outputs.<prop>` so typos fail validation instead of falling through to `else`.

## Calling another workflow (`kind: workflow`)

A workflow that declares `- event: workflow.call` in `on` can be invoked from another workflow with `kind: workflow`.

```yaml
review:
  kind: workflow
  workflow: acme-pr-review
  inputs:
    pr_number: ${{ steps.fix.outputs.pr_number }}
    head_sha: ${{ steps.fix.outputs.head_sha }}
  on_conflict:
    success: replace
  timeout: 1h
  on:
    approved: merge
    changes_requested: rework
    draft_pr:
      finish: skipped
      outcome: draft_pr
  on_timeout: arbiter
  on_error: arbiter
```

- The callee owns `on_conflict.active`. A caller may override `on_conflict.success` only.
- Under `success: keep`, the store checks the latest finished run for that key and reuses it only if that run ended `succeeded`.
- Under `active: replace`, cancelling the active run moves waiting callers atomically to the replacement run without waking them early.
- Mapped callee outcomes from `finish: success` and `finish: skipped` route through `on`. Timeouts route through `on_timeout` without cancelling the shared callee run. Everything else (callee `failed` or `cancelled`, missing or disabled target, missing required input, refused key, or unmapped callee outcome) routes through `on_error` (or fails the caller if no `on_error` is set).
- `steps.<id>.status` and `steps.<id>.error` expose the latest attempt's status and error while preserving prior `outcome` and `outputs` across failed retries.

## Outcomes and routes

A step ends with an outcome or an engine result. `on:` routes outcomes. Each engine result has its own field.

An **outcome** is a name the step can report. An **output** is data; the engine never reads it to route.

| Step        | Its outcomes                                       |
| ----------- | -------------------------------------------------- |
| Agent       | The names in `outcomes`. Without the list, `ok`    |
| Integration | The names its integration lists. Without any, `ok` |
| Gate        | The choice ids                                     |
| Sleep       | `done`                                             |
| Workflow    | The callee's literal `finish` outcome              |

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

### Engine results

| Engine result      | Workflow file           | TypeScript           | Stored step status |
| ------------------ | ----------------------- | -------------------- | ------------------ |
| Timed out          | `on_timeout`            | `onTimeout`          | `timed_out`        |
| Loop limit reached | `on_max_loops_exceeded` | `onMaxLoopsExceeded` | No new attempt     |
| Step error         | `on_error`              | `onError`            | `failed`           |

Only `gate`, `integration`, and `workflow` steps can time out. Only `agent` and `integration` steps support `concurrency`, `pace`, and `retry`. Only `agent`, `integration`, and `workflow` steps support `on_error`.

`*` in `on:` catches any declared outcome without its own route. It never catches an engine result.

## Step limits

`agent` and `integration` steps can cap how much they run across every run of a workflow.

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

Your store enforces the limits. `createWorkflowEngine` refuses a workflow with a limit unless the store sets `enforcesStepLimits: true`.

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

- `max` is required and counts retries after the first failure.
- `backoff` defaults to `"30s"`. `strategy` defaults to `"exponential"` (factor `2`), or `"fixed"`. `max_backoff` / `maxBackoff` caps exponential delay and must be `>= backoff`.
- Engine-detected contract and schema errors and errors marked `retryable: false` are never retried.
- `createWorkflowEngine` refuses a workflow with `retry` unless the store sets `supportsStepRetry: true`.

## Atomic `WorkflowStore` operations

Host stores back workflow composition and queueing with four atomic operations:

- `acceptRun`: resolves key conflicts (`keep`, `queue`, `replace`, and `success: keep` latest-finished reuse); `replace` cancels the active run and moves its waiting callers to the new run in one transaction.
- `callWorkflow`: checks caller liveness, resolves the target run, and persists the caller's `workflow` wait in one transaction.
- `finishRun`: records terminal status, collects waiting callers, and promotes the oldest queued run only when no active run holds the key.
- `settleWorkflowCall`: completes the caller's step attempt, removes its wait, and transitions or finishes the caller in one transaction.

## Deploy checks

`validateWorkflowIR` refuses:

- a non-list or empty `on`
- a trigger whose `next` does not exist in `states`, or a shadowed trigger
- steps named `success`, `failed`, or `skipped`
- expression syntax or `*` in a `finish` `outcome`, or `outcome`/`outputs` on `finish: failed`
- `active: queue` combined with `success: keep` (at top level or after per-trigger overrides)
- an `on:` key that is not one of the step's outcomes, or a declared outcome with no route and no `*`
- invalid step output property references in `branch` cases or other expressions when an `output` schema is declared
- `max_loops` without `on_max_loops_exceeded`, or an unguarded cycle
- `concurrency`, `pace`, or `retry` on unsupported step kinds, or invalid `retry` values
