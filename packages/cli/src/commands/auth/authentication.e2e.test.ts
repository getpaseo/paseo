import { expect, test, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as pty from "node-pty";
import pino from "pino";
import { DaemonClient, type WebSocketLike } from "@getpaseo/client/internal/daemon-client";
import type { AuthAttempt } from "@getpaseo/protocol/messages";
import { createPaseoDaemon } from "@getpaseo/server";

const cli = fileURLToPath(new URL("../../../dist/index.js", import.meta.url));
const fixture = fileURLToPath(
  new URL(
    "../../../../server/src/server/plugins/test-fixtures/authentication-source",
    import.meta.url,
  ),
);
const example = fileURLToPath(
  new URL("../../../../../plugin-examples/authentication-source", import.meta.url),
);
const logPath = join(tmpdir(), "plugin-auth-cli-daemon.log");

// The polls here wait on CLI processes that must boot Node and connect before they print
// anything. On a loaded CI runner that alone outlasts expect.poll's 1s default.
vi.setConfig({ expect: { poll: { timeout: 10_000 } } });

async function startAuthTestDaemon(finalizationMs: number, logger: pino.Logger) {
  const paseoHome = await mkdtemp(join(tmpdir(), "paseo-auth-cli-daemon-"));
  const fake = fileURLToPath(
    new URL("../../../../server/src/test-utils/fake-provider-login.cjs", import.meta.url),
  );
  const instance = await createPaseoDaemon(
    {
      listen: "127.0.0.1:0",
      paseoHome,
      corsAllowedOrigins: [],
      mcpEnabled: false,
      mcpDebug: false,
      agentClients: {},
      providerOverrides: {
        claude: { enabled: false },
        codex: { enabled: false },
        "test-profile": {
          extends: "claude",
          label: "Test profile",
          command: [process.execPath, fake],
          env: { CLAUDE_CONFIG_DIR: paseoHome, LOGIN_TEST_DIR: paseoHome },
        },
      },
      agentStoragePath: join(paseoHome, "agents"),
      relayEnabled: false,
      pluginsEnabled: true,
    },
    logger,
    {
      authenticationOptions: { finalizationMs },
      builtinPlugins: {
        ids: new Set<string>(),
        load: async () => undefined,
      } as unknown as NonNullable<Parameters<typeof createPaseoDaemon>[2]>["builtinPlugins"],
      lazyTerminalWorker: true,
    },
  );
  try {
    await instance.start();
    const listenTarget = instance.getListenTarget();
    if (!listenTarget || listenTarget.type !== "tcp") {
      throw new Error("Test daemon did not expose a bound TCP listen target");
    }
    return {
      port: listenTarget.port,
      ownerEndpoint: instance.getOwnerEndpoint(),
      paseoHome,
      close: async () => {
        await instance.stop().catch(() => undefined);
        await instance.agentManager.flush().catch(() => undefined);
        await rm(paseoHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      },
    };
  } catch (error) {
    await instance.stop().catch(() => undefined);
    await rm(paseoHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    throw error;
  }
}

async function context(finalizationMs = 30000) {
  const destination = pino.destination({ dest: logPath, sync: true, append: true });
  const daemon = await startAuthTestDaemon(finalizationMs, pino({ level: "trace" }, destination));
  const home = await mkdtemp(join(tmpdir(), "paseo-auth-cli-"));
  const env = { ...process.env, PASEO_HOME: home, TERM: "xterm-256color" };
  delete env.PASEO_HOST;
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    clientId: "test-controller",
    webSocketFactory: (url, options) =>
      new WebSocket(url, options?.protocols, {
        headers: options?.headers,
      }) as unknown as WebSocketLike,
  });
  await client.connect();
  const host = `127.0.0.1:${daemon.port}`;
  const args = (values: string[], target = host) => [
    cli,
    ...(target ? ["--host", target] : []),
    ...values,
  ];
  const processes = new Set<ReturnType<typeof spawn>>();
  const run = (values: string[], stdinValue = "", target = host, clientHome = home) =>
    new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
      const child = spawn(process.execPath, args(values, target), {
        env: { ...env, PASEO_HOME: clientHome },
        stdio: "pipe",
      });
      processes.add(child);
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        processes.delete(child);
        resolve({ stdout, stderr, code });
      });
      child.stdin.end(stdinValue);
    });
  async function observe(id: string): Promise<AuthAttempt> {
    const result = await run(["auth", "observe", id, "--json"]);
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout).attempt;
  }
  async function start(method: string) {
    const result = await run(["auth", "start", "synthetic-auth", "--method", method, "--json"]);
    expect(result.stderr).toBe("");
    const attempt = JSON.parse(result.stdout).attempt as AuthAttempt;
    expect(result.code).toBe(["failed", "expired", "cancelled"].includes(attempt.state) ? 1 : 0);
    return attempt;
  }
  async function prompt(id: string, label: string) {
    let result: AuthAttempt;
    await expect
      .poll(async () => {
        result = await observe(id);
        return result.prompt?.label;
      })
      .toBe(label);
    return result!.prompt!.id;
  }
  async function input(id: string, label: string, value: string) {
    const promptId = await prompt(id, label);
    const result = await run(
      ["auth", "input", id, "--prompt", promptId, "--stdin", "--json"],
      value + "\n",
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(value);
    return promptId;
  }
  return {
    daemon,
    home,
    env,
    client,
    host,
    args,
    run,
    observe,
    start,
    prompt,
    input,
    close: async () => {
      for (const child of processes) child.kill("SIGKILL");
      await client.close();
      await daemon.close();
      await rm(home, { recursive: true, force: true });
      destination.end();
    },
  };
}

test("auth login runs a derived provider's configured command and environment", async () => {
  const c = await context();
  try {
    const result = await c.run(["auth", "login", "provider:test-profile", "--no-open", "--json"]);
    expect(result.code, result.stderr).toBe(2);
    const attempt: AuthAttempt = JSON.parse(result.stdout).attempt;
    expect(attempt.step?.actions[0]).toMatchObject({
      type: "open_url",
      url: "https://example.com/login?private=1",
    });
    await c.input(attempt.id, "Authorization code", "example-code");
    expect((await c.run(["auth", "observe", attempt.id, "--wait", "--json"])).code).toBe(0);
    expect(await readFile(join(c.daemon.paseoHome, "signed-in"), "utf8")).toBe("yes");
  } finally {
    await c.close();
  }
}, 30000);

test("CLI starts, resumes and submits across invocations without exposing credentials", async () => {
  const c = await context();
  try {
    await c.client.installDirectoryPlugin(fixture);
    const sources = await c.run(["auth", "ls", "--json"]);
    expect(
      JSON.parse(sources.stdout).find((source: { id: string }) => source.id === "synthetic-auth"),
    ).toMatchObject({
      id: "synthetic-auth",
      supportsRevoke: true,
      status: { status: "sign_in_required" },
    });
    const methods = await c.run(["auth", "login", "synthetic-auth", "--json"]);
    expect(methods.code).toBe(1);
    expect(methods.stderr).toContain("AUTH_METHOD_REQUIRED");
    const started = await c.start("sequential");
    const first = await c.prompt(started.id, "Name");
    const headless = await c.run(["auth", "observe", started.id, "--wait", "--json"]);
    expect(headless.code).toBe(2);
    expect(headless.stderr).toBe("");
    expect(JSON.parse(headless.stdout)).toMatchObject({
      attempt: { id: started.id, prompt: { id: first } },
      next: { input: expect.stringContaining(first) },
    });
    const yaml = await c.run(["auth", "observe", started.id, "--wait", "--format", "yaml"]);
    expect(yaml.code).toBe(2);
    expect(yaml.stderr).toBe("");
    expect(yaml.stdout).toContain(`id: ${started.id}`);
    const quiet = await c.run(["auth", "observe", started.id, "--wait", "--quiet"]);
    expect(quiet.code).toBe(2);
    expect(quiet.stdout.trim()).toBe(started.id);
    expect(quiet.stderr).toBe("");
    const human = await c.run(["auth", "observe", started.id]);
    expect(human.stdout).toContain("https://example.com/SECRET_CHALLENGE");
    expect(human.stdout).toContain("Compare code: SECRET_CODE");
    expect(human.stdout).toContain("Attempt deadline:");
    await c.input(started.id, "Name", "Ada");
    const stale = await c.run(
      ["auth", "input", started.id, "--prompt", first, "--stdin", "--json"],
      "STALE_SECRET\n",
    );
    expect(stale.code).toBe(1);
    expect(stale.stderr).toContain("stale");
    expect(stale.stderr).not.toContain("STALE_SECRET");
    const keyPrompt = await c.prompt(started.id, "Key");
    const oversizedFile = join(c.home, "oversized-input");
    await writeFile(oversizedFile, "x".repeat(70_000), { mode: 0o600 });
    const oversized = await c.run([
      "auth",
      "input",
      started.id,
      "--prompt",
      keyPrompt,
      "--file",
      oversizedFile,
      "--json",
    ]);
    expect(oversized.code).toBe(1);
    expect(oversized.stderr).toContain("16384-character limit");
    const keyFile = join(c.home, "input");
    await writeFile(keyFile, "CLI_STORED_SECRET\n", { mode: 0o600 });
    const submitted = await c.run([
      "auth",
      "input",
      started.id,
      "--prompt",
      keyPrompt,
      "--file",
      keyFile,
      "--json",
    ]);
    expect(submitted.code).toBe(0);
    const complete = await c.run(["auth", "observe", started.id, "--wait", "--json"]);
    expect(complete.code).toBe(0);
    expect(JSON.parse(complete.stdout).attempt.state).toBe("succeeded");
    const status = await c.run(["auth", "ls", "--json"]);
    expect(
      JSON.parse(status.stdout).find((source: { id: string }) => source.id === "synthetic-auth")
        .status,
    ).toEqual({
      status: "connected",
      accountLabel: "Ada",
    });
    expect(status.stdout + submitted.stdout + complete.stdout).not.toContain("CLI_STORED_SECRET");
    // Separate endpoint invocations use the same persisted CLI identity.
    const identity = await readFile(join(c.home, "cli-client-id"), "utf8");
    expect(identity).toMatch(/^cid_/);
    await c.client.invokePluginRpc("authentication-fixture", "control", {
      operation: "revoke-fail",
    });
    const rejectedRevoke = await c.run(["auth", "revoke", "synthetic-auth", "--json"]);
    expect(rejectedRevoke.code).toBe(1);
    expect(rejectedRevoke.stderr).toContain("local login retained");
    expect(rejectedRevoke.stderr).not.toContain("SECRET_REVOKE_ERROR");
    expect(
      JSON.parse((await c.run(["auth", "ls", "--json"])).stdout).find(
        (source: { id: string }) => source.id === "synthetic-auth",
      ).status.status,
    ).toBe("connected");
    await c.client.invokePluginRpc("authentication-fixture", "control", { operation: "revoke-ok" });
    await c.client.invokePluginRpc("authentication-fixture", "control", { operation: "expire" });
    await expect
      .poll(
        async () =>
          JSON.parse((await c.run(["auth", "ls", "--json"])).stdout).find(
            (source: { id: string }) => source.id === "synthetic-auth",
          ).status,
      )
      .toEqual({ status: "sign_in_required", reason: "expired" });
    expect((await c.run(["auth", "revoke", "synthetic-auth", "--json"])).code).toBe(0);
    expect((await c.run(["auth", "disconnect", "synthetic-auth", "--quiet"])).stdout.trim()).toBe(
      "synthetic-auth",
    );
    const missing = await c.run(["auth", "start", "absent", "--json"]);
    expect(missing.stderr).toContain("AUTH_SOURCE_MISSING");
    const cancelled = await c.start("sequential");
    const cancellation = await c.run(["auth", "cancel", cancelled.id, "--json"]);
    expect(JSON.parse(cancellation.stdout).outcome).toBe("cancelled");
    const expired = await c.start("expired");
    expect((await c.run(["auth", "observe", expired.id, "--wait", "--json"])).code).toBe(1);
    for (const { method, message } of [
      { method: "safe-policy", message: "Team policy forbids API keys." },
      { method: "raw-error", message: "Authentication failed; check source status and retry" },
    ]) {
      const failed = await c.start(method);
      const failure = await c.run(["auth", "observe", failed.id, "--wait", "--json"]);
      expect(failure.code).toBe(1);
      expect(failure.stdout).not.toContain("SECRET_RAW_AUTHENTICATION_ERROR");
      expect(JSON.parse(failure.stdout).attempt.error).toBe(message);
    }
    const failedSave = await c.start("failed-save");
    await c.input(failedSave.id, "Name", "Save failure");
    await c.input(failedSave.id, "Key", "CLI_FAILED_SAVE_SECRET");
    const failure = await c.run(["auth", "observe", failedSave.id, "--wait", "--json"]);
    expect(failure.code).toBe(1);
    expect(failure.stdout).not.toContain("SECRET_SAVE_ERROR");
    const logs = await readFile(logPath, "utf8");
    for (const secret of [
      "CLI_STORED_SECRET",
      "STALE_SECRET",
      "CLI_FAILED_SAVE_SECRET",
      "SECRET_CHALLENGE",
      "SECRET_CODE",
    ])
      expect(logs).not.toContain(secret);
  } finally {
    await c.close();
  }
}, 60000);

test("CLI cancellation preserves too-late and unknown-save semantics", async () => {
  const c = await context(250);
  try {
    await c.client.installDirectoryPlugin(fixture);
    const attempt = await c.start("late");
    await c.input(attempt.id, "Name", "Late save");
    await c.input(attempt.id, "Key", "CLI_LATE_SECRET");
    await expect.poll(async () => (await c.observe(attempt.id)).state).toBe("failed");
    const cancelled = await c.run(["auth", "cancel", attempt.id, "--json"]);
    expect(cancelled.code).toBe(2);
    expect(JSON.parse(cancelled.stdout)).toMatchObject({
      outcome: "too_late",
      attempt: { state: "failed", error: expect.stringContaining("unknown") },
    });
    const blocked = await c.run(["auth", "disconnect", "synthetic-auth", "--json"]);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("Authentication is finishing");
    await c.client.invokePluginRpc("authentication-fixture", "control", { operation: "release" });
    await expect
      .poll(async () => (await c.run(["auth", "disconnect", "synthetic-auth", "--json"])).code)
      .toBe(0);
  } finally {
    await c.close();
  }
}, 30000);

test("Ctrl-C during admitted finalization reports too_late without claiming cancellation", async () => {
  const c = await context();
  let terminal: pty.IPty | undefined;
  try {
    await c.client.installDirectoryPlugin(fixture);
    const attempt = await c.start("late");
    await c.input(attempt.id, "Name", "Finishing account");
    await c.input(attempt.id, "Key", "FINISHING_PRIVATE_SECRET");
    terminal = pty.spawn(
      process.execPath,
      c.args(["auth", "observe", attempt.id, "--wait", "--no-open"]),
      { env: c.env, cols: 120, rows: 40 },
    );
    let output = "";
    terminal.onData((chunk) => {
      output += chunk;
    });
    const exited = new Promise<number>((resolve) =>
      terminal!.onExit(({ exitCode }) => resolve(exitCode)),
    );
    await expect.poll(() => output).toContain(": finishing");
    terminal.write("\x03");
    expect(await exited, output).toBe(130);
    expect(output).toContain("Cancellation: too_late");
    expect(output).not.toContain(": cancelled");
    await c.client.invokePluginRpc("authentication-fixture", "control", { operation: "release" });
    expect((await c.run(["auth", "observe", attempt.id, "--wait", "--json"])).code).toBe(0);
  } finally {
    terminal?.kill();
    await c.client
      .invokePluginRpc("authentication-fixture", "control", { operation: "release" })
      .catch(() => undefined);
    await c.close();
  }
}, 30000);

test("PTY login chooses a method, presents code, masks input and Ctrl-C cancels", async () => {
  const c = await context();
  const terminals: pty.IPty[] = [];
  try {
    await c.client.installDirectoryPlugin(fixture);
    const terminal = pty.spawn(
      process.execPath,
      c.args(["auth", "login", "synthetic-auth", "--no-open"]),
      { env: c.env, cols: 120, rows: 40 },
    );
    terminals.push(terminal);
    let output = "";
    terminal.onData((chunk) => {
      output += chunk;
    });
    const exited = new Promise<number>((resolve) =>
      terminal.onExit(({ exitCode }) => resolve(exitCode)),
    );
    await expect.poll(() => output).toContain("Sign in to Test synthetic source");
    terminal.write("\r");
    await expect.poll(() => stripVTControlCharacters(output)).toMatch(/◆\s+Name/);
    expect(output).toContain("SECRET_CODE");
    terminal.write("PTY account\r");
    await expect.poll(() => stripVTControlCharacters(output)).toMatch(/◆\s+Key/);
    terminal.write("PTY_PRIVATE_SECRET\r");
    expect(await exited).toBe(0);
    expect(output).toContain("succeeded");
    expect(output).not.toContain("PTY_PRIVATE_SECRET");
    const cancelled = pty.spawn(
      process.execPath,
      c.args(["auth", "login", "synthetic-auth", "--method", "sequential", "--no-open"]),
      { env: c.env, cols: 120, rows: 40 },
    );
    terminals.push(cancelled);
    let cancelOutput = "";
    cancelled.onData((chunk) => {
      cancelOutput += chunk;
    });
    const exit = new Promise<number>((resolve) =>
      cancelled.onExit(({ exitCode }) => resolve(exitCode)),
    );
    await expect.poll(() => stripVTControlCharacters(cancelOutput)).toMatch(/◆\s+Name/);
    cancelled.write("\x03");
    expect(await exit).toBe(130);
    expect(cancelOutput).toContain("Cancellation: cancelled");
    const chooser = pty.spawn(
      process.execPath,
      c.args(["auth", "login", "synthetic-auth", "--no-open"]),
      { env: c.env, cols: 120, rows: 40 },
    );
    terminals.push(chooser);
    let chooserOutput = "";
    chooser.onData((chunk) => {
      chooserOutput += chunk;
    });
    const chooserExit = new Promise<number>((resolve) =>
      chooser.onExit(({ exitCode }) => resolve(exitCode)),
    );
    await expect.poll(() => chooserOutput).toContain("Sign in to Test synthetic source");
    chooser.write("\x03");
    expect(await chooserExit).toBe(130);
    expect(chooserOutput).toContain("cancelled before starting");
  } finally {
    for (const terminal of terminals) terminal.kill();
    await c.close();
  }
}, 30000);

test.skipIf(process.platform === "win32")(
  "CLI opens sign-in links through the local browser command",
  async () => {
    const c = await context();
    let terminal: pty.IPty | undefined;
    try {
      await c.client.installDirectoryPlugin(fixture);
      const bin = join(c.home, "bin");
      const capture = join(c.home, "browser-url");
      await mkdir(bin);
      const launcher =
        '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.CLI_BROWSER_CAPTURE, process.argv[2]);\n';
      for (const name of ["open", "xdg-open"])
        await writeFile(join(bin, name), launcher, { mode: 0o700 });
      terminal = pty.spawn(
        process.execPath,
        c.args(["auth", "login", "synthetic-auth", "--method", "sequential"]),
        {
          env: { ...c.env, PATH: `${bin}:${c.env.PATH}`, CLI_BROWSER_CAPTURE: capture },
          cols: 120,
          rows: 40,
        },
      );
      let output = "";
      terminal.onData((chunk) => {
        output += chunk;
      });
      const exited = new Promise<number>((resolve) =>
        terminal!.onExit(({ exitCode }) => resolve(exitCode)),
      );
      await expect
        .poll(async () => readFile(capture, "utf8"))
        .toBe("https://example.com/SECRET_CHALLENGE");
      await expect.poll(() => stripVTControlCharacters(output)).toMatch(/◆\s+Name/);
      terminal.write("Browser account\r");
      await expect.poll(() => stripVTControlCharacters(output)).toMatch(/◆\s+Key/);
      terminal.write("LOCAL_BROWSER_PRIVATE_SECRET\r");
      expect(await exited).toBe(0);
      expect(output).not.toContain("LOCAL_BROWSER_PRIVATE_SECRET");
    } finally {
      terminal?.kill();
      await c.close();
    }
  },
  30000,
);

test("runnable example supports headless login and explicit local home selection", async () => {
  const c = await context();
  try {
    await c.client.installDirectoryPlugin(example);
    const start = await c.run(["auth", "login", "synthetic-auth", "--no-open", "--json"]);
    expect(start.code).toBe(2);
    const attempt: AuthAttempt = JSON.parse(start.stdout).attempt;
    await c.input(attempt.id, "Display name", "Example account");
    await c.input(attempt.id, "Synthetic secret", "EXAMPLE_PRIVATE_SECRET");
    expect((await c.run(["auth", "observe", attempt.id, "--wait", "--json"])).code).toBe(0);
    expect((await c.run(["auth", "revoke", "synthetic-auth", "--json"])).code).toBe(1);
    const localHome = c.daemon.paseoHome;
    // The in-process test daemon has no supervisor; publish its real instance for CLI local selection.
    await writeFile(
      join(localHome, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        listen: c.host,
        hostname: "localhost",
        uid: process.getuid?.() ?? 0,
      }),
    );
    const local = await c.run(["--home", localHome, "auth", "ls", "--json"], "", "");
    expect(local.code, local.stderr).toBe(0);
    expect(
      JSON.parse(local.stdout).find((source: { id: string }) => source.id === "synthetic-auth")
        .status,
    ).toEqual({
      status: "connected",
      accountLabel: "Example account",
    });
    const localLogin = await c.run(
      ["--home", localHome, "auth", "login", "synthetic-auth", "--no-open", "--json"],
      "",
      "",
    );
    expect(localLogin.code).toBe(2);
    const localAttempt: AuthAttempt = JSON.parse(localLogin.stdout).attempt;
    expect(localAttempt.prompt?.label).toBe("Display name");
    const nameReply = await c.run(
      ["auth", "input", localAttempt.id, "--prompt", localAttempt.prompt!.id, "--stdin", "--json"],
      "Local account\n",
      c.host,
      localHome,
    );
    expect(nameReply.code, nameReply.stderr).toBe(0);
    let keyAttempt: AuthAttempt;
    await expect
      .poll(async () => {
        const observed = await c.run(
          ["auth", "observe", localAttempt.id, "--json"],
          "",
          c.host,
          localHome,
        );
        expect(observed.code, observed.stderr).toBe(0);
        keyAttempt = JSON.parse(observed.stdout).attempt;
        return keyAttempt.prompt?.label;
      })
      .toBe("Synthetic secret");
    const keyReply = await c.run(
      ["auth", "input", localAttempt.id, "--prompt", keyAttempt!.prompt!.id, "--stdin", "--json"],
      "LOCAL_PRIVATE_SECRET\n",
      c.host,
      localHome,
    );
    expect(keyReply.code, keyReply.stderr).toBe(0);
    const finished = await c.run(
      ["auth", "observe", localAttempt.id, "--wait", "--json"],
      "",
      c.host,
      localHome,
    );
    expect(finished.code, finished.stderr).toBe(0);
    expect(JSON.parse(finished.stdout).attempt.state).toBe("succeeded");
    const offline = spawn(
      process.execPath,
      [cli, "--host", "127.0.0.1:1", "auth", "ls", "--json"],
      { env: c.env },
    );
    let failure = "";
    offline.stderr.on("data", (chunk) => {
      failure += chunk;
    });
    expect(await new Promise((resolve) => offline.once("exit", resolve))).toBe(1);
    expect(failure).toContain("Cannot connect to daemon");
  } finally {
    await c.close();
  }
}, 30000);

test("lost input and cancellation replies preserve recovery and interruption semantics", async () => {
  const c = await context();
  const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const sockets: WebSocket[] = [];
  let dropped = false;
  let dropType = "authentication.input.response";
  let interruptedTerminal: pty.IPty | undefined;
  proxy.on("connection", (downstream) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${c.daemon.port}/ws`);
    sockets.push(downstream, upstream);
    const pending: Buffer[] = [];
    downstream.on("message", (data) => {
      const value = Buffer.from(data as Buffer);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(value, { binary: false });
      else pending.push(value);
    });
    upstream.on("open", () => {
      for (const value of pending) upstream.send(value, { binary: false });
    });
    upstream.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === "session" && message.message.type === dropType) {
        dropped = true;
        downstream.close();
        upstream.close();
      } else if (downstream.readyState === WebSocket.OPEN) downstream.send(data, { binary: false });
    });
    downstream.on("close", () => upstream.close());
    upstream.on("error", () => downstream.close());
  });
  try {
    await new Promise<void>((resolve) => proxy.once("listening", resolve));
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Proxy has no TCP address");
    await c.client.installDirectoryPlugin(fixture);
    const attempt = await c.start("sequential");
    const prompt = await c.prompt(attempt.id, "Name");
    const lost = await c.run(
      ["auth", "input", attempt.id, "--prompt", prompt, "--stdin", "--json"],
      "Lost reply account\n",
      `127.0.0.1:${address.port}`,
    );
    expect(dropped, lost.stderr).toBe(true);
    expect(lost.code).toBe(1);
    expect(lost.stderr).toContain("AUTH_INPUT_UNCONFIRMED");
    expect(lost.stderr).toContain(`Observe ${attempt.id} before retrying`);
    expect(lost.stderr).not.toContain("Lost reply account");
    await c.input(attempt.id, "Key", "LOST_REPLY_PRIVATE_SECRET");
    expect((await c.run(["auth", "observe", attempt.id, "--wait", "--json"])).code).toBe(0);
    dropType = "authentication.cancel.response";
    dropped = false;
    const browser = await c.start("browser");
    interruptedTerminal = pty.spawn(
      process.execPath,
      c.args(["auth", "observe", browser.id, "--wait", "--no-open"], `127.0.0.1:${address.port}`),
      { env: c.env, cols: 120, rows: 40 },
    );
    let output = "";
    interruptedTerminal.onData((chunk) => {
      output += chunk;
    });
    const exit = new Promise<number>((resolve) =>
      interruptedTerminal!.onExit(({ exitCode }) => resolve(exitCode)),
    );
    await expect.poll(() => output).toContain("Compare code: SECRET_CODE");
    interruptedTerminal.write("\x03");
    expect(await exit).toBe(130);
    expect(dropped).toBe(true);
    expect(output).toContain("Cancellation: unknown");
    expect(output).toContain("Cancellation could not be confirmed");
    expect(output).toContain(`paseo auth observe ${browser.id} --wait`);
    expect((await c.observe(browser.id)).state).toBe("cancelled");
  } finally {
    interruptedTerminal?.kill();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    await c.close();
  }
}, 60000);

test.skipIf(process.platform === "win32")(
  "browser-only CLI completion and Ctrl-C need no text prompt or extra source update",
  async () => {
    const c = await context();
    const terminals: pty.IPty[] = [];
    try {
      await c.client.installDirectoryPlugin(fixture);
      const bin = join(c.home, "browser-bin"),
        capture = join(c.home, "browser-only-url");
      await mkdir(bin);
      for (const name of ["open", "xdg-open"])
        await writeFile(
          join(bin, name),
          '#!/usr/bin/env node\nrequire("node:fs").writeFileSync(process.env.CLI_BROWSER_CAPTURE, process.argv[2]);\n',
          { mode: 0o700 },
        );
      function login() {
        const terminal = pty.spawn(
          process.execPath,
          c.args(["auth", "login", "synthetic-auth", "--method", "browser"]),
          {
            env: { ...c.env, PATH: `${bin}:${c.env.PATH}`, CLI_BROWSER_CAPTURE: capture },
            cols: 120,
            rows: 40,
          },
        );
        terminals.push(terminal);
        let output = "";
        terminal.onData((chunk) => {
          output += chunk;
        });
        const exit = new Promise<number>((resolve) =>
          terminal.onExit(({ exitCode }) => resolve(exitCode)),
        );
        return { terminal, exit, output: () => stripVTControlCharacters(output) };
      }
      const success = login();
      await expect.poll(success.output).toContain("Compare code: SECRET_CODE");
      await expect
        .poll(async () => readFile(capture, "utf8"))
        .toBe("https://example.com/SECRET_CHALLENGE");
      expect(success.output()).not.toContain("Input required:");
      await c.client.invokePluginRpc("authentication-fixture", "control", { operation: "release" });
      expect(await success.exit).toBe(0);
      expect(success.output()).toContain("succeeded");
      expect(success.output()).not.toContain("BROWSER_STORED_SECRET");

      const cancelled = login();
      await expect.poll(cancelled.output).toContain("Compare code: SECRET_CODE");
      cancelled.terminal.write("\x03");
      expect(await cancelled.exit).toBe(130);
      expect(cancelled.output()).toContain("Cancellation: cancelled");

      const started = await c.start("browser");
      let browserAttempt: AuthAttempt | undefined;
      await expect
        .poll(async () => {
          browserAttempt = await c.observe(started.id);
          return browserAttempt.step?.actions.length;
        })
        .toBe(2);
      expect(browserAttempt?.prompt).toBeUndefined();
      const headless = await c.run(["auth", "observe", started.id]);
      expect(headless.code).toBe(0);
      expect(headless.stdout).toContain("https://example.com/SECRET_CHALLENGE");
      expect(headless.stdout).toContain("Compare code: SECRET_CODE");
      // Machine-readable waiting uses a separate process; the one-shot observe
      // above supplies the link before the user completes browser approval.
      const completed = c.run(["auth", "observe", started.id, "--wait", "--json"]);
      await c.client.invokePluginRpc("authentication-fixture", "control", { operation: "release" });
      const result = await completed;
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout).attempt).toMatchObject({
        id: started.id,
        state: "succeeded",
      });
      expect(result.stdout).not.toContain("BROWSER_STORED_SECRET");
    } finally {
      for (const terminal of terminals) terminal.kill();
      await c.close();
    }
  },
  30000,
);

test("CLI formats env_override, copy_command actions, and forwards isLocalClient from --no-open", async () => {
  const c = await context();
  try {
    await c.client.installDirectoryPlugin(fixture);

    // 1. Default local CLI login (no --no-open) forwards isLocalClient: true and renders copy_command.
    const localStart = await c.run([
      "auth",
      "start",
      "synthetic-login-only",
      "--method",
      "command",
      "--json",
    ]);
    expect(localStart.code, localStart.stderr).toBe(0);
    const localAttemptId = JSON.parse(localStart.stdout).attempt.id as string;
    const localObserved = await c.run(["auth", "observe", localAttemptId, "--json"]);
    const localAttempt = JSON.parse(localObserved.stdout).attempt as AuthAttempt;
    expect(localAttempt.step?.actions).toEqual(
      expect.arrayContaining([
        {
          type: "copy_command",
          command: "paseo auth login synthetic-login-only --method command",
          label: "Copy CLI command",
        },
        {
          type: "show_code",
          code: "LOCAL-CLIENT",
          instruction: "Locality diagnostic",
        },
      ]),
    );
    const humanObserved = await c.run(["auth", "observe", localAttemptId]);
    expect(humanObserved.stdout).toContain(
      "Copy CLI command: paseo auth login synthetic-login-only --method command",
    );
    expect((await c.run(["auth", "cancel", localAttemptId, "--json"])).code).toBe(0);

    // 2. --no-open forwards isLocalClient: false (headless/remote mode).
    const headlessStart = await c.run([
      "auth",
      "login",
      "synthetic-login-only",
      "--method",
      "command",
      "--no-open",
      "--json",
    ]);
    expect(headlessStart.code).toBe(2);
    const headlessAttempt = JSON.parse(headlessStart.stdout).attempt as AuthAttempt;
    expect(headlessAttempt.step?.actions).toEqual(
      expect.arrayContaining([
        {
          type: "copy_command",
          command: "paseo auth login synthetic-login-only --method command",
          label: "Copy CLI command",
        },
        {
          type: "show_code",
          code: "REMOTE-CLIENT",
          instruction: "Locality diagnostic",
        },
      ]),
    );
    await c.input(headlessAttempt.id, "Account label", "Login-only CLI account");
    expect((await c.run(["auth", "observe", headlessAttempt.id, "--wait", "--json"])).code).toBe(0);

    // 3. env_override surfaces cleanly in both JSON and human `auth ls` output.
    await c.client.invokePluginRpc("authentication-fixture", "control", {
      operation: "env-override",
    });
    await expect
      .poll(async () => {
        const listed = await c.run(["auth", "ls", "--json"]);
        const sources = JSON.parse(listed.stdout) as Array<{
          id: string;
          status: { status: string; via?: string; envKey?: string };
        }>;
        return sources.find((s) => s.id === "synthetic-login-only")?.status;
      })
      .toEqual({
        status: "connected",
        via: "env_override",
        envKey: "SYNTHETIC_DEMO_KEY",
      });

    const humanLs = await c.run(["auth", "ls"]);
    expect(humanLs.code, humanLs.stderr).toBe(0);
    expect(humanLs.stdout).toContain("env_override (SYNTHETIC_DEMO_KEY)");

    // 4. Default local CLI over ownerEndpoint (without --host) yields isLocalClient: true and --no-open -> false.
    await c.client.invokePluginRpc("authentication-fixture", "control", {
      operation: "login-only-reset",
    });
    const localHome = c.daemon.paseoHome;
    await writeFile(
      join(localHome, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        listen: c.host,
        ...(c.daemon.ownerEndpoint ? { ownerEndpoint: c.daemon.ownerEndpoint } : {}),
        hostname: "localhost",
        uid: process.getuid?.() ?? 0,
      }),
    );
    const ipcStart = await c.run(
      [
        "--home",
        localHome,
        "auth",
        "start",
        "synthetic-login-only",
        "--method",
        "command",
        "--json",
      ],
      "",
      "",
    );
    expect(ipcStart.code, ipcStart.stderr).toBe(0);
    const ipcAttemptId = JSON.parse(ipcStart.stdout).attempt.id as string;
    const ipcObs = await c.run(
      ["--home", localHome, "auth", "observe", ipcAttemptId, "--json"],
      "",
      "",
    );
    expect((JSON.parse(ipcObs.stdout).attempt as AuthAttempt).step?.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "show_code", code: "LOCAL-CLIENT" }),
      ]),
    );
    expect(
      (await c.run(["--home", localHome, "auth", "cancel", ipcAttemptId, "--json"], "", "")).code,
    ).toBe(0);

    const ipcNoOpen = await c.run(
      [
        "--home",
        localHome,
        "auth",
        "login",
        "synthetic-login-only",
        "--method",
        "command",
        "--no-open",
        "--json",
      ],
      "",
      "",
    );
    expect(ipcNoOpen.code).toBe(2);
    const ipcNoOpenAttempt = JSON.parse(ipcNoOpen.stdout).attempt as AuthAttempt;
    expect(ipcNoOpenAttempt.step?.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "show_code", code: "REMOTE-CLIENT" }),
      ]),
    );
    expect(
      (await c.run(["--home", localHome, "auth", "cancel", ipcNoOpenAttempt.id, "--json"], "", ""))
        .code,
    ).toBe(0);
  } finally {
    await c.close();
  }
}, 60_000);
