// POSIX-only: POSIX PATH executable probing fixtures
/* eslint-disable max-nested-callbacks */
import { existsSync, readFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  function deniedSession(command: string) {
    const fixture = sessionPaths(command);
    const wrapper = fixture.binary + ".deny.cjs";
    writeFileSync(
      wrapper,
      String.raw`require("node:fs").appendFileSync(__filename+".log",JSON.stringify(process.argv.slice(2))+"\n");
process.exit(1);
`,
      { mode: 0o755 },
    );
    return {
      ...fixture,
      launch: { ...fixture.launch, wrap: [process.execPath, wrapper] as const },
      calls: () =>
        readFileSync(wrapper + ".log", "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
    };
  }

  test("an ACP interpreter wrapper can read an absolute non-executable script", async () => {
    const dir = makeTempDir("acp-script-");
    const script = join(dir, "provider.sh");
    writeFileSync(script, 'echo wrapped > "$0.marker"\n', { mode: 0o600 });
    const client = new GenericACPAgentClient({ logger: createTestLogger(), command: [script] });
    await expect(
      client.createSession({ provider: "acp", cwd: dir }, { wrap: ["/bin/sh"] }),
    ).rejects.toThrow();
    expect(readFileSync(script + ".marker", "utf8").trim()).toBe("wrapped");
  });

  test("a denied ACP launch never executes the session binary", async () => {
    const { binary, runtimeSettings, launch, config, calls } = deniedSession("acp");
    const client = new GenericACPAgentClient({
      logger: createTestLogger(),
      command: ["acp"],
      env: runtimeSettings.env,
    });
    await expect(client.createSession(config, launch)).rejects.toThrow();
    expect(calls()).toEqual([["acp"]]);
    expect(existsSync(binary + ".calls")).toBe(false);
  });
  test("a denied Codex launch never executes the session binary", async () => {
    const { binary, runtimeSettings, launch, config, calls } = deniedSession("codex");
    const client = new CodexAppServerAgentClient(createTestLogger(), runtimeSettings);
    await expect(client.createSession(config, launch)).rejects.toThrow();
    expect(calls()).toContainEqual([binary, "--version"]);
    expect(calls()).toContainEqual([binary, "app-server"]);
    expect(existsSync(binary + ".calls")).toBe(false);
  });
  test("a wrapped Claude lookup never runs the session binary on the host", async () => {
    const { binary, runtimeSettings, launch, config, calls } = deniedSession("claude");
    const client = new ClaudeAgentClient({
      logger: createTestLogger(),
      runtimeSettings,
      queryFactory: () => {
        throw new Error("SDK launch");
      },
    });
    const session = await client.createSession(
      { ...config, mcpServers: { docs: { type: "stdio", command: "docs-mcp" } } },
      launch,
    );
    try {
      await expect(session.run("test")).rejects.toThrow("SDK launch");
      expect(calls()).toEqual([[binary, "--version"]]);
      expect(existsSync(binary + ".calls")).toBe(false);
    } finally {
      await session.close();
    }
  });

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

  test("saved Codex sessions use their own installation for goals and auto-review", async () => {
    function install(version: string) {
      const dir = makeTempDir("codex-version-");
      const node = process.execPath.replaceAll("'", "'\\''");
      writeFileSync(join(dir, "codex"), `#!/bin/sh\nexec '${node}' "$0.cjs" "$@"\n`, {
        mode: 0o755,
      });
      writeFileSync(
        join(dir, "codex.cjs"),
        `if(process.argv.includes("--version")) {
  console.log("codex-cli ${version}");
  process.exit(0);
}
require("node:fs").writeFileSync(__filename+".args",JSON.stringify(process.argv.slice(2)));
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id}=JSON.parse(line);
  if(id!==undefined) console.log(JSON.stringify({id,result:{data:[]}}));
});
`,
        { mode: 0o755 },
      );
      return dir;
    }
    const provider = install("0.114.0");
    const newer = install("0.171.0");
    const client = new CodexAppServerAgentClient(createTestLogger(), { env: { PATH: provider } });
    async function readFeatures(dir: string) {
      const session = await client.createSession(
        { provider: "codex", cwd: dir },
        { env: { PATH: dir } },
      );
      try {
        return {
          args: JSON.parse(readFileSync(join(dir, "codex.cjs.args"), "utf8")),
          goal: (await session.listCommands!()).some((c) => c.name === "goal"),
          autoReview: (await session.getAvailableModes()).some((m) => m.id === "auto-review"),
        };
      } finally {
        await session.close();
      }
    }
    await expect(readFeatures(provider)).resolves.toEqual({
      args: ["app-server"],
      goal: false,
      autoReview: false,
    });
    await expect(readFeatures(newer)).resolves.toEqual({
      args: ["app-server", "--enable", "goals"],
      goal: true,
      autoReview: true,
    });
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
