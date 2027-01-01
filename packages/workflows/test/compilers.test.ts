import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineTrigger, defineWorkflow, expr, finish, ref, step, tpl } from "../src/dsl.js";
import { validateWorkflowIR, type WorkflowIR } from "../src/ir.js";
import { compileWorkflowYaml } from "../src/yaml.js";

describe("DSL and YAML byte-identical IR compilation", () => {
  it("compiles 1-state trigger shorthand identically from TS DSL and YAML", () => {
    const yamlSource = `
name: acme-priority-review
enabled: true
on:
  - event: acme.pull_request_label_added
    connection: acme-main
    filters:
      repo: acme/widget
      label: priority-review
max_runtime: 1h
run:
  target:
    daemon: factory
    cwd: /srv/acme/widget
    worktree:
      mode: branch-off
      base: origin/main
      newBranch: priority-review-\${{ paseo.execution.id }}
  agent:
    provider: claude
    model: claude-opus-5-5
    mode: bypassPermissions
    thinkingOptionId: medium
  continuation:
    mode: new
  max_runtime: 30m
  idle_timeout: 10m
  auto_archive: true
  background: true
  acme:
    connection: acme-main
    repositories: [acme/widget]
    permissions:
      contents: read
      pull_requests: write
  prompt: "Review priority PR #\${{ paseo.context.acme.item.number }}."
  outputs:
    acme.reply:
      max: 3
`;

    const dslIR = defineTrigger({
      name: "acme-priority-review",
      enabled: true,
      on: [
        {
          event: "acme.pull_request_label_added",
          connection: "acme-main",
          filters: { repo: "acme/widget", label: "priority-review" },
        },
      ],
      maxRuntime: "1h",
      run: {
        target: {
          daemon: "factory",
          cwd: "/srv/acme/widget",
          worktree: {
            mode: "branch-off",
            base: "origin/main",
            newBranch: tpl`priority-review-${expr.executionId()}`,
          },
        },
        agent: {
          provider: "claude",
          model: "claude-opus-5-5",
          mode: "bypassPermissions",
          thinkingOptionId: "medium",
        },
        continuation: { mode: "new" },
        maxRuntime: "30m",
        idleTimeout: "10m",
        autoArchive: true,
        background: true,
        auth: {
          acme: {
            connection: "acme-main",
            repositories: ["acme/widget"],
            permissions: { contents: "read", pull_requests: "write" },
          },
        },
        prompt: tpl`Review priority PR #${ref("event.acme.item.number")}.`,
        outputs: {
          "acme.reply": { max: 3 },
        },
      },
    });

    const yamlIR = compileWorkflowYaml(yamlSource);

    expect(JSON.stringify(dslIR)).toBe(JSON.stringify(yamlIR));
    expect(JSON.parse(JSON.stringify(yamlIR))).toEqual(yamlIR);
    expect(yamlIR.on[0]?.next).toBe("run");
    expect(Object.keys(yamlIR.states)).toEqual(["run"]);
    expect(yamlIR.states["run"]?.kind).toBe("agent");
  });

  it("compiles a full multi-step workflow with Zod schemas, integration waits, kind: workflow, kind: branch, gates, and sleep identically", () => {
    const FixOutputSchema = z.object({
      pr_number: z.number(),
      head_sha: z.string(),
    });

    const dslIR = defineWorkflow({
      id: "acme-issue-to-pr",
      inputs: {
        repo: { type: "string", required: true },
        issue_number: { type: "number", required: true },
      },
      key: tpl`${ref("inputs.repo")}#${ref("inputs.issue_number")}`,
      onConflict: { active: "keep", success: "replace" },
      on: [
        {
          event: "acme.issue_created",
          connection: "acme-main",
          filters: { repo: "acme/widget" },
          inputs: {
            repo: ref("event.acme.repo"),
            issue_number: ref("event.acme.issue_number"),
          },
          next: "fix",
        },
      ],
      steps: {
        fix: step.agent({
          maxLoops: 3,
          prompt: tpl`Fix #${ref("inputs.issue_number")}.`,
          auth: { acme: { connection: "acme-main", scope: "write" } },
          outcomes: ["pr_ready", "needs_maintainer"],
          output: FixOutputSchema,
          on: {
            pr_ready: "wait_ci",
            needs_maintainer: "maintainer_gate",
          },
          onMaxLoopsExceeded: "maintainer_gate",
        }),
        wait_ci: step.integration("acme.wait_ci", {
          input: {
            repo: "acme/widget",
            pr_number: ref("steps.fix.outputs.pr_number"),
            head_sha: ref("steps.fix.outputs.head_sha"),
          },
          timeout: "90m",
          on: {
            green: "review",
            red: "fix",
          },
          onTimeout: "maintainer_gate",
        }),
        review: step.workflow({
          workflow: "acme-review",
          inputs: {
            pr_number: ref("steps.fix.outputs.pr_number"),
            head_sha: ref("steps.fix.outputs.head_sha"),
          },
          onConflict: { success: "replace" },
          timeout: "1h",
          on: {
            approved: "cooldown",
            changes_requested: "fix",
          },
          onTimeout: "maintainer_gate",
          onError: "maintainer_gate",
        }),
        cooldown: step.sleep({
          duration: "5m",
          on: { done: "merge" },
        }),
        maintainer_gate: step.gate({
          title: tpl`Decision needed on #${ref("inputs.issue_number")}`,
          summary: expr.coalesce(ref("steps.review.outputs.reason"), "manual review"),
          recommended: "rework",
          choices: [
            { id: "merge_anyway", label: "Merge anyway" },
            { id: "rework", label: "Rework", description: "Try fix again" },
          ],
          timeout: "14d",
          onTimeout: finish.skipped({ outcome: "gate_expired", reason: "Gate timed out" }),
          on: {
            merge_anyway: "merge",
            rework: "fix",
          },
        }),
        merge: step.integration("acme.merge_pr", {
          auth: { acme: { connection: "acme-main", scope: "write" } },
          input: {
            pr_number: ref("steps.fix.outputs.pr_number"),
            note: expr.coalesce(ref("gate.note"), "auto-merged"),
          },
          on: {
            merged: finish.success({
              outcome: "merged",
              outputs: {
                pr_number: ref("steps.fix.outputs.pr_number"),
                head_sha: ref("steps.fix.outputs.head_sha"),
              },
            }),
            conflict: "fix",
          },
        }),
      },
    });

    const yamlSource = `
id: acme-issue-to-pr
inputs:
  repo: { type: string, required: true }
  issue_number: { type: number, required: true }
key: "{{ inputs.repo }}#{{ inputs.issue_number }}"
on_conflict:
  active: keep
  success: replace
on:
  - event: acme.issue_created
    connection: acme-main
    filters:
      repo: acme/widget
    inputs:
      repo: "{{ event.acme.repo }}"
      issue_number: "{{ event.acme.issue_number }}"
    next: fix
states:
  fix:
    kind: agent
    max_loops: 3
    prompt: "Fix #{{ inputs.issue_number }}."
    auth:
      acme:
        connection: acme-main
        scope: write
    outcomes: [pr_ready, needs_maintainer]
    output:
      schema:
        type: object
        properties:
          pr_number:
            type: number
          head_sha:
            type: string
        required: [pr_number, head_sha]
        additionalProperties: false
    on:
      pr_ready: wait_ci
      needs_maintainer: maintainer_gate
    on_max_loops_exceeded: maintainer_gate
  wait_ci:
    kind: acme.wait_ci
    input:
      repo: acme/widget
      pr_number: "{{ steps.fix.outputs.pr_number }}"
      head_sha: "{{ steps.fix.outputs.head_sha }}"
    timeout: 90m
    on:
      green: review
      red: fix
    on_timeout: maintainer_gate
  review:
    kind: workflow
    workflow: acme-review
    inputs:
      pr_number: "{{ steps.fix.outputs.pr_number }}"
      head_sha: "{{ steps.fix.outputs.head_sha }}"
    on_conflict:
      success: replace
    timeout: 1h
    on:
      approved: cooldown
      changes_requested: fix
    on_timeout: maintainer_gate
    on_error: maintainer_gate
  cooldown:
    kind: sleep
    duration: 5m
    on:
      done: merge
  maintainer_gate:
    kind: gate
    title: "Decision needed on #{{ inputs.issue_number }}"
    summary: "{{ steps.review.outputs.reason ?? 'manual review' }}"
    recommended: rework
    choices:
      - { id: merge_anyway, label: Merge anyway }
      - { id: rework, label: Rework, description: Try fix again }
    timeout: 14d
    on_timeout:
      finish: skipped
      outcome: gate_expired
      reason: Gate timed out
    on:
      merge_anyway: merge
      rework: fix
  merge:
    kind: acme.merge_pr
    auth:
      acme:
        connection: acme-main
        scope: write
    input:
      pr_number: "{{ steps.fix.outputs.pr_number }}"
      note: "{{ gate.note ?? 'auto-merged' }}"
    on:
      merged:
        finish: success
        outcome: merged
        outputs:
          pr_number: "{{ steps.fix.outputs.pr_number }}"
          head_sha: "{{ steps.fix.outputs.head_sha }}"
      conflict: fix
`;

    const yamlIR = compileWorkflowYaml(yamlSource);

    expect(JSON.stringify(dslIR)).toBe(JSON.stringify(yamlIR));
    expect(validateWorkflowIR(JSON.parse(JSON.stringify(dslIR)) as WorkflowIR)).toEqual(dslIR);
  });

  it("compiles scheduled 1-state trigger shorthand with recurrence unchanged", () => {
    const scheduledYaml = `
name: acme-scheduled-sweep
enabled: false
on:
  - event: manual.run
  - event: schedule.tick
    recurrence:
      start: "2026-10-13T12:20:00"
      rule: "FREQ=HOURLY;INTERVAL=2;BYMINUTE=20;BYSECOND=0"
      timezone: "Europe/Berlin"
run:
  target:
    daemon: factory
    cwd: /srv/acme/bot
  agent:
    provider: codex
    model: gpt-6.1-terra
    mode: full-access
    thinkingOptionId: medium
  continuation:
    mode: new
  max_runtime: 40m
  idle_timeout: 10m
  auto_archive: true
  background: true
  acme:
    connection: acme-main
    repositories: [acme/widget]
    permissions:
      issues: write
    duration: 1h
  prompt: |
    Run sweep.
    \${{ paseo.prompt }}
`;
    const ir = compileWorkflowYaml(scheduledYaml);
    expect(ir.id).toBe("acme-scheduled-sweep");
    expect(ir.enabled).toBe(false);
    expect(ir.on.every((trigger) => trigger.next === "run")).toBe(true);
    expect(ir.on.find((trigger) => trigger.event === "schedule.tick")?.recurrence?.rule).toContain(
      "FREQ=HOURLY",
    );
    const runStep = ir.states["run"];
    expect(runStep?.kind).toBe("agent");
    if (runStep?.kind === "agent") {
      expect(runStep.auth?.["acme"]?.connection).toBe("acme-main");
    }
  });
});
