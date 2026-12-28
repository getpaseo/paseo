# @getpaseo/workflows

The workflow engine library behind Paseo automations. You write a workflow in TypeScript or YAML, and the engine runs it against a store, runner and gate sink that your host supplies.

| Entry point                   | What it holds                                          |
| ----------------------------- | ------------------------------------------------------ |
| `@getpaseo/workflows`         | The engine and the host interfaces                     |
| `@getpaseo/workflows/dsl`     | TypeScript workflows: `defineWorkflow`, `step`         |
| `@getpaseo/workflows/yaml`    | Workflow files: `compileWorkflowYaml`                  |
| `@getpaseo/workflows/ir`      | The compiled workflow and `validateWorkflowIR`         |
| `@getpaseo/workflows/testing` | In-memory store, fake runner, fake gate sink and clock |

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

Only gate, integration and `wait_workflow` steps can time out. `on_timeout` on an agent or sleep step is refused.

A timed out or skipped step is stored with no outcome. Their names are not reserved: you can declare an outcome called `timeout`.

`*` in `on:` catches any declared outcome without its own route. It never catches an engine result. A step that times out without `on_timeout`, or is skipped without `on_skipped`, fails the run even if it has a `*` route.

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

## Deploy checks

`validateWorkflowIR` refuses:

- an `on:` key that is not one of the step's outcomes
- an outcome with no route and no `*`
- `max_loops` without `on_max_loops_exceeded`
- a cycle in which no step has a loop limit
- `concurrency` or `pace` on a step other than `agent` or `integration`

Integration outcomes come from your integrations. `createWorkflowEngine` checks them when it registers a workflow. To check at deploy time, call `validateWorkflowIR(workflow, { integrations })`. Without the integrations, and for `wait_workflow`, the outcomes are unknown and their `on:` keys are not checked.
