// POSIX-only: POSIX PATH executable probing fixtures
/* eslint-disable max-nested-callbacks */
import { readFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { isPlatform } from "../../../test-utils/platform.js";
import { ClaudeAgentClient } from "./claude/agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import { CodexAppServerAgentClient } from "./codex-app-server-agent.js";
import { PiRpcAgentClient } from "./pi/agent.js";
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

afterEach(() => {
  process.env.PATH = originalEnv.PATH;
  process.env.PATHEXT = originalEnv.PATHEXT;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(isPlatform("win32"))("provider-availability POSIX-only", () => {
  function sessionPaths(command: string) {
    const dir = makeTempDir("launch-path-");
    const binary = join(dir, command);
    writeFileSync(binary, '#!/bin/sh\necho "$1" >> "$0.calls"\nexit 0\n', { mode: 0o755 });
    return {
      binary,
      runtimeSettings: { env: { PATH: join(dir, "missing") } },
      launch: { env: { PATH: dir } },
      config: { provider: command, cwd: dir },
    };
  }

  test("ACP probes and starts the command on the session PATH", async () => {
    const { binary, runtimeSettings, launch, config } = sessionPaths("acp");
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: ["acp", "session"],
      env: runtimeSettings.env,
    });
    await expect(client.createSession(config, launch)).rejects.toThrow();
    expect(readFileSync(binary + ".calls", "utf8")).toContain("--version\nsession");
  });

  test("Codex probes and starts the command on the session PATH", async () => {
    const { binary, runtimeSettings, launch, config } = sessionPaths("codex");
    const client = new CodexAppServerAgentClient(createTestLogger(), runtimeSettings);
    await expect(client.createSession(config, launch, { persistSession: false })).rejects.toThrow();
    expect(readFileSync(binary + ".calls", "utf8")).toContain("--version\napp-server");
  });

  test("Claude passes the binary on the session PATH to the SDK", async () => {
    const { binary, runtimeSettings, launch, config } = sessionPaths("claude");
    let executable: string | undefined;
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings,
      queryFactory: ({ options }) => {
        executable = options.pathToClaudeCodeExecutable;
        throw new Error("stop after SDK launch");
      },
    });
    const session = await client.createSession(config, launch);
    try {
      await expect(session.run("test")).rejects.toThrow("stop after SDK launch");
      expect(executable).toBe(binary);
    } finally {
      await session.close();
    }
  });

  const runtimeSettings = { env: { ELECTRON_RUN_AS_NODE: "1" } };
  test.each([
    {
      command: "pi",
      createClient: () => new PiRpcAgentClient({ logger: createTestLogger(), runtimeSettings }),
    },
    {
      command: "codex",
      createClient: () => new CodexAppServerAgentClient(createTestLogger(), runtimeSettings),
    },
  ])(
    "$command probes and reports the version with configured runtime settings",
    async ({ command, createClient }) => {
      const dir = makeTempDir("provider-runtime-");
      isolatePathTo(dir);
      writeFileSync(
        join(dir, command),
        '#!/bin/sh\necho "$ELECTRON_RUN_AS_NODE" > "$0.mode"\n[ "$ELECTRON_RUN_AS_NODE" = 1 ] || exit 1\necho runtime-1.0\n',
        { mode: 0o755 },
      );
      const client = createClient();
      expect(await client.isAvailable()).toBe(true);
      expect(readFileSync(join(dir, command + ".mode"), "utf8").trim()).toBe("1");
      expect((await client.getDiagnostic()).diagnostic).toContain("Version: runtime-1.0");
    },
  );

  test("Codex reports available when the default command resolves from PATH", async () => {
    const binDir = makeTempDir("provider-availability-codex-");
    isolatePathTo(binDir);
    writeProviderShim(binDir, "codex");
    const client = new CodexAppServerAgentClient(createTestLogger());

    await expect(client.isAvailable()).resolves.toBe(true);
  });

  test("OpenCode auth uses the same profile and runtime as the version probe", async () => {
    const dir = makeTempDir("opencode-auth-");
    writeFileSync(join(dir, "opencode"), '#!/bin/sh\necho "$*:$ELECTRON_RUN_AS_NODE:$HOME"\n', {
      mode: 0o755,
    });
    const client = new OpenCodeAgentClient(createTestLogger(), {
      env: { PATH: dir, HOME: dir, ELECTRON_RUN_AS_NODE: "1" },
    });
    try {
      const { diagnostic } = await client.getDiagnostic();
      expect(diagnostic).toContain("--version:1:" + dir);
      expect(diagnostic).toContain("auth list:1:" + dir);
    } finally {
      await client.shutdown();
    }
  });

  test("OpenCode reports available when the default command resolves from PATH", async () => {
    const binDir = makeTempDir("provider-availability-opencode-");
    isolatePathTo(binDir);
    writeProviderShim(binDir, "opencode");
    const client = new OpenCodeAgentClient(createTestLogger());

    await expect(client.isAvailable()).resolves.toBe(true);
  });
});
