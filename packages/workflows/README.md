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

## Deploy checks

`validateWorkflowIR` refuses:

- an `on:` key that is not one of the step's outcomes
- an outcome with no route and no `*`
- `max_loops` without `on_max_loops_exceeded`
- a cycle in which no step has a loop limit

Integration outcomes come from your integrations. `createWorkflowEngine` checks them when it registers a workflow. To check at deploy time, call `validateWorkflowIR(workflow, { integrations })`. Without the integrations, and for `wait_workflow`, the outcomes are unknown and their `on:` keys are not checked.
