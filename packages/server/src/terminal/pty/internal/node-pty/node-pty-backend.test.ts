import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { isPlatform } from "../../../../test-utils/platform.js";
import { createTempDirSync, removeTempDir } from "../../../../test-utils/temp-dir.js";
import {
  createNodePtyBackend,
  type NodePtyHandle,
  type NodePtyModule,
  type NodePtySpawnOptions,
} from "./index.js";
import { assertPosixCommandExecutable, prepareNodePtySpawnCommand } from "./spawn-command.js";
import { ensureNodePtySpawnHelperExecutable } from "./spawn-helper.js";

const tempDirs: string[] = [];

function createManagedTempDir(prefix: string): string {
  const dir = createTempDirSync(prefix, { cleanup: "manual" });
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await removeTempDir(dir);
    }
  }
});

interface FakeNodePtyCall {
  file: string;
  args: string[] | string;
  options: NodePtySpawnOptions;
  kills: Array<string | undefined>;
  emitExit: (event: { exitCode: number; signal?: number }) => void;
  setInnerPid: (pid: number) => void;
  setPid: (pid: number) => void;
}

function createFakeNodePtyModule(initialPid = 1234): {
  module: NodePtyModule;
  calls: FakeNodePtyCall[];
} {
  const calls: FakeNodePtyCall[] = [];
  const module: NodePtyModule = {
    spawn(file, args, options) {
      let currentPid = initialPid;
      const agent: { innerPid?: number } = {};
      const kills: Array<string | undefined> = [];
      let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

      const record: FakeNodePtyCall = {
        file,
        args,
        options,
        kills,
        emitExit(event) {
          exitListener?.(event);
        },
        setInnerPid(pid) {
          agent.innerPid = pid;
        },
        setPid(pid) {
          currentPid = pid;
        },
      };
      calls.push(record);

      const handle: NodePtyHandle = {
        get pid() {
          return currentPid;
        },
        _agent: agent,
        onData() {},
        onExit(listener) {
          exitListener = listener;
        },
        write() {},
        resize() {},
        kill(signal) {
          kills.push(signal);
        },
      };
      return handle;
    },
  };
  return { module, calls };
}

describe("node-pty backend invariants", () => {
  it("always sets useConptyDll: true on Windows so node-pty never forks conpty_console_list_agent.js", () => {
    const fake = createFakeNodePtyModule(4242);
    const backend = createNodePtyBackend({
      platform: "win32",
      nodePty: fake.module,
      ensureSpawnHelper: () => {},
    });

    expect(backend.keepsOwnScreen).toBe(true);

    backend.spawn({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/c", "echo hi"],
      cwd: "C:\\temp",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      cols: 80,
      rows: 24,
      onOutput: () => {},
      onExit: () => {},
    });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].options.useConptyDll).toBe(true);
    expect(fake.calls[0].args).toEqual(["/c", "echo hi"]);
  });

  it("omits useConptyDll and sets keepsOwnScreen=false on POSIX", () => {
    const fake = createFakeNodePtyModule(5151);
    const backend = createNodePtyBackend({
      platform: "linux",
      nodePty: fake.module,
      checkPosixExecutable: () => {},
      ensureSpawnHelper: () => {},
    });

    expect(backend.keepsOwnScreen).toBe(false);

    backend.spawn({
      command: "/bin/sh",
      args: ["-c", "true"],
      cwd: "/tmp",
      env: {},
      cols: 80,
      rows: 24,
      onOutput: () => {},
      onExit: () => {},
    });

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].options.useConptyDll).toBeUndefined();
  });

  it("polls _agent.innerPid on Windows until a positive pid appears and never exposes 0", async () => {
    const fake = createFakeNodePtyModule(0);
    const backend = createNodePtyBackend({
      platform: "win32",
      nodePty: fake.module,
      ensureSpawnHelper: () => {},
      windowsStartPollMs: 5,
      windowsStartMaxPollMs: 2_000,
    });

    const pty = backend.spawn({
      command: "C:\\tools\\node.exe",
      args: [],
      cwd: "C:\\temp",
      env: {},
      cols: 80,
      rows: 24,
      onOutput: () => {},
      onExit: () => {},
    });

    expect(pty.pid).toBeNull();
    setTimeout(() => {
      fake.calls[0].setInnerPid(9876);
    }, 15);

    await pty.started;
    expect(pty.pid).toBe(9876);
  });

  it("settles started with pid=null when Windows startup polling reaches its bounded cutoff", async () => {
    const fake = createFakeNodePtyModule(0);
    const backend = createNodePtyBackend({
      platform: "win32",
      nodePty: fake.module,
      ensureSpawnHelper: () => {},
      windowsStartPollMs: 5,
      windowsStartMaxPollMs: 25,
    });

    const pty = backend.spawn({
      command: "C:\\tools\\node.exe",
      args: [],
      cwd: "C:\\temp",
      env: {},
      cols: 80,
      rows: 24,
      onOutput: () => {},
      onExit: () => {},
    });

    expect(pty.pid).toBeNull();
    await pty.started;
    expect(pty.pid).toBeNull();
  });

  it("runs Windows tree-kill before console close, and POSIX single-pid SIGKILL without tree-kill", async () => {
    const winFake = createFakeNodePtyModule(1111);
    const winOrder: string[] = [];
    const winBackend = createNodePtyBackend({
      platform: "win32",
      nodePty: winFake.module,
      ensureSpawnHelper: () => {},
      signalTree: async (target, signal) => {
        winOrder.push(`tree:${target.pid}:${signal}`);
      },
    });
    const winPty = winBackend.spawn({
      command: "C:\\tools\\node.exe",
      args: [],
      cwd: "C:\\temp",
      env: {},
      cols: 80,
      rows: 24,
      onOutput: () => {},
      onExit: () => {},
    });
    await winPty.close({ gracefulTimeoutMs: 10, forceTimeoutMs: 10 });
    expect(winOrder[0]).toBe("tree:1111:SIGKILL");
    expect(winFake.calls[0].kills).toEqual([undefined]);

    const posixFake = createFakeNodePtyModule(2222);
    let posixTreeCalled = false;
    const posixBackend = createNodePtyBackend({
      platform: "linux",
      nodePty: posixFake.module,
      checkPosixExecutable: () => {},
      ensureSpawnHelper: () => {},
      signalTree: async () => {
        posixTreeCalled = true;
      },
    });
    const posixPty = posixBackend.spawn({
      command: "/bin/sh",
      args: [],
      cwd: "/tmp",
      env: {},
      cols: 80,
      rows: 24,
      onOutput: () => {},
      onExit: () => {},
    });
    await posixPty.close({ gracefulTimeoutMs: 10, forceTimeoutMs: 10 });
    expect(posixTreeCalled).toBe(false);
    expect(posixFake.calls[0].kills).toEqual([undefined, "SIGKILL"]);
  });

  it("checks macOS spawn-helper permissions once per backend instance, not globally", () => {
    const fake = createFakeNodePtyModule(1234);
    let firstCount = 0;
    let secondCount = 0;

    const first = createNodePtyBackend({
      platform: "darwin",
      nodePty: fake.module,
      checkPosixExecutable: () => {},
      ensureSpawnHelper: () => {
        firstCount += 1;
      },
    });
    const second = createNodePtyBackend({
      platform: "darwin",
      nodePty: fake.module,
      checkPosixExecutable: () => {},
      ensureSpawnHelper: () => {
        secondCount += 1;
      },
    });

    const req = {
      command: "/bin/sh",
      args: [] as const,
      cwd: "/tmp",
      env: {},
      cols: 80,
      rows: 24,
      onOutput: () => {},
      onExit: () => {},
    };
    first.spawn(req);
    first.spawn(req);
    second.spawn(req);

    expect(firstCount).toBe(1);
    expect(secondCount).toBe(1);
  });

  // macOS-only: node-pty ships the spawn-helper prebuild only for darwin.
  it.runIf(isPlatform("darwin"))("ensures darwin prebuild spawn-helper is executable", () => {
    const packageRoot = createManagedTempDir("pty-node-pty-helper-");
    const prebuildDir = join(packageRoot, "prebuilds", `darwin-${process.arch}`);
    mkdirSync(prebuildDir, { recursive: true });
    const helperPath = join(prebuildDir, "spawn-helper");
    writeFileSync(helperPath, "#!/bin/sh\necho helper\n");
    chmodSync(helperPath, 0o644);

    ensureNodePtySpawnHelperExecutable({
      packageRoot,
      platform: "darwin",
    });

    expect(statSync(helperPath).mode & 0o111).toBe(0o111);
  });
});

describe("prepareNodePtySpawnCommand", () => {
  it("routes .cmd scripts through cmd.exe with metacharacter escaping on Windows", () => {
    const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };

    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\npm\\claude.cmd",
        args: ["--foo"],
        env,
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd --foo"',
    });
    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\npm\\claude.cmd",
        args: ["a & b | c"],
        env,
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd ^"a^ ^&^ b^ ^|^ c^""',
    });
    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\npm\\claude.cmd",
        args: ["100% done %PATH%"],
        env,
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd ^"100^%^ done^ ^%PATH^%^""',
    });
    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\npm\\claude.cmd",
        args: ["a^b"],
        env,
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd ^"a^^b^""',
    });
    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\npm\\claude.cmd",
        args: ['say "hello" now'],
        env,
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd ^^^"say^^^ \\^^^"hello\\^^^"^^^ now^^^""',
    });
    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\npm\\claude.cmd",
        args: ["line one\r\nline two"],
        env,
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd ^"line^ one^ line^ two^""',
    });
    const complexPrompt = 'multi\nline "quoted \\path\\" & piped | percent %VAR% ^caret';
    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\npm\\claude.cmd",
        args: [complexPrompt],
        env,
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd ^^^"multi^^^ line^^^ \\^^^"quoted^^^ \\path\\\\\\^^^"^^^ ^^^&^^^ piped^^^ ^^^|^^^ percent^^^ ^^^%VAR^^^%^^^ ^^^^caret^^^""',
    });
  });

  it("passes non-.cmd Windows executables and all POSIX commands as argv arrays", () => {
    expect(
      prepareNodePtySpawnCommand({
        command: "C:\\tools\\claude.exe",
        args: ["--foo"],
        env: {},
        platform: "win32",
      }),
    ).toEqual({
      command: "C:\\tools\\claude.exe",
      args: ["--foo"],
    });
    const nastyPrompt = 'fix\n`git commit -m "wip"` & $HOME';
    expect(
      prepareNodePtySpawnCommand({
        command: "claude",
        args: [nastyPrompt],
        env: {},
        platform: "linux",
      }),
    ).toEqual({
      command: "claude",
      args: [nastyPrompt],
    });
    expect(
      prepareNodePtySpawnCommand({
        command: "claude",
        args: [nastyPrompt],
        env: {},
        platform: "darwin",
      }),
    ).toEqual({
      command: "claude",
      args: [nastyPrompt],
    });
  });
});

describe.runIf(isPlatform("linux", "darwin"))("assertPosixCommandExecutable", () => {
  it("throws ENOENT for missing commands and untrimmed names", () => {
    const dir = createManagedTempDir("pty-posix-enoent-");
    expect(() =>
      assertPosixCommandExecutable({
        command: "paseo-missing-tool",
        cwd: dir,
        env: { PATH: "/paseo-empty" },
      }),
    ).toThrow(/ENOENT/);
    expect(() =>
      assertPosixCommandExecutable({
        command: " node ",
        cwd: dir,
        env: { PATH: process.env.PATH ?? "" },
      }),
    ).toThrow(/ENOENT/);
  });

  it("throws ENOENT synchronously from spawn() on POSIX when the executable is missing", () => {
    const dir = createManagedTempDir("pty-posix-spawn-enoent-");
    const backend = createNodePtyBackend();
    let caught: unknown = null;
    try {
      backend.spawn({
        command: "paseo-missing-tool-direct-spawn",
        args: [],
        cwd: dir,
        env: { PATH: "/paseo-empty" },
        cols: 80,
        rows: 24,
        onOutput: () => {},
        onExit: () => {},
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as NodeJS.ErrnoException).code).toBe("ENOENT");
  });

  it("resolves relative paths, relative PATH entries, and empty POSIX PATH entries against cwd", () => {
    const dir = createManagedTempDir("pty-posix-rel-");
    mkdirSync(join(dir, "bin"));
    const nestedScript = join(dir, "bin", "tool");
    writeFileSync(nestedScript, "#!/bin/sh\nexit 0\n");
    chmodSync(nestedScript, 0o755);
    const cwdScript = join(dir, "cwd-tool");
    writeFileSync(cwdScript, "#!/bin/sh\nexit 0\n");
    chmodSync(cwdScript, 0o755);

    expect(() =>
      assertPosixCommandExecutable({ command: "./bin/tool", cwd: dir, env: {} }),
    ).not.toThrow();
    expect(() =>
      assertPosixCommandExecutable({
        command: "tool",
        cwd: dir,
        env: { PATH: `bin${delimiter}/usr/bin` },
      }),
    ).not.toThrow();
    expect(() =>
      assertPosixCommandExecutable({
        command: "cwd-tool",
        cwd: dir,
        env: { PATH: `${delimiter}/usr/bin` },
      }),
    ).not.toThrow();
    expect(() =>
      assertPosixCommandExecutable({ command: "cwd-tool", cwd: dir, env: { PATH: "" } }),
    ).not.toThrow();
    // POSIX PATH lookup is case-sensitive: a lowercase/mixed-case `Path` must not shadow `PATH`.
    expect(() =>
      assertPosixCommandExecutable({
        command: "cwd-tool",
        cwd: dir,
        env: { Path: "", PATH: "/paseo-empty" },
      }),
    ).toThrow(/ENOENT/);
  });
});

describe.runIf(isPlatform("win32"))(".cmd shim argv round-trip through node-pty backend", () => {
  const argvMarker = "__PASEO_ARGV__";

  function writeArgvEchoShim(): { dir: string; cmdPath: string } {
    const dir = createManagedTempDir("pty-cmd-shim-");
    const cmdPath = join(dir, "echoargv.cmd");
    const scriptPath = join(dir, "echoargv.js");
    writeFileSync(
      scriptPath,
      `process.stdout.write(${JSON.stringify(argvMarker)} + JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
    );
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return { dir, cmdPath };
  }

  async function roundTrip(promptArg: string): Promise<string[]> {
    const { dir, cmdPath } = writeArgvEchoShim();
    const backend = createNodePtyBackend();
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    let output = "";
    const exited = new Promise<number | null>((resolve) => {
      let handle!: ReturnType<typeof backend.spawn>;
      handle = backend.spawn({
        command: cmdPath,
        args: [promptArg],
        cwd: dir,
        env,
        cols: 500,
        rows: 30,
        onOutput(chunk) {
          output += chunk;
          if (chunk.includes("\x1b[c") || chunk.includes("\x1b[0c")) {
            handle.write("\x1b[?1;2c");
          }
        },
        onExit(exit) {
          resolve(exit.exitCode);
        },
      });
    });

    const exitCode = await exited;
    expect(exitCode, `cmd.exe fixture exited ${exitCode}: ${output}`).toBe(0);
    const cleanOutput = stripVTControlCharacters(output);
    const markerIndex = cleanOutput.lastIndexOf(argvMarker);
    if (markerIndex === -1) {
      throw new Error(`expected argv marker, got ${output}`);
    }
    const argvJson = cleanOutput.slice(markerIndex + argvMarker.length).split(/\r?\n/, 1)[0];
    const argv: unknown = JSON.parse(argvJson);
    if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string")) {
      throw new Error(`expected string argv, got ${output}`);
    }
    return argv;
  }

  it("passes cmd.exe metacharacters through as literal text", async () => {
    expect(await roundTrip("a & b | c")).toEqual(["a & b | c"]);
    expect(await roundTrip("100% done %PATH%")).toEqual(["100% done %PATH%"]);
    expect(await roundTrip("a^b")).toEqual(["a^b"]);
    expect(await roundTrip('say "hi"')).toEqual(['say "hi"']);
    expect(await roundTrip("c:\\path\\to\\thing")).toEqual(["c:\\path\\to\\thing"]);
  });

  it("does not let a metacharacter start a second command", async () => {
    expect(await roundTrip("safe & echo pwned")).toEqual(["safe & echo pwned"]);
  });

  it("normalizes newlines to spaces rather than splitting the command", async () => {
    expect(await roundTrip("first\nsecond")).toEqual(["first second"]);
  });
});
