import { describe, expect, it } from "vitest";
import type { HubTrigger } from "../../hub-client/index.js";
import { isRunnable, readManualTrigger } from "./manual-trigger.js";

function makeTrigger(
  name: string,
  yaml: string,
  format: HubTrigger["format"] = "workflow_v2",
): HubTrigger {
  return {
    id: `trig_${name}`,
    name,
    enabled: true,
    format,
    yaml,
  };
}

describe("readManualTrigger", () => {
  it("recognizes manual.run and inputs in version 2 list shape", () => {
    const parsed = readManualTrigger(
      makeTrigger(
        "issue-v2",
        `version: 2
name: issue-v2
on:
  - event: github.issue_created
    filters:
      repo: acme/widget
    next: triage
  - event: manual.run
    next: diagnose
inputs:
  issue:
    type: number
    required: true
  env:
    type: string
    choices: [staging, prod, null]
states:
  triage:
    kind: agent
    prompt: Triage
  diagnose:
    kind: agent
    prompt: Diagnose
`,
      ),
    );

    expect(parsed).toEqual({
      name: "issue-v2",
      enabled: true,
      manual: true,
      inputs: [
        { name: "issue", type: "number", required: true },
        { name: "env", type: "string", choices: ["staging", "prod"] },
      ],
    });
    expect(isRunnable(parsed!)).toBe(true);
  });

  it("reports manual=false for version 2 list shape without manual.run", () => {
    const parsed = readManualTrigger(
      makeTrigger(
        "events-only",
        `version: 2
name: events-only
on:
  - event: github.issue_created
    next: triage
states:
  triage:
    kind: agent
    prompt: Triage
`,
      ),
    );

    expect(parsed).toEqual({
      name: "events-only",
      enabled: true,
      manual: false,
      inputs: [],
    });
    expect(isRunnable(parsed!)).toBe(false);
  });

  it("continues to recognize manual.run and inputs in version 1 map shape", () => {
    const parsed = readManualTrigger(
      makeTrigger(
        "deploy-v1",
        `name: deploy-v1
on:
  manual.run: {}
  github.push: {}
inputs:
  environment:
    type: string
    required: true
    default: staging
run:
  prompt: Deploy
`,
        "single_run",
      ),
    );

    expect(parsed).toEqual({
      name: "deploy-v1",
      enabled: true,
      manual: true,
      inputs: [{ name: "environment", type: "string", required: true, default: "staging" }],
    });
    expect(isRunnable(parsed!)).toBe(true);
  });

  it("reports manual=false for version 1 map shape without manual.run", () => {
    const parsed = readManualTrigger(
      makeTrigger(
        "push-v1",
        `name: push-v1
on:
  github.push: {}
run:
  prompt: Check
`,
        "single_run",
      ),
    );

    expect(parsed).toEqual({
      name: "push-v1",
      enabled: true,
      manual: false,
      inputs: [],
    });
    expect(isRunnable(parsed!)).toBe(false);
  });
});
