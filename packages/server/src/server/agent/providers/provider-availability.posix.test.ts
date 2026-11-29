// POSIX-only: POSIX PATH executable probing fixtures
/* eslint-disable max-nested-callbacks */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { isPlatform } from "../../../test-utils/platform.js";
import { ClaudeAgentClient } from "./claude/agent.js";
import { CodexAppServerAgentClient } from "./codex-app-server-agent.js";
import { OpenCodeAgentClient } from "./opencode-agent.js";

const originalEnv = {
  PATH: process.env.PATH,
  PATHEXT: process.env.PATHEXT,
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatePathTo(dir: string): void {
  process.env.PATH = dir;
  if (process.platform === "win32") {
    process.env.PATHEXT = ".CMD";
  }
}

function writeProviderShim(dir: string, command: string): string {
  const filePath = process.platform === "win32" ? join(dir, `${command}.cmd`) : join(dir, command);
  const content =
    process.platform === "win32"
      ? `@echo off\r\necho ${command} 1.0\r\n`
      : `#!/bin/sh\necho ${command} 1.0\n`;
  writeFileSync(filePath, content);
  if (process.platform !== "win32") {
    chmodSync(filePath, 0o755);
  }
  return filePath;
}

// A `claude` whose `auth status` behaves like Claude Code 2.1: JSON on stdout, exit 1 when logged out.
function writeClaudeShim(dir: string, authStatus: string): void {
  const filePath = join(dir, "claude");
  writeFileSync(
    filePath,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi',
      'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
      authStatus,
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(filePath, 0o755);
}

const LOGGED_OUT = `echo '{"loggedIn": false, "authMethod": "none"}'; exit 1`;
const LOGGED_IN = `echo '{"loggedIn": true, "authMethod": "claude.ai"}'; exit 0`;

afterEach(() => {
  process.env.PATH = originalEnv.PATH;
  process.env.PATHEXT = originalEnv.PATHEXT;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(isPlatform("win32"))("provider-availability POSIX-only", () => {
  test("Codex reports available when the default command resolves from PATH", async () => {
    const binDir = makeTempDir("provider-availability-codex-");
    isolatePathTo(binDir);
    writeProviderShim(binDir, "codex");
    const client = new CodexAppServerAgentClient(createTestLogger());

    await expect(client.isAvailable()).resolves.toBe(true);
  });

  test("OpenCode reports available when the default command resolves from PATH", async () => {
    const binDir = makeTempDir("provider-availability-opencode-");
    isolatePathTo(binDir);
    writeProviderShim(binDir, "opencode");
    const client = new OpenCodeAgentClient(createTestLogger());

    await expect(client.isAvailable()).resolves.toBe(true);
  });

  describe("Claude login state", () => {
    function claudeWith(authStatus: string, env?: Record<string, string>): ClaudeAgentClient {
      const binDir = makeTempDir("provider-availability-claude-");
      isolatePathTo(binDir);
      writeClaudeShim(binDir, authStatus);
      return new ClaudeAgentClient({
        logger: createTestLogger(),
        ...(env ? { runtimeSettings: { env } } : {}),
      });
    }

    test("reports an error when Claude Code is not logged in", async () => {
      const client = claudeWith(LOGGED_OUT);

      await expect(client.checkAvailability()).resolves.toEqual({
        status: "error",
        message: "Claude Code is not logged in. Run `claude auth login`, or set ANTHROPIC_API_KEY.",
      });
      await expect(client.isAvailable()).resolves.toBe(true);
    });

    test("reports available when Claude Code is logged in", async () => {
      const client = claudeWith(LOGGED_IN);

      await expect(client.checkAvailability()).resolves.toEqual({ status: "available" });
    });

    test("checks login with the provider env, so a configured API key counts", async () => {
      const authStatus = `if [ "$ANTHROPIC_API_KEY" = "test-key" ]; then ${LOGGED_IN}; fi; ${LOGGED_OUT}`;

      await expect(claudeWith(authStatus).checkAvailability()).resolves.toMatchObject({
        status: "error",
      });
      await expect(
        claudeWith(authStatus, { ANTHROPIC_API_KEY: "test-key" }).checkAvailability(),
      ).resolves.toEqual({ status: "available" });
    });

    test("checks login in the workspace, so project settings credentials count", async () => {
      const workspace = makeTempDir("provider-availability-claude-workspace-");
      writeFileSync(join(workspace, "project-credentials"), "");
      const client = claudeWith(
        `if [ -f project-credentials ]; then ${LOGGED_IN}; fi; ${LOGGED_OUT}`,
      );

      await expect(
        client.checkAvailability(undefined, { scope: "global", force: false }),
      ).resolves.toMatchObject({ status: "error" });
      await expect(
        client.checkAvailability(undefined, { scope: "workspace", cwd: workspace, force: false }),
      ).resolves.toEqual({ status: "available" });
    });

    test("reports available when auth status is not supported", async () => {
      const client = claudeWith(`echo "error: unknown command 'auth'" >&2; exit 1`);

      await expect(client.checkAvailability()).resolves.toEqual({ status: "available" });
    });

    test("reports unavailable when the claude command is missing", async () => {
      isolatePathTo(makeTempDir("provider-availability-claude-missing-"));
      const client = new ClaudeAgentClient({ logger: createTestLogger() });

      await expect(client.checkAvailability()).resolves.toEqual({ status: "unavailable" });
    });
  });
});
