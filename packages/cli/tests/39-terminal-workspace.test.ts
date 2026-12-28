import assert from "node:assert/strict";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createPaseoClient } from "@getpaseo/client";
import { createE2ETestContext } from "./helpers/test-daemon.ts";
import { waitForTerminalOutput } from "./helpers/terminal.ts";

const ctx = await createE2ETestContext({ timeout: 30_000 });
const sdk = createPaseoClient({ url: `${ctx.wsUrl}/ws`, reconnect: { enabled: false } });

async function cli(args: string[]) {
  const result = await ctx.paseo([...args, "--json"]);
  assert.equal(result.exitCode, 0, result.stderr);
  return JSON.parse(result.stdout);
}

try {
  await sdk.connect();
  const first = await sdk.workspaces.create({
    source: { kind: "directory", path: ctx.workDir },
    title: "main",
  });
  const second = await sdk.workspaces.create({
    source: { kind: "directory", path: ctx.workDir },
    title: "feature-work",
  });
  const main = await cli(["terminal", "create", "--cwd", ctx.workDir, "--name", "Main"]);
  assert.equal(main.workspaceId, first.id);
  const feature = await cli(["terminal", "create", "--workspace", second.id, "--name", "Feature"]);
  assert.deepEqual(feature, {
    id: feature.id,
    name: "Feature",
    cwd: ctx.workDir,
    workspaceId: second.id,
  });
  assert.deepEqual(await cli(["terminal", "ls", "--workspace", second.id]), [feature]);
  assert.deepEqual(await cli(["terminal", "ls", "--cwd", ctx.workDir]), [main, feature]);
  assert.deepEqual(await cli(["terminal", "ls", "--all"]), [main, feature]);
  const invalid = await ctx.paseo([
    "terminal",
    "create",
    "--workspace",
    "wks_missing",
    "--cwd",
    ctx.workDir,
    "--json",
  ]);
  assert.notEqual(invalid.exitCode, 0);
  assert.match(invalid.stderr, /not active or does not exist/);
  const conflict = await ctx.paseo(["terminal", "ls", "--all", "--workspace", second.id]);
  assert.notEqual(conflict.exitCode, 0);

  const terminal = await second.terminals.create({
    command: process.execPath,
    args: [
      "-e",
      "process.stdin.setRawMode(true); process.stdin.resume(); console.log('READY'); let hex = ''; process.stdin.on('data', data => { hex += data.toString('hex'); console.log('HEX:' + hex); });",
    ],
  });
  await waitForTerminalOutput(ctx.paseo, terminal.id, "READY");
  const captureArgs = ["terminal", "capture", terminal.id];
  const capture = await cli(captureArgs);
  const quietCapture = await ctx.paseo(["-q", ...captureArgs]);
  assert.equal(quietCapture.exitCode, 0, quietCapture.stderr);
  assert.equal(quietCapture.stdout, capture.lines.join("\n") + "\n");
  assert.deepEqual(await cli(["-q", ...captureArgs]), capture);
  const formatted = await ctx.paseo(["--format", "json", ...captureArgs]);
  assert.equal(formatted.exitCode, 0, formatted.stderr);
  assert.deepEqual(JSON.parse(formatted.stdout), capture);
  const blank = await ctx.paseo([...captureArgs, "--start", "-1", "--end", "-1"]);
  assert.equal(blank.exitCode, 0, blank.stderr);
  assert.equal(blank.stdout, "\n");
  assert.deepEqual(await cli(["-q", "terminal", "send-keys", terminal.id, "-l", "Enter"]), {
    terminalId: terminal.id,
    keysSent: 5,
  });
  await waitForTerminalOutput(ctx.paseo, terminal.id, "HEX:456e746572");
  const sent = await ctx.paseo(["terminal", "send-keys", terminal.id, "Enter", "-o", "json"]);
  assert.equal(sent.exitCode, 0, sent.stderr);
  assert.deepEqual(JSON.parse(sent.stdout), {
    terminalId: terminal.id,
    keysSent: 1,
  });
  await waitForTerminalOutput(ctx.paseo, terminal.id, "HEX:456e7465720d");
  const quietSend = await ctx.paseo(["-q", "terminal", "send-keys", terminal.id, "-l", "A"]);
  assert.equal(quietSend.exitCode, 0, quietSend.stderr);
  assert.equal(quietSend.stdout, "");
  await waitForTerminalOutput(ctx.paseo, terminal.id, "HEX:456e7465720d41");
  assert.deepEqual(await cli(["terminal", "kill", terminal.id]), {
    terminalId: terminal.id,
    success: true,
  });
  await cli(["terminal", "kill", feature.id]);
  const missing = await ctx.paseo(["terminal", "capture", feature.id, "-o", "json"]);
  assert.equal(missing.exitCode, 1);
  assert.equal(JSON.parse(missing.stderr).error.code, "TERMINAL_NOT_FOUND");
  assert.deepEqual(await cli(["terminal", "ls", "--workspace", second.id]), []);
  assert.deepEqual(await cli(["terminal", "ls", "--workspace", first.id]), [main]);
  for (let i = 0; i < 9; i++) {
    await sdk.workspaces.create({
      source: { kind: "directory", path: ctx.workDir },
      title: `extra-${i}`,
    });
  }
  const workspaces = await cli(["workspace", "ls"]);
  assert.equal(workspaces.length, 11);
  const { workspaceId, cwd } = workspaces[10];
  const created = await cli(["terminal", "create", "--workspace", workspaceId, "--name", "Older"]);
  assert.deepEqual(created, { id: created.id, name: "Older", workspaceId, cwd });
  await cli(["terminal", "kill", created.id]);

  const nested = join(ctx.workDir, "nested");
  await mkdir(nested);
  const relative = await cli(["terminal", "create", "--cwd", "./nested"]);
  assert.equal(relative.cwd, await realpath(nested));
  assert.deepEqual(await cli(["terminal", "ls", "--cwd", "./nested"]), [relative]);
  await cli(["terminal", "kill", relative.id]);
  console.log("Terminal workspace CLI: ownership, lists, input, capture, kill, and errors passed");
} finally {
  await sdk.close();
  await ctx.stop();
}
