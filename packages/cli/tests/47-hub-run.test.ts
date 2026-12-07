#!/usr/bin/env npx tsx

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { runLocalPaseo } from "./helpers/local-cli.js";

const RUN_ID = "7f1c2a64-0b1e-4b55-9c52-6f0b7a1d2e90";
const dispatched: Record<string, unknown>[] = [];

const server = createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    body += chunk;
  });
  request.on("end", () => {
    const reply = (status: number, value: unknown) => {
      response.writeHead(status, {
        "content-type": status < 400 ? "application/json" : "application/problem+json",
      });
      response.end(JSON.stringify(value));
    };
    if (request.url === "/api/v1/triggers") {
      reply(200, {
        triggers: [
          {
            id: "0b0f4d3e-6a53-4a4b-8f0e-2f3c6a1b9d11",
            name: "deploy",
            enabled: true,
            format: "single_run",
            yaml: "name: deploy\non:\n  manual.run: {}\ninputs:\n  environment:\n    type: string\n  dry_run:\n    type: boolean\nrun: {}\n",
          },
        ],
      });
      return;
    }
    const dispatch = JSON.parse(body) as Record<string, unknown>;
    dispatched.push(dispatch);
    if (dispatch.trigger !== "deploy") {
      reply(404, {
        type: "about:blank",
        title: "Trigger not found",
        status: 404,
        code: "trigger_not_found",
      });
      return;
    }
    reply(200, {
      deliveryKey: dispatch.deliveryKey,
      providerEventReceiptId: "receipt-1",
      triggerRunId: RUN_ID,
      configuredTriggerName: "deploy",
      workflowStatus: "running",
    });
  });
});

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const connection = ["--hub", origin, "--api-key", "test-secret"];
  const hubRun = (...args: string[]) => runLocalPaseo(["hub", "run", ...args, ...connection]);

  const quiet = await hubRun(
    "deploy",
    "-i",
    "environment=staging",
    "--input",
    "dry_run=false",
    "ship the hotfix",
    "--quiet",
  );
  assert.equal(quiet.exitCode, 0, quiet.stderr);
  assert.equal(quiet.stdout, `${RUN_ID}\n`);
  assert.equal(dispatched[0]?.input, "environment=staging dry_run=false ship the hotfix");

  const yaml = await hubRun("deploy", "-o", "yaml");
  assert.equal(yaml.exitCode, 0, yaml.stderr);
  assert.match(yaml.stdout, new RegExp(`triggerRunId: ${RUN_ID}`, "u"));

  const table = await hubRun("deploy", "--no-color");
  assert.equal(table.exitCode, 0, table.stderr);
  assert.match(table.stdout, /^TRIGGER\s+RUN ID\s+STATUS\s+HUB/u);
  assert.equal(table.stderr, `Running deploy on ${origin}\n`);

  const unknown = await hubRun("nope", "--json");
  assert.equal(unknown.exitCode, 1);
  assert.equal(unknown.stdout, "");
  const { error } = JSON.parse(unknown.stderr) as { error: Record<string, unknown> };
  assert.equal(error.code, "HUB_TRIGGER_NOT_FOUND");
  assert.deepEqual(Object.keys(error).toSorted(), ["code", "details", "message", "name"]);
  assert.doesNotMatch(unknown.stderr, /test-secret/u);

  const before = dispatched.length;
  // An unquoted prompt must not start a run with only its first word.
  const unquoted = await hubRun("deploy", "ship", "the", "hotfix");
  assert.equal(unquoted.exitCode, 1);
  assert.match(unquoted.stderr, /too many arguments/u);
  const unnamed = await hubRun();
  assert.equal(unnamed.exitCode, 1);
  assert.match(unnamed.stderr, /paseo hub run <trigger>/u);
  assert.equal(dispatched.length, before);

  console.log("✅ installed Paseo CLI runs Hub manual triggers");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
