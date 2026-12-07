#!/usr/bin/env npx tsx

/**
 * Follow commands stop when nobody reads their output
 *
 * `paseo agent logs --follow` and `paseo agent attach` stream until they are
 * stopped. A program that closes its end of their stdout, as `| head` or a
 * launcher that discards output does, stops them the same way Ctrl+C does.
 */

import assert from "node:assert";
import { connectToDaemon } from "../src/utils/client.ts";
import { runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";

console.log("=== Follow Commands With Closed Stdout Tests ===\n");

const daemon = await startTestDaemon();
const host = `127.0.0.1:${daemon.port}`;
let daemonStopped = false;

try {
  // An agent created without a prompt stays idle, so no provider is called.
  const client = await connectToDaemon({ target: { kind: "endpoint", host } });
  const agent = await client.createAgent({
    provider: "claude",
    cwd: daemon.workDir,
    title: "closed stdout",
  });
  await client.close();

  for (const args of [
    ["agent", "logs", agent.id, "--follow"],
    ["agent", "attach", agent.id],
  ]) {
    const label = `paseo ${args.slice(0, 2).join(" ")}`;
    console.log(`Test: ${label} exits when its stdout reader is gone`);
    const result = await runPaseoCli(daemon, [...args, "--host", host], {
      closedStdout: true,
      timeout: 20_000,
    });

    assert.strictEqual(result.stderr, "", `${label} should exit quietly`);
    assert.strictEqual(result.exitCode, 0, `${label} should exit with code 0`);
    console.log(`✓ ${label} exits when its stdout reader is gone\n`);
  }

  function startFollowerAndWaitForReady(
    args: string[],
    stream: "stdout" | "stderr",
    marker: string,
  ) {
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    const result = runPaseoCli(daemon, [...args, "--host", host], {
      timeout: 30_000,
      ...(stream === "stdout"
        ? {
            onStdout(output) {
              if (output.includes(marker)) markReady();
            },
          }
        : {
            onStderr(output) {
              if (output.includes(marker)) markReady();
            },
          }),
    });
    const waitForReady = Promise.race([
      ready,
      result.then(({ stdout, stderr }) => {
        throw new Error(
          `Command (${args.join(" ")}) exited before readiness (${marker}): stdout=${stdout} stderr=${stderr}`,
        );
      }),
    ]);
    return { waitForReady, result };
  }

  const jsonFollow = startFollowerAndWaitForReady(
    ["logs", agent.id, "--follow", "--json", "--tail", "0"],
    "stderr",
    "Following logs",
  );
  const textFollow = startFollowerAndWaitForReady(
    ["logs", agent.id, "--follow", "--tail", "0"],
    "stdout",
    "Following logs",
  );
  const attachFollow = startFollowerAndWaitForReady(
    ["attach", agent.id],
    "stdout",
    "Attached to agent",
  );

  await Promise.all([jsonFollow.waitForReady, textFollow.waitForReady, attachFollow.waitForReady]);
  await daemon.stop();
  daemonStopped = true;

  const [jsonResult, textResult, attachResult] = await Promise.all([
    jsonFollow.result,
    textFollow.result,
    attachFollow.result,
  ]);

  assert.strictEqual(jsonResult.exitCode, 1);
  assert.strictEqual(jsonResult.stdout, "", "no diagnostic should enter the NDJSON stream");
  assert.ok(!jsonResult.stderr.includes("Warning:"), "JSON stderr should not contain warnings");
  const jsonStart = jsonResult.stderr.indexOf("{");
  assert.notStrictEqual(jsonStart, -1, `Expected JSON error in stderr: ${jsonResult.stderr}`);
  const parsedJsonError = JSON.parse(jsonResult.stderr.slice(jsonStart)) as {
    error: Record<string, unknown>;
  };
  assert.strictEqual(parsedJsonError.error.code, "DAEMON_CONNECTION_LOST");
  assert.strictEqual(typeof parsedJsonError.error.message, "string");
  assert.strictEqual(typeof parsedJsonError.error.details, "string");
  assert.ok(
    !("name" in parsedJsonError.error),
    "DaemonConnectionError.name must not leak into JSON stderr",
  );
  console.log("✓ JSON logs --follow reports clean DAEMON_CONNECTION_LOST and exits 1");

  assert.strictEqual(textResult.exitCode, 1);
  assert.match(textResult.stderr, /Lost connection to the daemon/);
  assert.ok(
    !textResult.stderr.includes("Warning:"),
    "text logs stderr should not contain warnings",
  );
  assert.ok(
    !textResult.stderr.includes("DaemonConnectionError"),
    "text logs stderr should not leak DaemonConnectionError",
  );
  assert.doesNotMatch(
    textResult.stderr,
    /^\s+at\s+/m,
    "text logs stderr should not leak stack traces",
  );
  console.log("✓ text logs --follow reports clean disconnect message and exits 1");

  assert.strictEqual(attachResult.exitCode, 1);
  assert.match(attachResult.stderr, /Lost connection to the daemon/);
  assert.ok(!attachResult.stderr.includes("Warning:"), "attach stderr should not contain warnings");
  assert.ok(
    !attachResult.stderr.includes("DaemonConnectionError"),
    "attach stderr should not leak DaemonConnectionError",
  );
  assert.doesNotMatch(
    attachResult.stderr,
    /^\s+at\s+/m,
    "attach stderr should not leak stack traces",
  );
  assert.ok(
    !attachResult.stdout.includes("Detaching from agent"),
    "attach should not print Detaching from agent on disconnect",
  );
  console.log("✓ attach reports clean disconnect message and exits 1");
} finally {
  if (!daemonStopped) await daemon.stop();
}

console.log("=== All follow commands with closed stdout tests passed ===");
