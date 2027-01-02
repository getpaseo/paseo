import { ChildProcess } from "node:child_process";
import { setProcessSpawnBackend } from "./process-internal/process-backend.js";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { execCommand, spawnProcess, terminateProcess } from "./index.js";
import {
  type SpawnProcessOptions,
  resolveSpawnInvocation,
  terminateProcessWith,
  withWindowsChildEnv,
} from "./process.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  );
});

async function writeArgumentReader(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "plugin process arguments "));
  roots.push(root);
  const script = path.join(root, "read arguments.mjs");
  await writeFile(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
  return script;
}

const argumentsToPreserve = [
  "argument with spaces",
  "--format=%(refname)%09%(committerdate:unix)",
  "100%",
  "feature&bugfix",
  "feature|bugfix",
  "feature^bugfix",
];

// A real child checks quoting through the public process capabilities. On Windows the bare name
// resolves on PATH to node.exe, which starts directly.
test("execCommand delivers shell arguments to the real child unchanged", async () => {
  const script = await writeArgumentReader();
  const { stdout } = await execCommand("node", [script, ...argumentsToPreserve]);
  expect(JSON.parse(stdout)).toEqual(argumentsToPreserve);
});

test("spawnProcess delivers shell arguments to the real child unchanged", async () => {
  const script = await writeArgumentReader();
  const child = spawnProcess("node", [script, ...argumentsToPreserve], { stdio: "pipe" });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Argument reader exited with ${code}`));
    });
  });
  expect(JSON.parse(stdout)).toEqual(argumentsToPreserve);
});

// A Windows environment with an empty PATH, so a bare name is never found on the test host.
const windowsEnv = { ComSpec: "C:\\Windows\\System32\\cmd.exe", PATH: "" };

function onWindows(command: string, args: string[], shell?: boolean | string) {
  return resolveSpawnInvocation(command, args, shell, "win32", windowsEnv);
}

// A launch wrap prepends a Windows script wrapper to the provider launch; spawnProcess starts it as
// one verbatim cmd.exe line.
test("a Windows script launch wrap starts as one verbatim cmd.exe line", () => {
  const wrapped = [
    "C:\\Program Files\\Sandbox\\run.cmd",
    "--profile",
    "work profile",
    "",
    "C:\\tools\\agy.cmd",
    "acp",
  ];
  expect(onWindows(wrapped[0]!, wrapped.slice(1))).toEqual({
    command: "C:\\Windows\\System32\\cmd.exe",
    args: [
      "/d",
      "/s",
      "/c",
      '""C:\\Program Files\\Sandbox\\run.cmd" --profile ^"work^ profile^" ^"^" C:\\tools\\agy.cmd acp"',
    ],
    shell: false,
    windowsVerbatimArguments: true,
  });
  expect(resolveSpawnInvocation(wrapped[0]!, wrapped.slice(1), undefined, "linux")).toEqual({
    command: wrapped[0],
    args: wrapped.slice(1),
    shell: false,
  });
});

// cmd.exe ends a command at a line break, and the text after it would run as a second command.
test("a Windows cmd.exe launch refuses an argument with a line break before it starts", () => {
  for (const argument of ["line one\nline two", "line one\r\n& calc"]) {
    expect(() => onWindows("C:\\Sandbox\\run.cmd", ["--", argument])).toThrow(
      "cmd.exe cannot pass an argument with a line break to C:\\Sandbox\\run.cmd",
    );
    expect(() => onWindows("echo", [argument])).toThrow(
      "cmd.exe cannot pass an argument with a line break to echo",
    );
  }
  expect(onWindows("C:\\tools\\node.exe", ["a\nb"]).args).toEqual(["a\nb"]);
  expect(resolveSpawnInvocation("/usr/bin/sandbox", ["a\nb"], undefined, "linux").args).toEqual([
    "a\nb",
  ]);
});

// Only cmd.exe reads cmd.exe quoting. A shell the caller names parses the line by its own rules.
test("a Windows launch quotes for cmd.exe only when cmd.exe parses the command line", () => {
  // `shell: true` runs the child's ComSpec; a cmd.exe the caller names runs as named.
  for (const [shell, cmd] of [
    [true, windowsEnv.ComSpec],
    ["cmd.exe", "cmd.exe"],
    ["D:\\Tools\\CMD.EXE", "D:\\Tools\\CMD.EXE"],
  ] as const) {
    expect(onWindows("echo", ["hello", "a & b"], shell)).toEqual({
      command: cmd,
      args: ["/d", "/s", "/c", '"echo hello ^"a^ ^&^ b^""'],
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  for (const shell of ["bash.exe", "C:\\Program Files\\Git\\bin\\bash.exe", "pwsh"]) {
    expect(onWindows("echo", ["'a & b'", "line\nbreak"], shell)).toEqual({
      command: "echo",
      args: ["'a & b'", "line\nbreak"],
      shell,
    });
  }
  // An explicit path starts directly.
  expect(onWindows("C:\\tools\\node.exe", ["a & b"])).toEqual({
    command: "C:\\tools\\node.exe",
    args: ["a & b"],
    shell: false,
  });
});

test("Windows bare commands resolve on PATH regardless of shell and reject unfound non-builtins", async () => {
  const pathDir = await mkdtemp(path.join(os.tmpdir(), "plugin-path-dir-"));
  const cwdDir = await mkdtemp(path.join(os.tmpdir(), "plugin-cwd-dir-"));
  roots.push(pathDir, cwdDir);

  await writeFile(path.join(pathDir, "git.EXE"), "");
  await writeFile(path.join(pathDir, "tool.CMD"), "");
  await writeFile(path.join(cwdDir, "git.EXE"), "");
  await writeFile(path.join(cwdDir, "git.COM"), "");

  const env = { ...windowsEnv, PATH: pathDir };

  // `shell: false`, `shell: undefined`, and `shell: true` all resolve bare names via PATH.
  expect(resolveSpawnInvocation("git", ["status"], false, "win32", env)).toEqual({
    command: path.join(pathDir, "git.EXE"),
    args: ["status"],
    shell: false,
  });
  expect(resolveSpawnInvocation("git", ["status"], undefined, "win32", env)).toEqual({
    command: path.join(pathDir, "git.EXE"),
    args: ["status"],
    shell: false,
  });
  expect(resolveSpawnInvocation("git", ["status"], true, "win32", env)).toEqual({
    command: windowsEnv.ComSpec,
    args: ["/d", "/s", "/c", `"${path.join(pathDir, "git.EXE")} status"`],
    shell: false,
    windowsVerbatimArguments: true,
  });

  // `.cmd` scripts found on PATH run through cmd.exe even when `shell: false`.
  expect(resolveSpawnInvocation("tool", ["a & b"], false, "win32", env)).toEqual({
    command: windowsEnv.ComSpec,
    args: ["/d", "/s", "/c", `"${path.join(pathDir, "tool.CMD")} ^"a^ ^&^ b^""`],
    shell: false,
    windowsVerbatimArguments: true,
  });
  expect(resolveSpawnInvocation("tool", ["a & b"], undefined, "win32", env)).toEqual({
    command: windowsEnv.ComSpec,
    args: ["/d", "/s", "/c", `"${path.join(pathDir, "tool.CMD")} ^"a^ ^&^ b^""`],
    shell: false,
    windowsVerbatimArguments: true,
  });

  // Unfound non-builtins never fall back to cmd.exe or pass bare names through, even if present in cwd.
  const previousCwd = process.cwd();
  process.chdir(cwdDir);
  try {
    for (const shell of [false, undefined, true, "cmd.exe"] as const) {
      expect(() => resolveSpawnInvocation("git", ["status"], shell, "win32", windowsEnv)).toThrow(
        expect.objectContaining({ code: "ENOENT" }),
      );
      expect(() =>
        resolveSpawnInvocation("missing", ["a & b"], shell, "win32", windowsEnv),
      ).toThrow(expect.objectContaining({ code: "ENOENT" }));
    }
  } finally {
    process.chdir(previousCwd);
  }

  // Real cmd.exe builtins work when shell is allowed, and fail with ENOENT when shell is false.
  for (const builtin of ["dir", "echo", "set", "echo."]) {
    expect(resolveSpawnInvocation(builtin, [], undefined, "win32", windowsEnv)).toEqual({
      command: windowsEnv.ComSpec,
      args: ["/d", "/s", "/c", `"${builtin}"`],
      shell: false,
      windowsVerbatimArguments: true,
    });
    expect(resolveSpawnInvocation(builtin, [], true, "win32", windowsEnv)).toEqual({
      command: windowsEnv.ComSpec,
      args: ["/d", "/s", "/c", `"${builtin}"`],
      shell: false,
      windowsVerbatimArguments: true,
    });
    expect(() => resolveSpawnInvocation(builtin, [], false, "win32", windowsEnv)).toThrow(
      expect.objectContaining({ code: "ENOENT" }),
    );
  }
});

test("Windows command resolution cache returns cached path and respects PATH and PATHEXT changes", async () => {
  const dirA = await mkdtemp(path.join(os.tmpdir(), "plugin-cache-a-"));
  const dirB = await mkdtemp(path.join(os.tmpdir(), "plugin-cache-b-"));
  roots.push(dirA, dirB);

  const exeInA = path.join(dirA, "cached-tool.EXE");
  const cmdInA = path.join(dirA, "cached-tool.CMD");
  const exeInB = path.join(dirB, "cached-tool.EXE");
  await writeFile(exeInB, "");

  const envAB = { ComSpec: windowsEnv.ComSpec, Path: `${dirA};${dirB}`, PathExt: ".EXE;.CMD" };
  expect(resolveSpawnInvocation("cached-tool", [], false, "win32", envAB)).toEqual({
    command: exeInB,
    args: [],
    shell: false,
  });

  // Deleting the cached file and adding one earlier on PATH still returns the cached path without sync FS I/O.
  await rm(exeInB);
  await writeFile(exeInA, "");
  expect(resolveSpawnInvocation("cached-tool", [], false, "win32", envAB)).toEqual({
    command: exeInB,
    args: [],
    shell: false,
  });

  // Changing PATHEXT uses a distinct cache entry for the new extension order.
  await writeFile(cmdInA, "");
  const envACmdFirst = {
    ComSpec: windowsEnv.ComSpec,
    Path: `${dirA};${dirB}`,
    PathExt: ".CMD;.EXE",
  };
  expect(resolveSpawnInvocation("cached-tool", [], false, "win32", envACmdFirst)).toEqual({
    command: windowsEnv.ComSpec,
    args: ["/d", "/s", "/c", `"${cmdInA}"`],
    shell: false,
    windowsVerbatimArguments: true,
  });

  // Changing PATH resolves against the new PATH.
  await writeFile(exeInB, "");
  const envBOnly = { ComSpec: windowsEnv.ComSpec, PATH: dirB, PATHEXT: ".EXE" };
  expect(resolveSpawnInvocation("cached-tool", [], false, "win32", envBOnly)).toEqual({
    command: exeInB,
    args: [],
    shell: false,
  });
});

test.runIf(process.platform === "win32")(
  "execCommand evicts a deleted cached executable on ENOENT and falls back to PATH",
  async () => {
    const dirA = await mkdtemp(path.join(os.tmpdir(), "plugin-cache-recover-a-"));
    const dirB = await mkdtemp(path.join(os.tmpdir(), "plugin-cache-recover-b-"));
    roots.push(dirA, dirB);

    const script = await writeArgumentReader();
    const exeInA = path.join(dirA, "paseo-recover.exe");
    const exeInB = path.join(dirB, "paseo-recover.exe");
    await copyFile(process.execPath, exeInA);
    await copyFile(process.execPath, exeInB);

    const inherited = Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path");
    const env = {
      ...Object.fromEntries(inherited),
      PATH: `${dirB};${dirA}`,
    };
    const first = await execCommand("paseo-recover", [script, "ok"], { env, shell: false });
    expect(JSON.parse(first.stdout)).toEqual(["ok"]);

    await rm(exeInB, { maxRetries: 10, retryDelay: 100 });
    const recovered = await execCommand("paseo-recover", [script, "recovered"], {
      env,
      shell: false,
    });
    expect(JSON.parse(recovered.stdout)).toEqual(["recovered"]);
  },
);

test("withWindowsChildEnv sets NoDefaultCurrentDirectoryInExePath=1 on win32 unless provided", () => {
  expect(withWindowsChildEnv({ PATH: "C:\\Windows" }, "win32")).toEqual({
    PATH: "C:\\Windows",
    NoDefaultCurrentDirectoryInExePath: "1",
  });
  expect(
    withWindowsChildEnv({ PATH: "C:\\Windows", NoDefaultCurrentDirectoryInExePath: "0" }, "win32"),
  ).toEqual({
    PATH: "C:\\Windows",
    NoDefaultCurrentDirectoryInExePath: "0",
  });
  expect(
    withWindowsChildEnv({ PATH: "C:\\Windows", nodefaultcurrentdirectoryinexepath: "0" }, "win32"),
  ).toEqual({
    PATH: "C:\\Windows",
    nodefaultcurrentdirectoryinexepath: "0",
  });
  expect(withWindowsChildEnv({ PATH: "/usr/bin" }, "linux")).toEqual({
    PATH: "/usr/bin",
  });
});

test.runIf(process.platform === "win32")(
  "execCommand and spawnProcess never execute git.exe or git.com from child cwd",
  async () => {
    const cwdDir = await mkdtemp(path.join(os.tmpdir(), "plugin-win-cwd-"));
    roots.push(cwdDir);
    const marker = path.join(cwdDir, "cwd-executed.txt");
    const batPayload = `@echo off\r\necho executed > "${marker}"\r\n`;
    await writeFile(path.join(cwdDir, "git.cmd"), batPayload);
    await writeFile(path.join(cwdDir, "git.exe"), "not-a-valid-pe");
    await writeFile(path.join(cwdDir, "git.com"), "not-a-valid-com");

    const inherited = Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path");
    const emptyPathEnv = { ...Object.fromEntries(inherited), PATH: "" };
    await expect(
      execCommand("git", ["--version"], { cwd: cwdDir, env: emptyPathEnv, shell: false }),
    ).rejects.toMatchObject({ code: "ENOENT" });

    const child = spawnProcess("git", ["--version"], {
      cwd: cwdDir,
      env: emptyPathEnv,
      shell: false,
      stdio: "pipe",
    });
    const spawnErr = await new Promise<NodeJS.ErrnoException>((resolve) => {
      child.once("error", resolve);
    });
    expect(spawnErr.code).toBe("ENOENT");
  },
);

// Real Git Bash on Windows: the arguments reach Bash as given, without cmd.exe escapes.
test.runIf(process.platform === "win32")(
  "execCommand passes arguments as given to a Windows shell other than cmd.exe",
  async () => {
    const bash = path.join(
      process.env.ProgramFiles ?? "C:\\Program Files",
      "Git",
      "bin",
      "bash.exe",
    );
    const { stdout } = await execCommand("printf", ["'%s|'", "hello", "'a & b'"], {
      shell: bash,
    });
    expect(stdout).toBe("hello|a & b|");
  },
  15_000,
);

// A launch wrap starts its executable with the command and its arguments after the wrap's own.
// The caller's shell choice belongs to the unwrapped command, so a wrap ignores it.
test("spawnProcess starts a wrap's executable with the command after the wrap arguments", async () => {
  const launcher = await writeArgumentReader();
  const child = spawnProcess("harness", ["--flag", ...argumentsToPreserve], {
    wrap: [process.execPath, launcher, "--sandbox profile"],
    shell: true,
    stdio: "pipe",
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Launcher exited with ${code}`));
    });
  });
  expect(JSON.parse(stdout)).toEqual([
    "--sandbox profile",
    "harness",
    "--flag",
    ...argumentsToPreserve,
  ]);
});

// Arguments that cmd.exe reads as syntax unless they are escaped for it. A `.cmd` launcher reads
// its arguments a second time when it forwards them with `%*`.
const commandScriptArguments = [
  ...argumentsToPreserve,
  'say "hi"',
  '"quoted"',
  "",
  "a & b",
  "(parenthesized) arg",
  "100% done",
  "%PATH%",
  "!bang!",
  "C:\\path with space\\",
  'mixed "a & b" quote',
  "--profile=restricted",
  "a,b;c",
  // cmd.exe expands a set variable inside a quoted region, so this checks that none opens.
  "value with %PATH% inside",
  'quote "then %PATH%" & more',
];

async function writeCommandScriptLauncher(): Promise<string> {
  const reader = await writeArgumentReader();
  const directory = await mkdtemp(path.join(os.tmpdir(), "plugin wrap (x86) & launcher "));
  roots.push(directory);
  const launcher = path.join(directory, "sandbox run.cmd");
  await writeFile(launcher, `@"${process.execPath}" "${reader}" %*\r\n`);
  return launcher;
}

async function readStdout(child: ReturnType<typeof spawnProcess>): Promise<string> {
  let stdout = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Child exited with ${code}`));
    });
  });
  return stdout;
}

// Real cmd.exe: a `.cmd` launch wrap in a directory with spaces and cmd.exe syntax forwards the
// harness command and every argument to the program it starts, unchanged.
test.runIf(process.platform === "win32")(
  "a .cmd launch wrap forwards the command and its arguments unchanged on Windows",
  async () => {
    const launcher = await writeCommandScriptLauncher();
    const child = spawnProcess("harness", commandScriptArguments, {
      wrap: [launcher, "--sandbox profile", 'say "hi"', ""],
      stdio: "pipe",
    });
    expect(JSON.parse(await readStdout(child))).toEqual([
      "--sandbox profile",
      'say "hi"',
      "",
      "harness",
      ...commandScriptArguments,
    ]);
  },
);

test.runIf(process.platform === "win32")(
  "execCommand runs a .cmd script with its arguments unchanged on Windows",
  async () => {
    const launcher = await writeCommandScriptLauncher();
    const { stdout } = await execCommand(launcher, commandScriptArguments);
    expect(JSON.parse(stdout)).toEqual(commandScriptArguments);
  },
);

// Real cmd.exe: a script that reads `%~1` gets each argument as given, without escapes.
test.runIf(process.platform === "win32")(
  "a .cmd script that reads its arguments one by one gets each one as given on Windows",
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "plugin script reader "));
    roots.push(directory);
    const script = path.join(directory, "read.cmd");
    // `set /p` without input exits 1, so the script exits 0 on its own.
    await writeFile(
      script,
      '@echo off\r\n<nul set /p "=%~1|%~2|%~3|%~4|%~5|%~6|%~7|%~8|%~9"\r\nexit /b 0\r\n',
    );
    const { stdout } = await execCommand(script, [
      "plain",
      "with space",
      "feature&bugfix",
      "100%",
      "--profile=restricted",
      "a,b",
      "a;b",
      "value with %PATH% inside",
      "",
    ]);
    expect(stdout).toBe(
      "plain|with space|feature&bugfix|100%|--profile=restricted|a,b|a;b|value with %PATH% inside|",
    );
  },
);

// Real cmd.exe: a bare name is found on PATH like cmd.exe finds it. A `.cmd` shim that forwards
// `%*`, as npm writes them, passes every argument on unchanged; a program starts directly.
test.runIf(process.platform === "win32")(
  "a bare command name found on PATH gets its arguments unchanged on Windows",
  async () => {
    const reader = await writeArgumentReader();
    const directory = await mkdtemp(path.join(os.tmpdir(), "plugin bare shim "));
    roots.push(directory);
    await writeFile(
      path.join(directory, "paseo-forward.cmd"),
      `@"${process.execPath}" "${reader}" %*\r\n`,
    );
    // Windows env names ignore case, so drop the inherited `Path` before setting the new one.
    const inherited = Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path");
    const env = {
      ...Object.fromEntries(inherited),
      PATH: `${directory};${process.env.PATH ?? ""}`,
    };
    const shim = await execCommand("paseo-forward", commandScriptArguments, { env });
    expect(JSON.parse(shim.stdout)).toEqual(commandScriptArguments);
    const program = await execCommand("node", [reader, ...commandScriptArguments], { env });
    expect(JSON.parse(program.stdout)).toEqual(commandScriptArguments);
  },
);

// Real cmd.exe: a caller that formats its own cmd.exe line asks Node to pass it verbatim.
test.runIf(process.platform === "win32")(
  "spawnProcess passes a caller's verbatim cmd.exe line unchanged on Windows",
  async () => {
    const reader = await writeArgumentReader();
    const child = spawnProcess(
      process.env.ComSpec ?? "cmd.exe",
      ["/d", "/s", "/c", `""${process.execPath}" "${reader}" "a b" c"`],
      { shell: false, windowsVerbatimArguments: true, stdio: "pipe" },
    );
    expect(JSON.parse(await readStdout(child))).toEqual(["a b", "c"]);
  },
);

test("Windows taskkill retries a partial-tree race until the tree is gone", async () => {
  const calls: unknown[] = [];
  const child = {
    pid: 123,
    exitCode: null,
    signalCode: null,
    kill: () => {
      throw new Error("must not kill launcher");
    },
  };
  const exec: typeof execCommand = async (command, args, options) => {
    calls.push([command, args, options]);
    throw Object.assign(new Error("taskkill failed"), { code: calls.length === 1 ? 1 : 128 });
  };
  await expect(
    terminateProcessWith(child, "SIGTERM", { platform: "win32", exec }),
  ).resolves.toBeUndefined();
  expect(calls).toEqual(
    Array(2).fill(["taskkill.exe", ["/PID", "123", "/T", "/F"], { shell: false, timeout: 5000 }]),
  );
});

test("Windows taskkill timeout and persistent failures do not kill only the launcher", async () => {
  for (const [code, killed] of [
    [1, false],
    ["ETIMEDOUT", true],
    [1, true],
  ] as const) {
    let attempts = 0;
    let kills = 0;
    const child = {
      pid: 123,
      exitCode: null,
      signalCode: null,
      kill: () => {
        kills++;
        return true;
      },
    };
    const failure = Object.assign(new Error("taskkill failed"), { code, killed });
    const exec: typeof execCommand = async () => {
      attempts++;
      throw failure;
    };
    await expect(terminateProcessWith(child, "SIGTERM", { platform: "win32", exec })).rejects.toBe(
      failure,
    );
    expect(kills).toBe(0);
    expect(attempts).toBe(code === 1 && !killed ? 3 : 1);
  }
});

test("Windows termination skips a child that already exited", async () => {
  const calls: string[] = [];
  const child = {
    pid: 123,
    exitCode: 0,
    signalCode: null,
    kill: () => {
      calls.push("kill");
      throw new Error("unexpected kill");
    },
  };
  const exec: typeof execCommand = async () => {
    calls.push("taskkill");
    throw new Error("unexpected taskkill");
  };
  await expect(
    terminateProcessWith(child, "SIGKILL", { platform: "win32", exec }),
  ).resolves.toBeUndefined();
  expect(calls).toEqual([]);
});

test.runIf(process.platform === "win32")(
  "terminateProcess preserves a Windows command tree on timeout and stops it on success",
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "plugin termination "));
    roots.push(directory);
    const script = path.join(directory, "provider.cjs");
    const launcher = path.join(directory, "provider.cmd");
    await writeFile(
      script,
      `
      const { spawn } = require("node:child_process");
      const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      console.log(descendant.pid);
      setInterval(() => {}, 1000);
    `,
    );
    await writeFile(launcher, `@"${process.execPath}" "${script}"\r\n`);
    const child = spawnProcess(launcher, [], { stdio: "pipe" });
    let descendantPid: number | undefined;
    try {
      descendantPid = Number(
        await new Promise<string>((resolve, reject) => {
          child.once("error", reject);
          child.stdout.once("data", (data: Buffer) => resolve(data.toString().trim()));
          child.once("exit", () => reject(new Error("parent exited before reporting its child")));
        }),
      );
      expect(descendantPid).toBeGreaterThan(0);
      const timeout = Object.assign(new Error("taskkill timed out"), { code: "ETIMEDOUT" });
      const exec: typeof execCommand = async () => {
        throw timeout;
      };
      await expect(
        terminateProcessWith(child, "SIGTERM", { platform: "win32", exec }),
      ).rejects.toBe(timeout);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
      const before = await execCommand(
        "tasklist.exe",
        ["/FI", `PID eq ${descendantPid}`, "/FO", "CSV", "/NH"],
        { shell: false },
      );
      expect(before.stdout).toContain(`"${descendantPid}"`);
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      await terminateProcess(child);
      await exited;
      const { stdout } = await execCommand(
        "tasklist.exe",
        ["/FI", `PID eq ${descendantPid}`, "/FO", "CSV", "/NH"],
        { shell: false },
      );
      expect(stdout).not.toContain(`"${descendantPid}"`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) await terminateProcess(child);
      if (descendantPid) {
        try {
          process.kill(descendantPid);
        } catch {
          /* already exited */
        }
      }
    }
  },
  15_000,
);

test.runIf(process.platform === "win32")(
  "terminateProcess accepts an already exited Windows child",
  async () => {
    const child = spawnProcess(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => resolve());
    });
    await expect(terminateProcess(child)).resolves.toBeUndefined();
  },
  15_000,
);

const npmHeader =
  "@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n";
const npmNative = npmHeader + '"%dp0%\\node_modules\\tool\\bin.exe"   %*\n';
const npmNode =
  npmHeader +
  String.raw`
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@scope\tool\cli.js" %*
`;

test.runIf(process.platform === "win32")(
  "UNC spawn bypasses cmd only for unmodified npm launchers",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "npm shim "));
    roots.push(root);
    const script = path.join(root, "tool.cmd");
    const native = path.join(root, "node_modules/tool/bin.exe");
    const js = path.join(root, "node_modules/@scope/tool/cli.js");
    for (const file of [native, js]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "");
    }
    const cwd = "\\\\host\\share\\repo";
    const env = { PATH: root, PATHEXT: ".CMD;.EXE", ComSpec: "cmd.exe" };
    const calls: Array<{ command: string; args: readonly string[]; cwd?: string | URL }> = [];
    setProcessSpawnBackend({
      spawn(command, args = [], options) {
        calls.push({ command, args, cwd: options?.cwd });
        return new ChildProcess();
      },
      async execFile() {
        throw new Error("unexpected exec");
      },
    });
    const launch = (options: SpawnProcessOptions = {}) => {
      spawnProcess(script, argumentsToPreserve, { cwd, env, ...options });
      return calls.pop();
    };
    try {
      await writeFile(script, npmNative.replace(/\n/g, "\r\n"));
      expect(launch({ shell: false })).toEqual({ command: native, args: argumentsToPreserve, cwd });
      expect(launch({ cwd: root })?.command).toBe("cmd.exe");
      expect(launch({ shell: true })?.command).toBe("cmd.exe");
      expect(launch({ wrap: [script] })?.command).toBe("cmd.exe");
      expect(launch({ windowsVerbatimArguments: true })?.command).toBe("cmd.exe");
      expect(launch({ cwd: "\\\\?\\C:\\repo" })?.command).toBe("cmd.exe");
      await writeFile(script, npmNative.replace("bin.exe", "absent.exe"));
      expect(launch()?.command).toBe("cmd.exe");
      await writeFile(script, npmNode);
      expect(launch()?.command).toBe("cmd.exe");
      const first = path.join(root, "first runtime");
      const last = path.join(root, "last");
      await mkdir(first);
      await mkdir(last);
      await writeFile(path.join(first, "node.cmd"), "@echo custom");
      const node = path.join(last, "node.exe");
      await writeFile(node, "");
      for (const overrides of [
        { PATH: first + ";" + last },
        { PATH: '"' + first + '";' + last },
        { PATH: "relative;" + last },
        { PATH: last, Path: first },
        { PATH: last, PathExt: ".CMD" },
      ]) {
        expect(launch({ env: { ...env, ...overrides } })?.command, JSON.stringify(overrides)).toBe(
          "cmd.exe",
        );
      }
      expect(launch({ env: { ...env, PATH: last + ";" + first } })?.command.toLowerCase()).toBe(
        node.toLowerCase(),
      );
      await writeFile(path.join(root, "node.exe"), "");
      expect(launch()).toEqual({
        command: path.join(root, "node.exe"),
        args: [js, ...argumentsToPreserve],
        cwd,
      });
      for (const extension of [".cjs", ".mjs"]) {
        const entry = js.replace(".js", extension);
        await writeFile(entry, "");
        await writeFile(script, npmNode.replace(".js", extension));
        expect(launch()?.args[0]).toBe(entry);
      }
      await writeFile(
        script,
        npmNode.replaceAll("node.exe", "bun.exe").replace("_prog=node", "_prog=bun"),
      );
      await writeFile(path.join(root, "bun.cmd"), npmNative);
      expect(launch()).toEqual({ command: native, args: [js, ...argumentsToPreserve], cwd });
      await writeFile(
        path.join(root, "bun.cmd"),
        npmNative.replace("SETLOCAL", "SETLOCAL\nset CUSTOM=1"),
      );
      expect(launch()?.command).toBe("cmd.exe");
      for (const custom of [
        npmNative + "echo custom\n",
        npmNode.replace("SETLOCAL", "SETLOCAL\nset CUSTOM=1"),
        npmNode.replace(" %*", " --extra %*"),
        npmNative.replace("tool", ".."),
        "@echo off\necho custom %*",
      ]) {
        await writeFile(script, custom);
        expect(launch()?.command).toBe("cmd.exe");
      }
    } finally {
      setProcessSpawnBackend(null);
    }
  },
);
