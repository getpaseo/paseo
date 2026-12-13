import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AgentClient } from "../agent-sdk-types.js";
import { ClaudeAgentClient } from "../providers/claude/agent.js";
import { PluginAgentClientRegistry } from "../plugin-provider.js";
import { ProviderLogins } from "./provider-logins.js";

const logger = pino({ level: "silent" });
const SIGN_IN_URL = "https://claude.example/oauth/authorize?code=true&state=abc";

// Behaves like `claude auth login` and `claude auth status --json` (Claude Code 2.1): prints the
// sign-in prompt with the URL inside an OSC 8 hyperlink, reads one line, and records state in
// CLAUDE_CONFIG_DIR, so a login only counts when it ran with the provider's environment.
const FAKE_CLAUDE = `#!/bin/sh
dir="\${CLAUDE_CONFIG_DIR:?}"
echo $$ > "$dir/pid-$1-$2"
printf '%s\\n' "$@" > "$dir/argv-$$"
env > "$dir/env-$$"
if [ "$1 $2" = "auth login" ]; then
  [ -n "$FAKE_SILENT" ] && exec sleep 30
  printf 'Opening browser to sign in\\342\\200\\246\\n'
  printf "If the browser didn't open, visit: "
  printf '\\033]8;;%s\\033\\\\%s\\033]8;;\\033\\\\\\n' "${SIGN_IN_URL}" "${SIGN_IN_URL}"
  printf 'Paste code here if prompted > '
  read -r code
  # FAKE_HANG: never exits after the code, as a stuck CLI; with the good code it saves first.
  if [ -n "$FAKE_HANG" ]; then
    [ "$code" = "good-code" ] && : > "$dir/logged-in"
    exec sleep 30
  fi
  if [ "$code" = "good-code" ]; then : > "$dir/logged-in"; exit 0; fi
  echo "Invalid code: $code" >&2
  exit 1
fi
if [ "$1 $2" = "auth status" ]; then
  if [ -f "$dir/logged-in" ]; then echo '{"loggedIn":true}'; exit 0; fi
  echo '{"loggedIn":false}'
  exit 1
fi
echo "2.1.332 (Claude Code)"
`;

let root: string;
let configDir: string;
let fakeClaude: string;
let logins: ProviderLogins | null = null;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "provider-login-"));
  configDir = path.join(root, "claude-profile");
  await mkdir(configDir);
  fakeClaude = path.join(root, "claude");
  await writeFile(fakeClaude, FAKE_CLAUDE);
  await chmod(fakeClaude, 0o755);
});

afterEach(async () => {
  logins?.close();
  logins = null;
  await rm(root, { recursive: true, force: true });
});

function claudeProfile(extraEnv: Record<string, string> = {}): AgentClient {
  return new ClaudeAgentClient({
    logger,
    runtimeSettings: {
      command: { mode: "replace", argv: [fakeClaude] },
      env: { CLAUDE_CONFIG_DIR: configDir, ...extraEnv },
    },
  });
}

function createLogins(
  client: AgentClient | null,
  options: Partial<ConstructorParameters<typeof ProviderLogins>[0]> = {},
) {
  logins = new ProviderLogins({
    logger,
    resolveClient: (provider) => (provider === "claude-work" ? client : null),
    ...options,
  });
  return logins;
}

async function loginPid(): Promise<number> {
  return Number((await readFile(path.join(configDir, "pid-auth-login"), "utf8")).trim());
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (isAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`process ${pid} is still running`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function recordedFiles(prefix: string): Promise<string[]> {
  const names = (await readdir(configDir)).filter((name) => name.startsWith(prefix));
  return Promise.all(names.map((name) => readFile(path.join(configDir, name), "utf8")));
}

describe("ProviderLogins", () => {
  test("logs a profile in with the profile's command and environment", async () => {
    const manager = createLogins(claudeProfile());

    const login = await manager.start("claude-work", "session-a");
    expect(login).toMatchObject({ provider: "claude-work", flow: "paste_code", url: SIGN_IN_URL });
    expect(login.userCode).toBeUndefined();

    await expect(manager.complete(login.id, "session-a", " good-code \n")).resolves.toEqual({
      loggedIn: true,
      error: null,
    });
    // The login landed in the profile's config dir, where its agents read it.
    expect(existsSync(path.join(configDir, "logged-in"))).toBe(true);
    // The code reached the command on stdin only: never on argv or in its environment.
    const argvs = await recordedFiles("argv-");
    expect(argvs).toContain("auth\nlogin\n");
    expect(argvs.join("\n")).not.toContain("good-code");
    expect((await recordedFiles("env-")).join("\n")).not.toContain("good-code");
  });

  test("a wrong code fails with the command's output, the code redacted", async () => {
    const manager = createLogins(claudeProfile());
    const login = await manager.start("claude-work", "session-a");

    const result = await manager.complete(login.id, "session-a", "bad-code");

    expect(result.loggedIn).toBe(false);
    expect(result.error).toContain("The login command exited with code 1.");
    expect(result.error).toContain("Invalid code: [code]");
    expect(result.error).not.toContain("bad-code");
    // The sign-in link is on screen already; the error does not repeat it.
    expect(result.error).not.toContain("https://");
  });

  test("a command stuck after the code is stopped after the code timeout", async () => {
    const manager = createLogins(claudeProfile({ FAKE_HANG: "1" }), { codeTimeoutMs: 300 });
    const login = await manager.start("claude-work", "session-a");
    const started = Date.now();

    const result = await manager.complete(login.id, "session-a", "bad-code");

    expect(result.loggedIn).toBe(false);
    expect(result.error).toContain("did not finish within");
    expect(result.error).not.toContain("bad-code");
    // Well short of the ten-minute login timeout.
    expect(Date.now() - started).toBeLessThan(5_000);
    await waitUntilGone(await loginPid());
  });

  test("a command stuck after saving the login still counts as logged in", async () => {
    const manager = createLogins(claudeProfile({ FAKE_HANG: "1" }), { codeTimeoutMs: 300 });
    const login = await manager.start("claude-work", "session-a");

    await expect(manager.complete(login.id, "session-a", "good-code")).resolves.toEqual({
      loggedIn: true,
      error: null,
    });
    await waitUntilGone(await loginPid());
  });

  test("announces the provider when a login succeeds, and only then", async () => {
    const manager = createLogins(claudeProfile());
    const announced: string[] = [];
    manager.onLoggedIn((provider) => announced.push(provider));

    const failed = await manager.start("claude-work", "session-a");
    await manager.complete(failed.id, "session-a", "bad-code");
    expect(announced).toEqual([]);

    const login = await manager.start("claude-work", "session-a");
    await manager.complete(login.id, "session-a", "good-code");
    expect(announced).toEqual(["claude-work"]);
  });

  test("a login the command finished by itself completes without a code", async () => {
    const manager = createLogins(claudeProfile());
    const login = await manager.start("claude-work", "session-a");
    // As when the user signs in through the browser the command opened on the host.
    await writeFile(path.join(configDir, "logged-in"), "");
    process.kill(await loginPid(), "SIGTERM");

    await expect(manager.complete(login.id, "session-a")).resolves.toMatchObject({
      loggedIn: true,
    });
  });

  test("cancel kills the login command", async () => {
    const manager = createLogins(claudeProfile());
    const login = await manager.start("claude-work", "session-a");
    const pid = await loginPid();
    expect(isAlive(pid)).toBe(true);

    expect(manager.cancel(login.id, "session-a")).toBe(true);

    await waitUntilGone(pid);
    await expect(manager.complete(login.id, "session-a", "good-code")).resolves.toEqual({
      loggedIn: false,
      error: "This login is no longer running. Start again.",
    });
  });

  test("a login times out and leaves no process behind", async () => {
    const manager = createLogins(claudeProfile(), { loginTimeoutMs: 300 });
    const login = await manager.start("claude-work", "session-a");
    const pid = await loginPid();

    await waitUntilGone(pid);
    await expect(manager.complete(login.id, "session-a", "good-code")).resolves.toMatchObject({
      loggedIn: false,
    });
    expect(existsSync(path.join(configDir, "logged-in"))).toBe(false);
  });

  test("a command that prints no sign-in link is stopped", async () => {
    const manager = createLogins(claudeProfile({ FAKE_SILENT: "1" }), { promptTimeoutMs: 300 });

    await expect(manager.start("claude-work", "session-a")).rejects.toThrow(
      "The login command printed no sign-in link",
    );
    await waitUntilGone(await loginPid());
  });

  test("the owning session ending stops its login; other sessions cannot touch it", async () => {
    const manager = createLogins(claudeProfile());
    const login = await manager.start("claude-work", "session-a");
    const pid = await loginPid();

    expect(manager.cancel(login.id, "session-b")).toBe(false);
    await expect(manager.complete(login.id, "session-b", "good-code")).resolves.toMatchObject({
      loggedIn: false,
    });
    expect(isAlive(pid)).toBe(true);

    manager.cancelOwnedBy("session-a");
    await waitUntilGone(pid);
  });

  test("a second login for the provider replaces the first", async () => {
    const manager = createLogins(claudeProfile());
    const first = await manager.start("claude-work", "session-a");
    const firstPid = await loginPid();
    const firstCompletion = manager.complete(first.id, "session-a");

    const second = await manager.start("claude-work", "session-b");

    await expect(firstCompletion).resolves.toEqual({
      loggedIn: false,
      error: "A newer login replaced this one",
    });
    await waitUntilGone(firstPid);
    await expect(manager.complete(second.id, "session-b", "good-code")).resolves.toMatchObject({
      loggedIn: true,
    });
  });

  test("daemon shutdown stops every login", async () => {
    const manager = createLogins(claudeProfile());
    await manager.start("claude-work", "session-a");
    const pid = await loginPid();

    manager.close();

    await waitUntilGone(pid);
  });

  test("refuses providers Paseo cannot log in", async () => {
    const manager = createLogins(null);
    await expect(manager.start("claude-work", "session-a")).rejects.toThrow(
      "Provider claude-work is not configured",
    );
  });
});

test("completes an Antigravity ACP login through the registered command", async () => {
  const executable = path.join(root, "agy");
  await writeFile(
    executable,
    `#!/bin/sh
[ "$1 $2" = "acp --login" ] || exit 1
echo "Open this link in a browser to log in with Google:"
echo "https://accounts.google.com/example"
echo "Then paste the authorization code, or the full URL of the page you land on, and press Enter:"
read -r code
[ "$code" = "fixture-code" ]
`,
    { mode: 0o755 },
  );
  const registry = new PluginAgentClientRegistry(logger);
  registry.replace([
    {
      id: "antigravity",
      label: "Antigravity",
      command: [executable, "acp"],
      async connect() {
        throw new Error("Login does not start an agent");
      },
    },
  ]);
  const manager = createLogins(null, {
    resolveClient: (provider) => registry.clients()[provider] ?? null,
  });
  const login = await manager.start("antigravity", "session");
  expect(login.url).toBe("https://accounts.google.com/example");
  await expect(manager.complete(login.id, "session", "fixture-code")).resolves.toEqual({
    loggedIn: true,
    error: null,
  });
});
