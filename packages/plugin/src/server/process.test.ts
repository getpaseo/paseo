import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { execCommand, spawnProcess, terminateProcess } from "./index.js";
import { resolveSpawnInvocation, terminateProcessWith, withWindowsChildEnv } from "./process.js";
import { windowsPowerShellPath } from "./process-internal/windows-tree.js";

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

test("Windows tree termination retries a transient enumeration failure until the tree is gone", async () => {
  const calls: Array<[string, string[], unknown]> = [];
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
    throw Object.assign(new Error("teardown failed"), { code: calls.length === 1 ? 1 : 128 });
  };
  await expect(
    terminateProcessWith(child, "SIGTERM", { platform: "win32", exec }),
  ).resolves.toBeUndefined();
  expect(calls).toHaveLength(2);
  for (const [command, args, options] of calls) {
    expect(command).toBe(windowsPowerShellPath());
    expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(options).toEqual({ shell: false, timeout: 5000 });
  }
});

test("Windows tree termination timeout and persistent failures do not kill only the launcher", async () => {
  for (const [code, killed] of [
    [1, false],
    [2, false],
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
    const failure = Object.assign(new Error("teardown failed"), { code, killed });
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

test("Windows termination skips an untracked child that already exited", async () => {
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
    calls.push("powershell");
    throw new Error("unexpected powershell");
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

// Uses a live PowerShell P/Invoke probe holding a SYNCHRONIZE | PROCESS_TERMINATE handle opened
// BEFORE teardown so WaitForSingleObject(handle, 0) checks the real kernel signaled state rather
// than libuv's process.kill(pid, 0) / GetExitCodeProcess, and cleanup stops only that exact handle.
async function startWindowsHandleProbe(pid: number): Promise<{
  checkSignaled(): Promise<boolean>;
  cleanup(): Promise<void>;
}> {
  const probeScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinWaitProbe {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr handle, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr handle);
}
"@
$h = [WinWaitProbe]::OpenProcess(0x00100001, $false, ${pid})
if ($h -eq [IntPtr]::Zero) {
  [Console]::Out.WriteLine("OPEN_FAILED")
  [Console]::Out.Flush()
  exit 1
}
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ($line -eq "CHECK") {
    $wr = [WinWaitProbe]::WaitForSingleObject($h, 0)
    [Console]::Out.WriteLine($(if ($wr -eq 0) { "SIGNALED" } else { "UNSIGNALED:$wr" }))
    [Console]::Out.Flush()
  } elseif ($line -eq "CLEANUP") {
    $wr = [WinWaitProbe]::WaitForSingleObject($h, 0)
    if ($wr -ne 0) {
      if (-not [WinWaitProbe]::TerminateProcess($h, 1)) {
        [Console]::Out.WriteLine("CLEANUP_ERR:TERMINATE")
        [Console]::Out.Flush()
        [void][WinWaitProbe]::CloseHandle($h)
        exit 1
      }
      $wr = [WinWaitProbe]::WaitForSingleObject($h, 5000)
      if ($wr -ne 0) {
        [Console]::Out.WriteLine("CLEANUP_ERR:WAIT:$wr")
        [Console]::Out.Flush()
        [void][WinWaitProbe]::CloseHandle($h)
        exit 1
      }
    }
    [Console]::Out.WriteLine("CLEANED")
    [Console]::Out.Flush()
    break
  }
}
[void][WinWaitProbe]::CloseHandle($h)
`;
  const probe = spawnProcess(
    windowsPowerShellPath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(probeScript, "utf16le").toString("base64"),
    ],
    { stdio: "pipe" },
  );
  const readLine = () =>
    new Promise<string>((resolve, reject) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          probe.stdout.off("data", onData);
          probe.off("exit", onExit);
          resolve(buf.slice(0, nl).trim());
        }
      };
      const onExit = (code: number | null) => {
        probe.stdout.off("data", onData);
        reject(new Error(`handle probe exited early with code ${code}`));
      };
      probe.stdout.on("data", onData);
      probe.once("exit", onExit);
    });
  const ready = await readLine();
  if (ready !== "READY") {
    probe.kill();
    throw new Error(`handle probe failed to open PID ${pid}: ${ready}`);
  }
  return {
    async checkSignaled() {
      const replyPromise = readLine();
      probe.stdin.write("CHECK\n");
      const reply = await replyPromise;
      return reply === "SIGNALED";
    },
    async cleanup() {
      if (probe.exitCode !== null || probe.signalCode !== null) return;
      const replyPromise = readLine();
      const exited = new Promise<void>((resolve) => probe.once("exit", () => resolve()));
      probe.stdin.end("CLEANUP\n");
      const reply = await replyPromise;
      await exited;
      if (reply !== "CLEANED") {
        throw new Error(`handle probe cleanup failed for PID ${pid}: ${reply}`);
      }
    },
  };
}

test.runIf(process.platform === "win32")(
  "terminateProcess waits until a killed Windows grandchild handle is signaled before resolving",
  async () => {
    const scriptDir = await mkdtemp(path.join(os.tmpdir(), "plugin-gc-scripts-"));
    const cwdDir = await mkdtemp(path.join(os.tmpdir(), "plugin-gc-cwd-"));
    roots.push(scriptDir, cwdDir);
    const dummyFile = path.join(scriptDir, "dummy.txt");
    const gcScript = path.join(scriptDir, "gc.cjs");
    const launcherScript = path.join(scriptDir, "launcher.cjs");
    await writeFile(dummyFile, "x");
    await writeFile(
      gcScript,
      `const fs = require("node:fs");
const fds = [];
for (let i = 0; i < 4000; i++) fds.push(fs.openSync(process.argv[2], "r"));
console.log("GC:" + process.pid);
setInterval(() => {}, 1000);
`,
    );
    await writeFile(
      launcherScript,
      `const { spawn } = require("node:child_process");
const gc = spawn(process.execPath, [process.argv[2], process.argv[3]], { stdio: "inherit" });
gc.on("exit", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    const unsignaledRuns: number[] = [];
    for (let i = 0; i < 3; i++) {
      const child = spawnProcess(process.execPath, [launcherScript, gcScript, dummyFile], {
        cwd: cwdDir,
        stdio: "pipe",
      });
      let probe: Awaited<ReturnType<typeof startWindowsHandleProbe>> | undefined;
      try {
        const gcPid = await new Promise<number>((resolve, reject) => {
          let buf = "";
          child.once("error", reject);
          child.stdout.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            const match = /GC:(\d+)/u.exec(buf);
            if (match) resolve(Number(match[1]));
          });
          child.once("exit", () => reject(new Error("launcher exited before grandchild started")));
        });
        probe = await startWindowsHandleProbe(gcPid);
        await terminateProcess(child, "SIGTERM");
        const signaled = await probe.checkSignaled();
        if (!signaled) unsignaledRuns.push(i);
      } finally {
        await probe?.cleanup();
        if (child.exitCode === null && child.signalCode === null) {
          await terminateProcess(child);
        }
      }
    }
    expect(unsignaledRuns).toEqual([]);
    await rm(cwdDir, { recursive: true });
  },
  60_000,
);

test.runIf(process.platform === "win32")(
  "terminateProcess stops a grandchild left behind when its Windows wrapper exits first",
  async () => {
    const scriptDir = await mkdtemp(path.join(os.tmpdir(), "plugin-orphan-scripts-"));
    const cwdDir = await mkdtemp(path.join(os.tmpdir(), "plugin-orphan-cwd-"));
    roots.push(scriptDir, cwdDir);
    const gcScript = path.join(scriptDir, "gc.cjs");
    const launcherScript = path.join(scriptDir, "launcher.cjs");
    const pidFile = path.join(scriptDir, "gc.pid");
    await writeFile(
      gcScript,
      `const { renameSync, writeFileSync } = require("node:fs");
const tmp = process.argv[2] + ".tmp";
writeFileSync(tmp, String(process.pid));
renameSync(tmp, process.argv[2]);
setInterval(() => {}, 1000);
`,
    );
    await writeFile(
      launcherScript,
      `const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const gc = spawn(process.execPath, [process.argv[2], process.argv[3]], {
  stdio: "ignore",
  detached: true,
});
gc.unref();
const wait = setInterval(() => {
  if (existsSync(process.argv[3])) {
    clearInterval(wait);
    process.exit(0);
  }
}, 10);
`,
    );

    const child = spawnProcess(process.execPath, [launcherScript, gcScript, pidFile], {
      cwd: cwdDir,
      stdio: "ignore",
    });
    let probe: Awaited<ReturnType<typeof startWindowsHandleProbe>> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", () => resolve());
      });
      const gcPid = Number((await readFile(pidFile, "utf8")).trim());
      expect(gcPid).toBeGreaterThan(0);
      probe = await startWindowsHandleProbe(gcPid);
      expect(await probe.checkSignaled()).toBe(false);

      await terminateProcess(child, "SIGTERM");
      expect(await probe.checkSignaled()).toBe(true);
      await rm(cwdDir, { recursive: true });
    } finally {
      await probe?.cleanup();
    }
  },
  30_000,
);
