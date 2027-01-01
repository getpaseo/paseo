import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { render } from "../../../output/render.js";
import type { HubCredentialStore, StoredHubCredential } from "../credentials.js";
import { HubCommandError } from "../error.js";
import { HubHttpClient } from "../hub-client/index.js";
import { runHubRun, type HubRunOptions, type HubRunPrompts } from "./index.js";

const servers: Array<ReturnType<typeof createServer>> = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })));
});

const deployTrigger = trigger(
  "deploy",
  `name: deploy
on:
  manual.run: {}
inputs:
  environment:
    type: string
    required: true
    choices: [staging, production]
  replicas:
    type: number
    default: 1
  dry_run:
    type: boolean
run:
  prompt: Deploy.
`,
);

const workflowV2Trigger = trigger(
  "triage-v2",
  `version: 2
name: triage-v2
on:
  manual.run: {}
inputs:
  severity:
    type: string
    required: true
    choices: [low, high]
initial: triage
states:
  triage:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Triage \${{ inputs.severity }}"
    on:
      ok:
        terminal: done
`,
  "workflow_v2",
);

describe("Hub manual run", () => {
  it("starts a trigger by name with the stored login and nothing else to type", async () => {
    const hub = await startHub();
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const result = await cli.run("deploy", undefined);

    assert.equal(hub.requests.length, 1);
    const [request] = hub.requests;
    assert.equal(request?.route, "POST /api/v1/manual-runs");
    assert.equal(request?.authorization, "Bearer stored-secret");
    const { deliveryKey, ...body } = (request?.body ?? {}) as Record<string, unknown>;
    assert.match(String(deliveryKey), /^[0-9a-f-]{36}$/u);
    assert.deepEqual(body, {
      projectSlug: "default",
      trigger: "deploy",
      actor: "paseo-cli",
      input: "",
    });
    assert.deepEqual(result.data, { ...dispatched(String(deliveryKey)), origin: hub.origin });
    assert.deepEqual(cli.progress, [`Running deploy on ${hub.origin}`]);
  });

  it("renders a calm table, the run ID alone, and Hub's fields as JSON and YAML", async () => {
    const hub = await startHub();
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const result = await cli.run("deploy", undefined, { deliveryKey: "build-42" });

    const table = render(result, { format: "table", noColor: true });
    assert.match(table, /^TRIGGER\s+RUN ID\s+STATUS\s+HUB/u);
    assert.match(table, new RegExp(`deploy\\s+${runId}\\s+running\\s+${hub.origin}`, "u"));
    assert.equal(render(result, { quiet: true }), runId);
    assert.deepEqual(JSON.parse(render(result, { format: "json" })), {
      ...dispatched("build-42"),
      origin: hub.origin,
    });
    assert.match(render(result, { format: "yaml" }), new RegExp(`triggerRunId: ${runId}`, "u"));
  });

  it("sends inputs as Hub's leading name=value tokens, followed by the prompt", async () => {
    const hub = await startHub({ triggers: [deployTrigger] });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await cli.run("deploy", "ship the hotfix", {
      input: ["environment=staging", "replicas=3"],
      actor: "alice",
      deliveryKey: "build-42",
    });

    assert.deepEqual(hub.dispatches(), [
      {
        projectSlug: "default",
        trigger: "deploy",
        actor: "alice",
        deliveryKey: "build-42",
        input: "environment=staging replicas=3 ship the hotfix",
      },
    ]);
  });

  it("reads the prompt from a file and takes explicit Hub authority and project", async () => {
    const hub = await startHub();
    const cli = harness({
      env: { PASEO_HUB_URL: hub.origin, PASEO_HUB_API_KEY: "env-secret" },
      login: { origin: "https://other.test", credential: "stored-secret" },
    });
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-hub-run-"));
    directories.push(directory);
    await writeFile(path.join(directory, "prompt.md"), "# Fix\n\nthe sync\n");
    cli.cwd = directory;

    await cli.run("deploy", undefined, {
      promptFile: "prompt.md",
      project: "payments",
      apiKey: "flag-secret",
    });

    assert.equal(hub.requests[0]?.authorization, "Bearer flag-secret");
    assert.deepEqual(
      hub.dispatches().map(({ projectSlug, input }) => ({ projectSlug, input })),
      [{ projectSlug: "payments", input: "# Fix\n\nthe sync" }],
    );
  });

  it("refuses two prompt sources and an unreadable prompt file before contacting Hub", async () => {
    const hub = await startHub();
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await rejectsWith(
      cli.run("deploy", "text", { promptFile: "prompt.md" }),
      "HUB_RUN_PROMPT_CONFLICT",
      /prompt argument or --prompt-file/u,
    );
    await rejectsWith(
      cli.run("deploy", undefined, { promptFile: "/nonexistent/prompt.md" }),
      "HUB_RUN_PROMPT_UNREADABLE",
      /\/nonexistent\/prompt\.md/u,
    );
    assert.deepEqual(hub.requests, []);
  });

  it.each([
    ["environment", /name=value/u],
    ["Environment=staging", /lowercase/u],
    ["environment=eu west", /cannot contain spaces/u],
  ])("refuses --input %j before contacting Hub", async (input, message) => {
    const hub = await startHub();
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await rejectsWith(cli.run("deploy", undefined, { input: [input] }), "HUB_RUN_INPUT", message);

    assert.deepEqual(hub.requests, []);
  });

  it("refuses an undeclared input, which Hub would silently read as prompt text", async () => {
    const hub = await startHub({ triggers: [deployTrigger] });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const error = await rejectsWith(
      cli.run("deploy", undefined, { input: ["enviroment=production"] }),
      "HUB_RUN_INPUT",
      /Trigger "deploy" has no input "enviroment"/u,
    );

    assert.equal(
      error.details,
      [
        'Inputs of "deploy":',
        "  -i environment=<staging|production>  required",
        "  -i replicas=<number>                 default 1",
        "  -i dry_run=<true|false>",
      ].join("\n"),
    );
    assert.deepEqual(hub.dispatches(), []);
  });

  it("reads declared inputs from a preserved legacy multistep trigger", async () => {
    const legacy = {
      ...trigger(
        "release",
        `name: release
legacy_multistep:
  trigger:
    name: release
    on: manual.run
    inputs:
      channel:
        type: string
        required: false
`,
      ),
      format: "legacy_multistep" as const,
    };
    const hub = await startHub({ triggers: [legacy] });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await rejectsWith(
      cli.run("release", undefined, { input: ["chanel=beta"] }),
      "HUB_RUN_INPUT",
      /no input "chanel"/u,
    );
    await cli.run("release", undefined, { input: ["channel=beta"] });

    assert.deepEqual(
      hub.dispatches().map(({ input }) => input),
      ["channel=beta"],
    );
  });

  it("still runs with a dispatch-only API key and says the input names were not checked", async () => {
    const hub = await startHub({
      list: problem(403, "insufficient_scope", "Insufficient scope"),
    });
    const cli = harness({ env: { PASEO_HUB_URL: hub.origin, PASEO_HUB_API_KEY: "ci-secret" } });

    await cli.run("deploy", undefined, { input: ["environment=staging"], json: true });

    assert.deepEqual(
      hub.dispatches().map(({ input }) => input),
      ["environment=staging"],
    );
    assert.deepEqual(cli.progress, [
      "Input names were not checked: this credential cannot list triggers (configuration:validate).",
    ]);
  });

  it("does not run when the input names could not be checked because Hub failed", async () => {
    const hub = await startHub({
      list: problem(503, "infrastructure_unavailable", "Service unavailable"),
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await assert.rejects(cli.run("deploy", undefined, { input: ["environment=staging"] }));

    assert.deepEqual(hub.dispatches(), []);
  });

  it.each([
    ["nope", 'No manual trigger "nope" on', "Manual triggers: deploy"],
    ["paused", 'Trigger "paused" is disabled on', "Enable it in Hub, then run it again."],
    [
      "on-push",
      'Trigger "on-push" has no manual.run event',
      "Add `manual.run: {}` under `on` and deploy it.",
    ],
  ])("explains why %s cannot run", async (name, message, details) => {
    const hub = await startHub({
      triggers: [
        deployTrigger,
        { ...trigger("paused", "name: paused\non:\n  manual.run: {}\n"), enabled: false },
        trigger("on-push", "name: on-push\non:\n  github.push: {}\n"),
      ],
      run: problem(404, "trigger_not_found", "Trigger not found"),
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const error = await rejectsWith(
      cli.run(name, undefined),
      "HUB_TRIGGER_NOT_FOUND",
      new RegExp(message, "u"),
    );

    assert.equal(error.details, details);
  });

  it("treats Hub's missing default project as an unknown trigger", async () => {
    const hub = await startHub({
      triggers: [deployTrigger],
      run: problem(404, "project_not_found", "Project not found"),
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await rejectsWith(
      cli.run("nope", undefined),
      "HUB_TRIGGER_NOT_FOUND",
      /No manual trigger "nope"/u,
    );
    await rejectsWith(
      cli.run("nope", undefined, { project: "payments" }),
      "HUB_NOT_FOUND",
      /Project not found/u,
    );
  });

  it("prints Hub's input validation verbatim, with the declared inputs", async () => {
    const hub = await startHub({
      triggers: [deployTrigger],
      run: problem(400, "invalid_input", "Invalid trigger input", [
        { path: ["input"], message: "required input environment is missing" },
      ]),
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const error = await rejectsWith(
      cli.run("deploy", undefined),
      "HUB_INVALID_INPUT",
      /^Invalid trigger input: required input environment is missing$/u,
    );

    assert.match(error.details ?? "", /^Inputs of "deploy":\n {2}-i environment=/u);
  });

  it.each([
    [
      problem(403, "actor_forbidden", "Actor forbidden"),
      "HUB_REQUEST_FAILED",
      /--actor <name>.*filters\.from_users/u,
    ],
    [
      problem(401, "unauthorized", "Authentication required"),
      "HUB_REQUEST_FAILED",
      /paseo hub login http/u,
    ],
    [
      problem(409, "dispatch_conflict", "Run not dispatched"),
      "HUB_REQUEST_FAILED",
      /--delivery-key build-42/u,
    ],
    [
      problem(503, "infrastructure_unavailable", "Service unavailable"),
      "HUB_REQUEST_FAILED",
      /--delivery-key build-42/u,
    ],
    [
      { status: 200, body: { unexpected: true } },
      "HUB_INVALID_RESPONSE",
      /--delivery-key build-42/u,
    ],
  ])("says what to do after Hub answers %#", async (response, code, details) => {
    const hub = await startHub({ run: response });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await assert.rejects(cli.run("deploy", undefined, { deliveryKey: "build-42" }), (error) => {
      assert.ok(error instanceof HubCommandError);
      assert.equal(error.code, code);
      assert.match(error.details ?? "", details);
      assert.equal(`${error.message}${error.details ?? ""}`.includes("stored-secret"), false);
      return true;
    });
  });

  it("offers a safe retry when Hub cannot be reached", async () => {
    const cli = harness({
      env: { PASEO_HUB_URL: "http://127.0.0.1:1", PASEO_HUB_API_KEY: "secret" },
    });

    const error = await rejectsWith(
      cli.run("deploy", undefined, { deliveryKey: "build-42" }),
      "HUB_NETWORK_ERROR",
      /Could not reach Paseo Hub at http:\/\/127\.0\.0\.1:1/u,
    );

    assert.match(error.details ?? "", /--delivery-key build-42/u);
  });

  it("accepts a response with fields this CLI does not know yet", async () => {
    const hub = await startHub({
      run: { status: 200, body: { ...dispatched("build-42"), activityUrl: "https://hub.test/a" } },
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const result = await cli.run("deploy", undefined, { deliveryKey: "build-42" });

    assert.equal(result.data.triggerRunId, runId);
  });

  it("points at hub login when there is no credential", async () => {
    const cli = harness({ env: { PASEO_HUB_URL: "https://hub.test" } });

    await rejectsWith(
      cli.run("deploy", undefined),
      "HUB_API_KEY_REQUIRED",
      /paseo hub login https:\/\/hub\.test/u,
    );
  });

  it("fails immediately without a trigger name when it cannot ask", async () => {
    const hub = await startHub({ triggers: [deployTrigger] });
    const login = { origin: hub.origin, credential: "stored-secret" };

    for (const cli of [
      harness({ login }),
      harness({ login, interactive: true, options: { json: true } }),
      harness({ login, interactive: true, options: { quiet: true } }),
      harness({ login, interactive: true, options: { format: "yaml" } }),
    ]) {
      await rejectsWith(
        cli.run(undefined, undefined),
        "HUB_TRIGGER_REQUIRED",
        /paseo hub run <trigger>/u,
      );
    }
    assert.deepEqual(hub.requests, []);
  });

  it("in a terminal, offers the manual triggers and asks for missing required inputs", async () => {
    const hub = await startHub({
      triggers: [
        deployTrigger,
        trigger(
          "audit",
          "name: audit\non:\n  manual.run: {}\ninputs:\n  repo: {type: string, required: true}\n",
        ),
        trigger("on-push", "name: on-push\non:\n  github.push: {}\n"),
        { ...trigger("paused", "name: paused\non:\n  manual.run: {}\n"), enabled: false },
      ],
    });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
      answers: ["deploy", "production"],
    });

    await cli.run(undefined, undefined);

    assert.deepEqual(cli.asked, [
      { message: "Which trigger?", options: ["audit", "deploy"] },
      { message: "environment", options: ["staging", "production"] },
    ]);
    assert.deepEqual(
      hub.dispatches().map(({ trigger: name, input }) => ({ name, input })),
      [{ name: "deploy", input: "environment=production" }],
    );
  });

  it("asks for typed free text and rejects values Hub could not read", async () => {
    const hub = await startHub({
      triggers: [
        trigger(
          "scale",
          "name: scale\non:\n  manual.run: {}\ninputs:\n  count: {type: number, required: true}\n",
        ),
      ],
    });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
      answers: ["4"],
    });

    await cli.run("scale", undefined);

    assert.equal(cli.validators[0]?.("four"), "Enter a number");
    assert.equal(cli.validators[0]?.(""), "Required");
    assert.equal(cli.validators[0]?.("4 5"), "No spaces");
    assert.equal(cli.validators[0]?.("4"), undefined);
    assert.deepEqual(
      hub.dispatches().map(({ input }) => input),
      ["count=4"],
    );
  });

  it("does not ask again for an input already typed at the start of the prompt", async () => {
    const hub = await startHub({ triggers: [deployTrigger] });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
    });

    await cli.run("deploy", "environment=staging ship it");

    assert.deepEqual(cli.asked, []);
    assert.deepEqual(
      hub.dispatches().map(({ input }) => input),
      ["environment=staging ship it"],
    );
  });

  it.each([
    ["a legacy project trigger", "legacy-deploy", [deployTrigger]],
    [
      "a trigger document it cannot read",
      "odd",
      [deployTrigger, trigger("odd", "name: odd\non: nonsense\n")],
    ],
  ])("says the input names were not checked for %s", async (_case, name, triggers) => {
    const hub = await startHub({ triggers });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await cli.run(name, undefined, { input: ["environment=staging"] });

    assert.equal(
      cli.progress.at(-1),
      `Input names were not checked: no readable organization trigger "${name}".`,
    );
  });

  it("is not blocked by another trigger's unreadable document, and reads YAML merge keys", async () => {
    const hub = await startHub({
      triggers: [
        trigger("odd", "name: odd\non: nonsense\n"),
        trigger(
          "merged",
          "name: merged\non:\n  manual.run: {}\ninputs:\n  a: &text {type: string}\n  b: {<<: *text}\n",
        ),
      ],
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await cli.run("merged", undefined, { input: ["b=two"] });

    assert.deepEqual(
      hub.dispatches().map(({ input }) => input),
      ["b=two"],
    );
    assert.deepEqual(cli.progress, [`Running merged on ${hub.origin}`]);
  });

  it("adds nothing to the error output when an unchecked run fails", async () => {
    const hub = await startHub({
      list: problem(403, "insufficient_scope", "Insufficient scope"),
      run: problem(503, "infrastructure_unavailable", "Service unavailable"),
    });
    const cli = harness({ env: { PASEO_HUB_URL: hub.origin, PASEO_HUB_API_KEY: "ci-secret" } });

    await assert.rejects(cli.run("deploy", undefined, { input: ["a=b"], json: true }));

    assert.deepEqual(cli.progress, []);
  });

  it("points at hub login when the credential expired before the triggers were listed", async () => {
    const hub = await startHub({ list: problem(401, "unauthorized", "Authentication required") });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    await assert.rejects(cli.run("deploy", undefined, { input: ["a=b"] }), (error) => {
      assert.ok(error instanceof HubCommandError);
      assert.match(error.details ?? "", /paseo hub login http/u);
      return true;
    });
    assert.deepEqual(hub.dispatches(), []);
  });

  it.each([
    problem(403, "actor_forbidden", "Actor forbidden"),
    problem(400, "invalid_input", "Invalid trigger input"),
  ])("asks for a new delivery key to correct a rejected request: %#", async (response) => {
    const hub = await startHub({ run: response });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });
    const details = async (options: HubRunOptions) => {
      let caught: unknown;
      await cli.run("deploy", undefined, options).catch((error: unknown) => {
        caught = error;
      });
      assert.ok(caught instanceof HubCommandError);
      return caught.details ?? "";
    };

    assert.match(await details({ deliveryKey: "build-42" }), /new --delivery-key/u);
    assert.doesNotMatch(await details({}), /--delivery-key/u);
  });

  it("does not send a picked choice that Hub would cut at the space", async () => {
    const hub = await startHub({
      triggers: [
        trigger(
          "region",
          "name: region\non:\n  manual.run: {}\ninputs:\n  region: {type: string, required: true, choices: [us east]}\n",
        ),
      ],
    });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
      answers: ["us east"],
    });

    await rejectsWith(cli.run("region", undefined), "HUB_RUN_INPUT", /cannot contain spaces/u);

    assert.deepEqual(hub.dispatches(), []);
  });

  it("starts nothing when the question is cancelled", async () => {
    const hub = await startHub({ triggers: [deployTrigger] });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
      answers: [null],
    });

    await rejectsWith(cli.run("deploy", undefined), "HUB_RUN_CANCELLED", /Nothing was started/u);

    assert.deepEqual(hub.dispatches(), []);
  });

  it("lists, validates inputs for, and dispatches workflow_v2 triggers alongside v1 and unknown formats", async () => {
    const hub = await startHub({
      triggers: [
        deployTrigger,
        workflowV2Trigger,
        trigger(
          "gh-v2",
          "version: 2\nname: gh-v2\non:\n  github.issues.opened: {}\ninitial: s\nstates: {}\n",
          "workflow_v2",
        ),
        trigger("future-v3", "version: 3\nsteps: []\n", "workflow_v3"),
      ],
    });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
      answers: ["triage-v2", "high"],
    });

    await cli.run(undefined, undefined);

    assert.deepEqual(cli.asked, [
      { message: "Which trigger?", options: ["deploy", "triage-v2"] },
      { message: "severity", options: ["low", "high"] },
    ]);
    assert.deepEqual(
      hub.dispatches().map(({ trigger: name, input }) => ({ name, input })),
      [{ name: "triage-v2", input: "severity=high" }],
    );

    await rejectsWith(
      cli.run("triage-v2", undefined, { input: ["severty=high"] }),
      "HUB_RUN_INPUT",
      /Trigger "triage-v2" has no input "severty"/u,
    );

    await cli.run("future-v3", undefined, { input: ["mode=fast"] });
    assert.equal(
      cli.progress.at(-1),
      'Input names were not checked: no readable organization trigger "future-v3".',
    );
    assert.deepEqual(hub.dispatches().at(-1)?.trigger, "future-v3");
    assert.deepEqual(hub.dispatches().at(-1)?.input, "mode=fast");
  });

  it("explains when a workflow_v2 trigger has no manual.run event", async () => {
    const hub = await startHub({
      triggers: [
        trigger(
          "gh-v2",
          "version: 2\nname: gh-v2\non:\n  github.issues.opened: {}\ninitial: s\nstates: {}\n",
          "workflow_v2",
        ),
      ],
      run: problem(404, "trigger_not_found", "Trigger not found"),
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const error = await rejectsWith(
      cli.run("gh-v2", undefined),
      "HUB_TRIGGER_NOT_FOUND",
      /Trigger "gh-v2" has no manual\.run event/u,
    );

    assert.equal(error.details, "Add `manual.run: {}` under `on` and deploy it.");
  });

  it.each([
    "queued",
    "running",
    "waiting",
    "paused",
    "succeeded",
    "failed",
    "timed_out",
    "cancelled",
    "future_status",
  ])("parses manual run workflowStatus %s", async (workflowStatus) => {
    const hub = await startHub({
      triggers: [workflowV2Trigger],
      run: {
        status: 200,
        body: {
          ...dispatched("build-42"),
          configuredTriggerName: "triage-v2",
          workflowStatus,
        },
      },
    });
    const cli = harness({ login: { origin: hub.origin, credential: "stored-secret" } });

    const result = await cli.run("triage-v2", undefined, {
      input: ["severity=low"],
      deliveryKey: "build-42",
    });

    assert.equal(result.data.workflowStatus, workflowStatus);
  });

  it("reads workflow_v2 inputs that use null defaults or null choices", async () => {
    const hub = await startHub({
      triggers: [
        trigger(
          "nullable-v2",
          `version: 2
name: nullable-v2
on:
  manual.run: {}
inputs:
  notes:
    type: string
    required: true
    default: null
  env:
    type: string
    required: true
    choices: [staging, null]
initial: run
states:
  run:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Run"
`,
          "workflow_v2",
        ),
        trigger(
          "null-only-choice-v2",
          `version: 2
name: null-only-choice-v2
on:
  manual.run: {}
inputs:
  only_null:
    type: string
    required: true
    choices: [null]
initial: run
states:
  run:
    kind: agent
    target:
      daemon: devbox
      cwd: /workspace/app
    agent:
      provider: codex
    prompt: "Run"
`,
          "workflow_v2",
        ),
      ],
    });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
      answers: ["nullable-v2", "staging"],
    });

    await cli.run(undefined, undefined);

    assert.deepEqual(cli.asked, [
      { message: "Which trigger?", options: ["null-only-choice-v2", "nullable-v2"] },
      { message: "env", options: ["staging"] },
    ]);
    assert.deepEqual(
      hub.dispatches().map(({ trigger: name, input }) => ({ name, input })),
      [{ name: "nullable-v2", input: "env=staging" }],
    );

    const error = await rejectsWith(
      cli.run("nullable-v2", undefined, { input: ["unknown=x"] }),
      "HUB_RUN_INPUT",
      /Trigger "nullable-v2" has no input "unknown"/u,
    );
    assert.equal(
      error.details,
      [
        'Inputs of "nullable-v2":',
        "  -i notes=<text>   default null",
        "  -i env=<staging>  required",
      ].join("\n"),
    );

    const nullOnlyError = await rejectsWith(
      cli.run("null-only-choice-v2", undefined, { input: ["unknown=x"] }),
      "HUB_RUN_INPUT",
      /Trigger "null-only-choice-v2" has no input "unknown"/u,
    );
    assert.equal(
      nullOnlyError.details,
      [
        'Inputs of "null-only-choice-v2":',
        "  only_null  only allows null (cannot be passed with --input)",
      ].join("\n"),
    );

    await rejectsWith(
      cli.run("null-only-choice-v2", undefined),
      "HUB_RUN_INPUT",
      /only allows null/u,
    );
  });

  it("reads version 2 list-shaped triggers alongside version 1 map-shaped triggers", async () => {
    const listManual = trigger(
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
  severity:
    type: string
    choices: [low, high]
states:
  triage:
    kind: agent
    prompt: Triage
  diagnose:
    kind: agent
    prompt: Diagnose
`,
      "workflow_v2",
    );
    const listNoManual = trigger(
      "events-only-v2",
      `version: 2
name: events-only-v2
on:
  - event: github.issue_created
    next: triage
states:
  triage:
    kind: agent
    prompt: Triage
`,
      "workflow_v2",
    );

    const hub = await startHub({
      triggers: [deployTrigger, listManual, listNoManual],
      run: problem(404, "trigger_not_found", "Trigger not found"),
    });
    const cli = harness({
      login: { origin: hub.origin, credential: "stored-secret" },
      interactive: true,
      answers: ["issue-v2", "42", "high"],
    });

    await rejectsWith(
      cli.run("events-only-v2", undefined),
      "HUB_TRIGGER_NOT_FOUND",
      /Trigger "events-only-v2" has no manual\.run event/u,
    );

    await rejectsWith(
      cli.run("issue-v2", undefined, { input: ["isue=42"] }),
      "HUB_RUN_INPUT",
      /Trigger "issue-v2" has no input "isue"/u,
    );

    const okHub = await startHub({
      triggers: [deployTrigger, listManual, listNoManual],
    });
    const okCli = harness({
      login: { origin: okHub.origin, credential: "stored-secret" },
      interactive: true,
      answers: ["issue-v2", "42", "high"],
    });

    await okCli.run(undefined, undefined);

    assert.deepEqual(okCli.asked, [
      { message: "Which trigger?", options: ["deploy", "issue-v2"] },
      { message: "issue" },
    ]);
    assert.deepEqual(
      okHub.dispatches().map(({ trigger: name, input }) => ({ name, input })),
      [{ name: "issue-v2", input: "issue=42" }],
    );
  });
});

const runId = "f83dc934-02a0-4849-8de7-699110be24ed";

function dispatched(deliveryKey: string) {
  return {
    deliveryKey,
    providerEventReceiptId: "845e9d26-7977-45e1-bc69-d80a7b55a9cc",
    triggerRunId: runId,
    configuredTriggerName: "deploy",
    workflowStatus: "running",
  };
}

function trigger(name: string, yaml: string, format = "single_run") {
  return {
    id: "a50e05af-4f20-4c8f-8dcc-58e5ea360663",
    name,
    enabled: true,
    format,
    yaml,
  };
}

interface FakeResponse {
  status: number;
  body: unknown;
}

function problem(
  status: number,
  code: string,
  title: string,
  issues?: Array<{ path: string[]; message: string }>,
): FakeResponse {
  return {
    status,
    body: { title, status, code, detail: `${title}.`, ...(issues ? { issues } : {}) },
  };
}

async function startHub(
  input: {
    triggers?: ReturnType<typeof trigger>[];
    list?: FakeResponse;
    run?: FakeResponse;
  } = {},
) {
  const requests: Array<{ route: string; authorization: string | undefined; body: unknown }> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const route = `${request.method} ${request.url}`;
      const parsed: unknown = body === "" ? undefined : JSON.parse(body);
      requests.push({ route, authorization: request.headers.authorization, body: parsed });
      const reply =
        route === "GET /api/v1/triggers"
          ? (input.list ?? { status: 200, body: { triggers: input.triggers ?? [] } })
          : (input.run ?? {
              status: 200,
              body: dispatched((parsed as { deliveryKey: string }).deliveryKey),
            });
      response.writeHead(reply.status, {
        "content-type": reply.status >= 400 ? "application/problem+json" : "application/json",
      });
      response.end(JSON.stringify(reply.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    dispatches: () =>
      requests
        .filter(({ route }) => route === "POST /api/v1/manual-runs")
        .map(({ body }) => body as Record<string, string>),
  };
}

function harness(
  input: {
    env?: Record<string, string>;
    login?: StoredHubCredential;
    interactive?: boolean;
    answers?: Array<string | null>;
    options?: HubRunOptions;
  } = {},
) {
  const progress: string[] = [];
  const asked: Array<{ message: string; options?: string[] }> = [];
  const validators: Array<(value: string) => string | undefined> = [];
  const answers = [...(input.answers ?? [])];
  const prompts: HubRunPrompts = {
    async select(question) {
      asked.push({ message: question.message, options: question.options });
      return answers.shift() ?? null;
    },
    async text(question) {
      asked.push({ message: question.message });
      validators.push(question.validate);
      return answers.shift() ?? null;
    },
  };
  const state = {
    progress,
    asked,
    validators,
    cwd: process.cwd(),
    run(name: string | undefined, prompt: string | undefined, options: HubRunOptions = {}) {
      return runHubRun(
        name,
        prompt,
        { ...input.options, ...options },
        {
          env: input.env ?? {},
          credentials: memoryCredentials(input.login),
          hub: new HubHttpClient(),
          reporter: { progress: (message) => progress.push(message) },
          cwd: () => state.cwd,
          isInteractive: () => input.interactive ?? false,
          prompts,
        },
      );
    },
  };
  return state;
}

function memoryCredentials(login: StoredHubCredential | undefined): HubCredentialStore {
  return {
    active: () => login ?? null,
    get: (origin) => (login?.origin === origin ? login : null),
    save: () => assert.fail("a run never writes credentials"),
    logoutActive: () => assert.fail("a run never writes credentials"),
  };
}

async function rejectsWith(
  operation: Promise<unknown>,
  code: string,
  message: RegExp,
): Promise<HubCommandError> {
  let caught: unknown;
  await operation.catch((error: unknown) => {
    caught = error;
  });
  assert.ok(caught instanceof HubCommandError, `expected ${code}, got ${String(caught)}`);
  assert.equal(caught.code, code);
  assert.match(caught.message, message);
  return caught;
}
