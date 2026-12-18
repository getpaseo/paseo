import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { execCommand } from "../../utils/spawn.js";

import {
  checkProviderLaunchAvailable,
  createProviderEnv,
  createProviderEnvSpec,
  migrateProviderSettings,
  ProviderOverrideSchema,
  resolveProviderLaunch,
  resolveProviderCommandPrefix,
  sanitizeProviderEnvOverlay,
  type ProviderRuntimeSettings,
} from "./provider-launch-config.js";

const originalPath = process.env.PATH;
const tempDirs: string[] = [];

afterEach(() => {
  process.env.PATH = originalPath;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-provider-launch-"));
  tempDirs.push(dir);
  return dir;
}

interface TestExecutable {
  command: string;
  path: string;
}

function createExecutable(dir: string, name: string, body = "echo test-version\n"): TestExecutable {
  const command = process.platform === "win32" ? `${name}.cmd` : name;
  const file = path.join(dir, command);
  const contents = process.platform === "win32" ? "@echo test-version\r\n" : `#!/bin/sh\n${body}`;
  writeFileSync(file, contents, "utf8");
  chmodSync(file, 0o755);
  return {
    command,
    path: file,
  };
}

describe("resolveProviderCommandPrefix", () => {
  test("uses resolved default command in default mode", async () => {
    let calls = 0;
    const resolveDefault = () => {
      calls += 1;
      return "/usr/local/bin/claude";
    };

    const resolved = await resolveProviderCommandPrefix(undefined, resolveDefault);

    expect(calls).toBe(1);
    expect(resolved).toEqual({ command: "/usr/local/bin/claude", args: [] });
  });

  test("appends args in append mode", async () => {
    let calls = 0;
    const resolveDefault = () => {
      calls += 1;
      return "/usr/local/bin/claude";
    };

    const resolved = await resolveProviderCommandPrefix(
      {
        mode: "append",
        args: ["--chrome"],
      },
      resolveDefault,
    );

    expect(calls).toBe(1);
    expect(resolved).toEqual({
      command: "/usr/local/bin/claude",
      args: ["--chrome"],
    });
  });

  test("replaces command in replace mode without resolving default", async () => {
    let calls = 0;
    const resolveDefault = () => {
      calls += 1;
      return "/usr/local/bin/claude";
    };

    const resolved = await resolveProviderCommandPrefix(
      {
        mode: "replace",
        argv: ["docker", "run", "--rm", "my-wrapper"],
      },
      resolveDefault,
    );

    expect(calls).toBe(0);
    expect(resolved).toEqual({
      command: "docker",
      args: ["run", "--rm", "my-wrapper"],
    });
  });
});

describe("resolveProviderLaunch", () => {
  test("uses replace override as the spawned command", async () => {
    const binDir = makeTempDir();
    const shim = createExecutable(binDir, "custom-provider");

    const launch = await resolveProviderLaunch({
      runtimeSettings: { command: { mode: "replace", argv: [shim.command, "--wrapped"] } },
      defaultBinary: "provider",
    });

    expect(launch).toEqual({
      env: createProviderEnv(),
      command: shim.command,
      args: ["--wrapped"],
      source: "override",
    });
  });

  test("keeps an absolute replace override when the path exists", async () => {
    const binDir = makeTempDir();
    const shim = createExecutable(binDir, "custom-provider", "exit 42\n");

    const launch = await resolveProviderLaunch({
      runtimeSettings: { command: { mode: "replace", argv: [shim.path, "--wrapped"] } },
      defaultBinary: "provider",
    });

    expect(launch).toEqual({
      env: createProviderEnv(),
      command: shim.path,
      args: ["--wrapped"],
      source: "override",
    });
  });

  test("resolves append mode through the default binary", async () => {
    const binDir = makeTempDir();
    const binary = createExecutable(binDir, "default-provider");
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    const launch = await resolveProviderLaunch({
      runtimeSettings: { command: { mode: "append", args: ["--profile", "work"] } },
      defaultBinary: binary.command,
    });

    expect(launch).toEqual({
      env: createProviderEnv(),
      command: binary.command,
      args: ["--profile", "work"],
      source: "append",
    });
  });

  test("resolves the default binary when no override is configured", async () => {
    const binDir = makeTempDir();
    const binary = createExecutable(binDir, "default-provider");
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    const launch = await resolveProviderLaunch({
      defaultBinary: binary.command,
    });

    expect(launch).toEqual({
      env: createProviderEnv(),
      command: binary.command,
      args: [],
      source: "default",
    });
  });

  test("keeps the default command when the default binary is missing", async () => {
    process.env.PATH = makeTempDir();

    const launch = await resolveProviderLaunch({
      defaultBinary: "paseo-provider-missing",
    });

    expect(launch).toEqual({
      env: createProviderEnv(),
      command: "paseo-provider-missing",
      args: [],
      source: "default",
    });
  });
});

describe("checkProviderLaunchAvailable", () => {
  test.each([
    { lookup: "absolute", configured: true },
    { lookup: "PATH", configured: true },
    { lookup: "default", configured: true },
    { lookup: "absolute", configured: false },
    { lookup: "PATH", configured: false },
    { lookup: "default", configured: false },
  ])(
    "passes finalized provider environment to the $lookup probe (configured=$configured)",
    async ({ lookup, configured }) => {
      const dir = makeTempDir();
      const observed = path.join(dir, "probe.json");
      const script = path.join(dir, "probe.cjs");
      writeFileSync(
        script,
        `require("node:fs").writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
          args: process.argv.slice(2),
          mode: process.env.ELECTRON_RUN_AS_NODE ?? null,
          inherited: process.env.PASEO_NODE_ENV ?? null,
          parent: process.env.CLAUDECODE ?? null,
          ordinary: process.env.CUSTOM
        }));`,
      );
      const command = process.platform === "win32" ? "provider.cmd" : "provider";
      const executable = path.join(dir, command);
      writeFileSync(
        executable,
        process.platform === "win32"
          ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
          : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${script.replaceAll("'", "'\\''")}' "$@"\n`,
      );
      chmodSync(executable, 0o755);
      const env = createProviderEnv({
        baseEnv: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "inherited",
          PASEO_NODE_ENV: "production",
          CLAUDECODE: "1",
        },
        runtimeSettings: { env: configured ? { ELECTRON_RUN_AS_NODE: "1" } : {} },
        overlays: [{ CUSTOM: "session", PASEO_NODE_ENV: "development" }],
      });
      env.PATH = `${dir}${path.delimiter}${env.PATH ?? ""}`;
      const launch = await resolveProviderLaunch({
        runtimeSettings: {
          command:
            lookup === "default"
              ? undefined
              : { mode: "replace", argv: [lookup === "absolute" ? executable : command] },
        },
        defaultBinary: command,
      });

      await expect(checkProviderLaunchAvailable({ ...launch, env }, { command })).resolves.toEqual({
        available: true,
        resolvedPath: executable,
      });
      expect(JSON.parse(readFileSync(observed, "utf8"))).toEqual({
        args: ["--version"],
        mode: configured ? "1" : null,
        inherited: null,
        parent: null,
        ordinary: "session",
      });
      const changed = createProviderEnv({
        baseEnv: env,
        runtimeSettings: { env: configured ? {} : { ELECTRON_RUN_AS_NODE: "1" } },
      });
      await checkProviderLaunchAvailable({ ...launch, env: changed }, { command });
      expect(JSON.parse(readFileSync(observed, "utf8")).mode).toBe(configured ? null : "1");
    },
  );

  test("reports available with a resolved path", async () => {
    const binDir = makeTempDir();
    const binary = createExecutable(binDir, "default-provider");
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    const launch = await resolveProviderLaunch({
      defaultBinary: binary.command,
    });

    await expect(checkProviderLaunchAvailable(launch)).resolves.toEqual({
      available: true,
      resolvedPath: binary.path,
    });
  });

  test("reports missing override commands as unavailable", async () => {
    process.env.PATH = makeTempDir();
    const launch = await resolveProviderLaunch({
      runtimeSettings: { command: { mode: "replace", argv: ["paseo-provider-missing"] } },
      defaultBinary: "provider",
    });

    await expect(checkProviderLaunchAvailable(launch)).resolves.toEqual({
      available: false,
      resolvedPath: null,
    });
  });
});

describe("createProviderEnv", () => {
  test("passes configured runtime controls through command execution", async () => {
    const result = await execCommand(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify({ ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE ?? null, PASEO_NODE_ENV: process.env.PASEO_NODE_ENV ?? null }))",
      ],
      createProviderEnvSpec({
        baseEnv: { ELECTRON_RUN_AS_NODE: "inherited", PASEO_NODE_ENV: "production" },
        runtimeSettings: { env: { ELECTRON_RUN_AS_NODE: "1" } },
        overlays: [{ PASEO_NODE_ENV: "development" }],
      }),
    );

    expect(result).toEqual({
      stdout: '{"ELECTRON_RUN_AS_NODE":"1","PASEO_NODE_ENV":null}\n',
      stderr: "",
    });
  });

  test.each([
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_NO_ATTACH_CONSOLE",
    "PASEO_NODE_ENV",
    "PASEO_DESKTOP_MANAGED",
    "PASEO_SUPERVISED",
    "ESBUILD_BINARY_PATH",
  ])("preserves explicitly configured %s while scrubbing inherited and session controls", (key) => {
    const baseEnv = {
      PATH: "/usr/bin",
      ELECTRON_RUN_AS_NODE: "inherited",
      PASEO_NODE_ENV: "inherited",
      ESBUILD_BINARY_PATH: "/inherited/esbuild",
    };
    const overlays = [
      {
        [key]: "session",
        PASEO_SUPERVISED: "session",
        CUSTOM: "session",
        REMOVED: undefined,
      },
    ];
    const runtimeSettings = {
      env: { [key]: "configured", CUSTOM: "configured", REMOVED: "configured", CLAUDECODE: "1" },
    };

    expect(createProviderEnv({ baseEnv, runtimeSettings, overlays })).toEqual({
      PATH: "/usr/bin",
      NO_PROXY: "127.0.0.1,localhost,::1",
      CUSTOM: "session",
      [key]: "configured",
    });
    expect(createProviderEnv({ baseEnv, overlays })).toEqual({
      PATH: "/usr/bin",
      NO_PROXY: "127.0.0.1,localhost,::1",
      CUSTOM: "session",
    });
  });

  test("merges provider env overrides", () => {
    const base = {
      PATH: "/usr/bin",
      HOME: "/tmp",
    };
    const runtime: ProviderRuntimeSettings = {
      env: {
        HOME: "/custom/home",
        FOO: "bar",
      },
    };

    const env = createProviderEnv({ baseEnv: base, runtimeSettings: runtime });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/custom/home");
    expect(env.FOO).toBe("bar");
    expect(Object.keys(env).length).toBeGreaterThanOrEqual(3);
  });

  test("runtimeSettings env wins over base env", () => {
    const base = { PATH: "/usr/bin" };
    const runtime: ProviderRuntimeSettings = { env: { PATH: "/custom/path" } };

    const env = createProviderEnv({ baseEnv: base, runtimeSettings: runtime });

    expect(env.PATH).toBe("/custom/path");
  });

  test("strips parent Claude Code session env vars without removing SDK child flags", () => {
    const base = {
      PATH: "/usr/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      CLAUDE_CODE_SSE_PORT: "11803",
      CLAUDE_AGENT_SDK_VERSION: "0.2.71",
      CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: "true",
    };

    const env = createProviderEnv({ baseEnv: base });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(env.CLAUDE_CODE_SSE_PORT).toBeUndefined();
    expect(env.CLAUDE_AGENT_SDK_VERSION).toBeUndefined();
    expect(env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING).toBe("true");
  });

  test("adds loopback NO_PROXY entries when unset", () => {
    const env = createProviderEnv({
      baseEnv: {
        PATH: "/usr/bin",
        HTTP_PROXY: "http://proxy.corp:8080",
      },
    });

    expect(env.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    expect(env.no_proxy).toBeUndefined();
  });

  test("appends loopback entries to existing NO_PROXY without clobbering or duplicating", () => {
    const env = createProviderEnv({
      baseEnv: {
        PATH: "/usr/bin",
        NO_PROXY: "corp.internal, LOCALHOST, .example.com, [::1]",
      },
    });

    expect(env.NO_PROXY).toBe("corp.internal,LOCALHOST,.example.com,[::1],127.0.0.1");
    expect(env.no_proxy).toBeUndefined();
  });

  test("preserves existing no_proxy and updates both casings on POSIX when no_proxy is set", () => {
    const lowerOnly = createProviderEnv({
      baseEnv: {
        PATH: "/usr/bin",
        no_proxy: "corp.internal",
      },
    });

    expect(lowerOnly.no_proxy).toBe("corp.internal,127.0.0.1,localhost,::1");
    if (process.platform !== "win32") {
      expect(lowerOnly.NO_PROXY).toBe("corp.internal,127.0.0.1,localhost,::1");
    }

    const emptyLower = createProviderEnv({
      baseEnv: {
        PATH: "/usr/bin",
        no_proxy: "",
      },
    });

    expect(emptyLower.no_proxy).toBe("127.0.0.1,localhost,::1");
    if (process.platform !== "win32") {
      expect(emptyLower.NO_PROXY).toBe("127.0.0.1,localhost,::1");
    }

    if (process.platform !== "win32") {
      const both = createProviderEnv({
        baseEnv: {
          PATH: "/usr/bin",
          NO_PROXY: "upper.internal,127.0.0.1",
          no_proxy: "lower.internal",
        },
      });

      expect(both.NO_PROXY).toBe("upper.internal,127.0.0.1,localhost,::1");
      expect(both.no_proxy).toBe("lower.internal,127.0.0.1,localhost,::1");
    }
  });

  test("preserves wildcard NO_PROXY without appending redundant loopback entries", () => {
    const star = createProviderEnv({ baseEnv: { NO_PROXY: "*" } });
    expect(star.NO_PROXY).toBe("*");

    const listWithStar = createProviderEnv({ baseEnv: { NO_PROXY: "corp.internal,*" } });
    expect(listWithStar.NO_PROXY).toBe("corp.internal,*");
  });

  test("merges loopback NO_PROXY into runtimeSettings and overlay overrides", () => {
    const spec = createProviderEnvSpec({
      baseEnv: {
        NO_PROXY: "from-base.internal",
      },
      runtimeSettings: {
        env: {
          NO_PROXY: "from-runtime.internal",
        },
      },
    });

    expect(spec.env.NO_PROXY).toBe("from-runtime.internal,127.0.0.1,localhost,::1");
  });

  test("preserves Windows mixed-case No_Proxy without introducing duplicate keys", () => {
    const env = createProviderEnv({
      baseEnv: {
        PATH: "C:\\Windows",
        No_Proxy: "corp.internal",
      },
      platform: "win32",
    });

    expect(env.No_Proxy).toBe("corp.internal,127.0.0.1,localhost,::1");
    expect(Object.keys(env).filter((key) => key.toLowerCase() === "no_proxy")).toEqual([
      "No_Proxy",
    ]);
  });

  test("sanitizeProviderEnvOverlay avoids clobbering launch NO_PROXY unless overlay sets it", () => {
    const sparse = sanitizeProviderEnvOverlay({
      SESSION_TOKEN: "session",
      CLAUDECODE: "parent",
      PASEO_NODE_ENV: "development",
    });
    expect(sparse).toEqual({ SESSION_TOKEN: "session" });

    const withOverride = sanitizeProviderEnvOverlay({
      SESSION_TOKEN: "session",
      NO_PROXY: "custom.internal",
    });
    expect(withOverride).toEqual({
      SESSION_TOKEN: "session",
      NO_PROXY: "custom.internal,127.0.0.1,localhost,::1",
    });
  });
});

describe("ProviderOverrideSchema", () => {
  test("accepts built-in override fields", () => {
    const parsed = ProviderOverrideSchema.parse({
      command: ["custom-claude", "--json"],
      env: {
        FOO: "bar",
      },
      enabled: false,
      order: 2,
    });

    expect(parsed.command).toEqual(["custom-claude", "--json"]);
    expect(parsed.env?.FOO).toBe("bar");
    expect(parsed.enabled).toBe(false);
    expect(parsed.order).toBe(2);
  });

  test("accepts models with thinking options", () => {
    const parsed = ProviderOverrideSchema.parse({
      models: [
        {
          id: "zai-fast",
          label: "ZAI Fast",
          isDefault: true,
          thinkingOptions: [
            {
              id: "deep",
              label: "Deep",
              description: "Higher effort",
            },
          ],
        },
      ],
    });

    expect(parsed.models).toEqual([
      {
        id: "zai-fast",
        label: "ZAI Fast",
        isDefault: true,
        thinkingOptions: [
          {
            id: "deep",
            label: "Deep",
            description: "Higher effort",
          },
        ],
      },
    ]);
  });
});

describe("migrateProviderSettings", () => {
  const builtinProviderIds = ["claude", "codex", "copilot", "opencode", "pi", "omp"];

  test("passes through entries already in the new format", () => {
    const migrated = migrateProviderSettings(
      {
        zai: {
          extends: "claude",
          label: "ZAI",
          command: ["zai"],
          env: {
            ZAI_KEY: "secret",
          },
        },
      },
      builtinProviderIds,
    );

    expect(migrated).toEqual({
      zai: {
        extends: "claude",
        label: "ZAI",
        command: ["zai"],
        env: {
          ZAI_KEY: "secret",
        },
      },
    });
  });

  test("migrates mode replace to command argv", () => {
    const migrated = migrateProviderSettings(
      {
        claude: {
          command: {
            mode: "replace",
            argv: ["docker", "run", "--rm", "claude"],
          },
        },
      },
      builtinProviderIds,
    );

    expect(migrated).toEqual({
      claude: {
        command: ["docker", "run", "--rm", "claude"],
      },
    });
  });

  test("migrates mode default by dropping command", () => {
    const migrated = migrateProviderSettings(
      {
        codex: {
          command: {
            mode: "default",
          },
          env: {
            FOO: "bar",
          },
        },
      },
      builtinProviderIds,
    );

    expect(migrated).toEqual({
      codex: {
        env: {
          FOO: "bar",
        },
      },
    });
  });

  test("drops append mode entries because they cannot be auto-migrated", () => {
    const migrated = migrateProviderSettings(
      {
        claude: {
          command: {
            mode: "append",
            args: ["--debug"],
          },
          env: {
            FOO: "bar",
          },
        },
      },
      builtinProviderIds,
    );

    expect(migrated).toEqual({});
  });

  test("preserves legacy env while migrating old entries", () => {
    const migrated = migrateProviderSettings(
      {
        opencode: {
          command: {
            mode: "replace",
            argv: ["opencode"],
          },
          env: {
            PATH: "/custom/bin",
          },
        },
      },
      builtinProviderIds,
    );

    expect(migrated).toEqual({
      opencode: {
        command: ["opencode"],
        env: {
          PATH: "/custom/bin",
        },
      },
    });
  });
});

test("Windows executable search uses the last overlay regardless of key casing", () => {
  const env = createProviderEnv({
    platform: "win32",
    baseEnv: { Path: "base", PathExt: ".BAT" },
    runtimeSettings: { env: { PATH: "provider" } },
    overlays: [{ Path: "session", pathext: ".CMD" }],
  });
  expect(env.PATH).toBe("session");
  expect(env.PATHEXT).toBe(".CMD");
  expect(Object.keys(env).filter((key) => /^path(ext)?$/i.test(key))).toEqual(["PATH", "PATHEXT"]);
});

test("sparse Windows hook environment overrides the launch search path", () => {
  const launch = createProviderEnv({
    platform: "win32",
    baseEnv: { Path: "provider", PATHEXT: ".BAT" },
  });
  const hook = sanitizeProviderEnvOverlay({ Path: "hook", PathExt: ".CMD" }, "win32");
  expect(hook).toEqual({ PATH: "hook", PATHEXT: ".CMD" });
  expect({ ...launch, ...hook }).toMatchObject({ PATH: "hook", PATHEXT: ".CMD" });
});
