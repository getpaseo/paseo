import { replayCursorPresentation } from "./test-utils/xterm-receiver.js";
import { resolveDefaultTerminalShell } from "./default-terminal-shell.js";
import { TerminalInputModeTracker } from "@getpaseo/protocol/terminal-input-mode";
import { createTerminalSerializer } from "./terminal-serializer.js";
import { expectPaletteColor, readTerminalState } from "./test-utils/terminal-state.js";
import type { TerminalState } from "@getpaseo/protocol/messages";
import { describe, it, expect, afterEach, vi } from "vitest";
import { isPlatform } from "../test-utils/platform.js";
import {
  buildTerminalEnvironment,
  assertTerminalCommandCanStart,
  createTerminal,
  ensureNodePtySpawnHelperExecutableForCurrentPlatform,
  resolveTerminalSpawnCommand,
  humanizeProcessTitle,
  normalizeProcessTitle,
  resolveZshShellIntegrationDir,
  type LocalTerminalSession as TerminalSession,
  exitOutputLines,
} from "./terminal.js";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import * as pty from "node-pty";
import xterm from "@xterm/headless";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { setImmediate as waitForImmediate, setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { waitForProcessExit } from "../test-utils/process-probe.js";
import {
  buildTcpTestProgramScript,
  probeTcpPort,
  stopTcpTestProgram,
  waitForTcpPortFile,
} from "../test-utils/tcp-test-program.js";
import { createTempDirSync, removeTempDir } from "../test-utils/temp-dir.js";

const hasZsh = existsSync("/bin/zsh");

type TerminalRow = TerminalState["grid"][number];

function rowToText(row: TerminalRow): string {
  return row
    .map((cell) => cell.char)
    .join("")
    .trimEnd();
}

// Extract text from a single row
function getRowText(state: TerminalState, rowIndex: number): string {
  return rowToText(state.grid[rowIndex]);
}

// Extract all visible lines as array (trimmed, empty lines included)
function getLines(state: TerminalState): string[] {
  return state.grid.map(rowToText);
}

function rowHasChar(row: TerminalRow, char: string): boolean {
  return row.some((cell) => cell.char === char);
}

// Wait for terminal state to match expected lines
async function waitForLines(
  session: TerminalSession,
  expectedLines: string[],
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const lines = getLines(await readTerminalState(session));
    let matches = true;
    for (let i = 0; i < expectedLines.length; i++) {
      if (lines[i] !== expectedLines[i]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const actual = getLines(await readTerminalState(session)).slice(0, expectedLines.length);
  throw new Error(
    `Timeout waiting for expected lines.\nExpected:\n${JSON.stringify(expectedLines, null, 2)}\nActual:\n${JSON.stringify(actual, null, 2)}`,
  );
}

async function waitForState(
  session: TerminalSession,
  predicate: (state: TerminalState) => boolean,
  timeoutMs = 5000,
): Promise<TerminalState> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await readTerminalState(session);
    if (predicate(state)) {
      return state;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error("Timeout waiting for terminal state predicate to match");
}

async function waitForTitle(
  session: TerminalSession,
  predicate: (title: string | undefined) => boolean,
  timeoutMs = 5000,
): Promise<string | undefined> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const title = session.getTitle();
    if (predicate(title)) {
      return title;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error("Timeout waiting for terminal title predicate to match");
}

if (isPlatform("win32") && !process.env.ComSpec && !process.env.COMSPEC) {
  process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
}

const sessions: TerminalSession[] = [];
const temporaryDirs: string[] = [];

function createManagedTempDir(prefix: string): string {
  const dir = createTempDirSync(prefix, { cleanup: "manual" });
  temporaryDirs.push(dir);
  return dir;
}

/**
 * `kill()` only signals; the shell exits asynchronously and keeps writing on
 * the way out (zsh drops a history file and a compdump into `$ZDOTDIR`).
 * Deleting its directory before then loses the race as `ENOTEMPTY`: the
 * recursive walk empties the directory, the dying shell recreates a file in it,
 * and the final rmdir fails.
 *
 * Waiting for the exit shrinks that window but does not close it: some of those
 * writes come from processes zsh forked, which outlive the pty and answer to
 * nothing we hold. Retries alone did not close it either.
 *
 * The known post-retry `ENOTEMPTY` race is reported and tolerated because it
 * belongs to a descendant shell outliving the tested terminal. Any other
 * cleanup error still fails the test that owns the directory.
 */
async function waitForSessionExit(session: TerminalSession): Promise<void> {
  const exited = new Promise<void>((resolve) => {
    const dispose = session.onExit(() => {
      dispose();
      resolve();
    });
    session.kill();
  });
  await Promise.race([exited, delay(2_000)]);
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(sessions.map(waitForSessionExit));
  sessions.length = 0;
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) {
      try {
        await removeTempDir(dir);
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "ENOTEMPTY"
        ) {
          throw error;
        }
        console.warn(`leaving temp dir behind after ENOTEMPTY retries: ${dir}`);
      }
    }
  }
});

function trackSession(session: TerminalSession): TerminalSession {
  sessions.push(session);
  return session;
}

async function waitForScheduledTimers(expectedTimerCount: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (vi.getTimerCount() === expectedTimerCount) {
      return;
    }
    await waitForImmediate();
  }

  throw new Error(`Expected ${expectedTimerCount} scheduled timers, got ${vi.getTimerCount()}`);
}

describe("createTerminal", () => {
  it("keeps full process titles while stripping path prefixes", () => {
    expect(normalizeProcessTitle("   /usr/local/bin/npm   run   dev   ")).toBe("npm run dev");
    expect(normalizeProcessTitle("/opt/homebrew/bin/node /tmp/work/npm-cli.js run dev")).toBe(
      "node npm-cli.js run dev",
    );
    expect(normalizeProcessTitle("")).toBeUndefined();
  });

  it("humanizes interpreter-backed package manager commands", () => {
    expect(
      humanizeProcessTitle(
        "/usr/local/bin/node /opt/homebrew/lib/node_modules/npm/bin/npm-cli.js run dev",
      ),
    ).toBe("npm run dev");
    expect(
      humanizeProcessTitle("/usr/bin/env FOO=bar /opt/homebrew/bin/node /tmp/npm-cli.js test"),
    ).toBe("npm test");
  });

  it("drops common interpreter prefixes for direct scripts", () => {
    expect(humanizeProcessTitle("/usr/bin/python3 /tmp/server.py --port 3000")).toBe(
      "server.py --port 3000",
    );
    expect(humanizeProcessTitle("/bin/bash /tmp/dev.sh")).toBe("dev.sh");
  });

  // macOS-only: node-pty ships the spawn-helper prebuild only for darwin.
  it.runIf(isPlatform("darwin"))("ensures darwin prebuild spawn-helper is executable", () => {
    const packageRoot = createManagedTempDir("terminal-node-pty-helper-");
    const prebuildDir = join(packageRoot, "prebuilds", `darwin-${process.arch}`);
    mkdirSync(prebuildDir, { recursive: true });
    const helperPath = join(prebuildDir, "spawn-helper");
    writeFileSync(helperPath, "#!/bin/sh\necho helper\n");
    chmodSync(helperPath, 0o644);

    ensureNodePtySpawnHelperExecutableForCurrentPlatform({
      packageRoot,
      platform: "darwin",
      force: true,
    });

    expect(statSync(helperPath).mode & 0o111).toBe(0o111);
  });

  it("uses cmd.exe-compatible default shell on Windows", () => {
    expect(resolveDefaultTerminalShell({ platform: "win32", env: {} })).toBe(
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(
      resolveDefaultTerminalShell({
        platform: "win32",
        env: { ComSpec: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
      }),
    ).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("passes profile commands through untouched on non-Windows", async () => {
    const resolveExecutable = vi.fn(async () => "/usr/local/bin/claude");
    const resolved = await resolveTerminalSpawnCommand("claude", ["--foo"], {
      platform: "linux",
      resolveExecutable,
    });

    expect(resolved).toEqual({ command: "claude", args: ["--foo"] });
    // Non-Windows must not pay the executable-resolution cost.
    expect(resolveExecutable).not.toHaveBeenCalled();
  });

  it.runIf(isPlatform("linux", "darwin"))(
    "passes an unescaped multi-line prompt through byte-for-byte on POSIX",
    async () => {
      // node-pty spawns directly via execve on POSIX (no shell), so a prompt
      // substituted into `args` is never re-parsed by anything -- it must
      // reach the target process exactly as typed, including raw newlines,
      // quotes, and shell metacharacters that would be dangerous under a
      // shell but are inert here.
      const nastyPrompt =
        'fix the bug\nwhere `git commit -m "wip"` fails\nif $HOME contains a & or | char';
      const resolveExecutable = vi.fn(async () => "/usr/local/bin/claude");

      const resolvedLinux = await resolveTerminalSpawnCommand("claude", [nastyPrompt], {
        platform: "linux",
        resolveExecutable,
      });
      const resolvedDarwin = await resolveTerminalSpawnCommand("claude", [nastyPrompt], {
        platform: "darwin",
        resolveExecutable,
      });

      expect(resolvedLinux).toEqual({ command: "claude", args: [nastyPrompt] });
      expect(resolvedDarwin).toEqual({ command: "claude", args: [nastyPrompt] });
      expect(resolveExecutable).not.toHaveBeenCalled();
    },
  );

  it("reports the missing command instead of retrying it on the worker PATH", async () => {
    await expect(
      resolveTerminalSpawnCommand("missing-profile", [], {
        platform: "win32",
        resolveExecutable: async () => null,
      }),
    ).rejects.toThrow("missing-profile: command not found");
  });

  it("resolves an explicit Windows path relative to the terminal cwd", async () => {
    const result = await resolveTerminalSpawnCommand(".\\bin\\tool.exe", ["hello"], {
      platform: "win32",
      cwd: "C:\\work dir",
      resolveExecutable: async (name) => name,
    });
    expect(result).toEqual({ command: "C:\\work dir\\bin\\tool.exe", args: ["hello"] });
  });

  it.runIf(isPlatform("win32")).each(["Path", "PATH"])(
    "launches a Windows profile from the terminal's %s without probing it",
    async (key) => {
      const cwd = createManagedTempDir("terminal profile ");
      const bin = join(cwd, "profile bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "paseo-terminal-fixture.cmd"),
        '@echo off\r\necho %1>>"%~dp0calls.txt"\r\n',
      );
      const session = await createTerminal({
        workspaceId: "ws-test",
        cwd,
        baseEnv: { ...process.env, Path: cwd, PATHEXT: ".EXE" },
        env: { [key]: bin, PathExt: ".CMD;.EXE" },
        paseoCliPath: null,
        command: "paseo-terminal-fixture",
        args: ["expected"],
      });
      try {
        await new Promise<void>((resolve) => session.onExit(() => resolve()));
        expect(readFileSync(join(bin, "calls.txt"), "utf8").trim()).toBe("expected");
      } finally {
        await session.killAndWait();
      }
    },
  );

  it.runIf(isPlatform("win32"))(
    "rechecks a missing Windows spawn target after installation",
    async () => {
      const cwd = createManagedTempDir("terminal install ");
      const exe = join(cwd, "late.exe");
      const options = { cwd, env: { PATH: cwd, LOCALAPPDATA: cwd } };
      await expect(resolveTerminalSpawnCommand(exe, [], options)).rejects.toThrow(
        "command not found",
      );
      writeFileSync(exe, "");
      expect(await resolveTerminalSpawnCommand(exe, [], options)).toEqual({
        command: exe,
        args: [],
      });
    },
  );

  it.runIf(isPlatform("win32"))(
    "rechecks Windows spawn priority when a new executable appears",
    async () => {
      const cwd = createManagedTempDir("terminal priority ");
      const first = join(cwd, "first");
      mkdirSync(first);
      const options = {
        cwd,
        env: { PATH: [first, cwd].join(delimiter), PATHEXT: ".exe", LOCALAPPDATA: cwd },
      };
      writeFileSync(join(cwd, "fixture.exe"), "");
      expect((await resolveTerminalSpawnCommand("fixture", [], options)).command).toBe(
        join(cwd, "fixture.exe"),
      );
      writeFileSync(join(first, "fixture.exe"), "");
      expect((await resolveTerminalSpawnCommand("fixture", [], options)).command).toBe(
        join(first, "fixture.exe"),
      );
    },
  );

  it.runIf(isPlatform("win32"))(
    "matches an explicit Windows spawn filename even when PATHEXT omits EXE",
    async () => {
      const cwd = createManagedTempDir("terminal exact ");
      const options = { cwd, env: { PATH: cwd, PATHEXT: ".CMD", LOCALAPPDATA: cwd } };
      writeFileSync(join(cwd, "fixture.exe.cmd"), "");
      await expect(resolveTerminalSpawnCommand("fixture.exe", [], options)).rejects.toThrow(
        "command not found",
      );
      const exe = join(cwd, "fixture.exe");
      writeFileSync(exe, "");
      expect(await resolveTerminalSpawnCommand("fixture.exe", [], options)).toEqual({
        command: exe,
        args: [],
      });
    },
  );

  it.runIf(isPlatform("win32"))(
    "keeps the WinGet fallback for a bare Windows spawn command",
    async () => {
      const cwd = createManagedTempDir("terminal winget ");
      const folder = join(cwd, "Microsoft", "WinGet", "Packages", "Test.Tool");
      mkdirSync(folder, { recursive: true });
      const exe = join(folder, "fixture.exe");
      writeFileSync(exe, "");
      const options = { cwd, env: { PATH: cwd, LOCALAPPDATA: cwd } };
      expect((await resolveTerminalSpawnCommand("fixture", [], options)).command).toBe(exe);
    },
  );

  it("routes resolved .cmd shims through cmd.exe on Windows", async () => {
    const resolved = await resolveTerminalSpawnCommand("claude", ["--foo"], {
      platform: "win32",
      env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      resolveExecutable: async () => "C:\\npm\\claude.cmd",
    });

    // The `.cmd` branch hands node-pty one cmd.exe command line (a string) instead of an argv
    // array, so node-pty's own array quoting never runs over it. An argument without a cmd.exe
    // metacharacter stays as given.
    expect(resolved).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: '/d /s /c "C:\\npm\\claude.cmd --foo"',
    });
  });

  // The escaping itself is the SDK's shared cmd.exe dialect, tested in
  // packages/plugin/src/server/process-internal/windows-command.test.ts. These cases pin what a
  // terminal adds: a prompt line break becomes a space, and a `.cmd` shim counts as a batch script.
  describe(".cmd shim argument escaping on Windows", () => {
    async function resolveCmdShimArgs(promptArg: string): Promise<string> {
      const resolved = await resolveTerminalSpawnCommand("claude", [promptArg], {
        platform: "win32",
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        resolveExecutable: async () => "C:\\npm\\claude.cmd",
      });
      const { args } = resolved;
      if (typeof args !== "string") {
        throw new Error(`expected a cmd.exe command line, got ${JSON.stringify(args)}`);
      }
      return args;
    }

    it("escapes cmd.exe metacharacters so they reach the shim as text", async () => {
      expect(await resolveCmdShimArgs("a & b | c")).toBe(
        '/d /s /c "C:\\npm\\claude.cmd ^"a^ ^&^ b^ ^|^ c^""',
      );
      // A caret before each `%` keeps cmd.exe from expanding %PATH%.
      expect(await resolveCmdShimArgs("100% done %PATH%")).toBe(
        '/d /s /c "C:\\npm\\claude.cmd ^"100^%^ done^ ^%PATH^%^""',
      );
      expect(await resolveCmdShimArgs("a^b")).toBe('/d /s /c "C:\\npm\\claude.cmd ^"a^^b^""');
    });

    // The shim reads its arguments again when it forwards `%*`, so an argument with a quote is
    // escaped twice; its quotes would otherwise leave the rest of the line outside a quoted region.
    it("escapes an argument with a double quote twice for the shim", async () => {
      expect(await resolveCmdShimArgs('say "hello" now')).toBe(
        '/d /s /c "C:\\npm\\claude.cmd ^^^"say^^^ \\^^^"hello\\^^^"^^^ now^^^""',
      );
      expect(await resolveCmdShimArgs('C:\\path\\ "quoted"')).toBe(
        '/d /s /c "C:\\npm\\claude.cmd ^^^"C:\\path\\^^^ \\^^^"quoted\\^^^"^^^""',
      );
    });

    // cmd.exe ends a command at a line break whatever the quoting. A terminal prompt often has
    // several lines, so the terminal starts with each line break as a space instead of refusing.
    it("joins the lines of a prompt with spaces", async () => {
      expect(await resolveCmdShimArgs("line one\nline two")).toBe(
        '/d /s /c "C:\\npm\\claude.cmd ^"line^ one^ line^ two^""',
      );
      expect(await resolveCmdShimArgs("line one\r\nline two")).toBe(
        '/d /s /c "C:\\npm\\claude.cmd ^"line^ one^ line^ two^""',
      );
    });

    it("handles a multi-line prompt combining quotes, backslashes, and every cmd.exe metacharacter", async () => {
      const prompt = 'multi\nline "quoted \\path\\" & piped | percent %VAR% ^caret';
      expect(await resolveCmdShimArgs(prompt)).toBe(
        '/d /s /c "C:\\npm\\claude.cmd ^^^"multi^^^ line^^^ \\^^^"quoted^^^ \\path\\\\\\^^^"^^^ ^^^&^^^ piped^^^ ^^^|^^^ percent^^^ ^^^%VAR^^^%^^^ ^^^^caret^^^""',
      );
    });
  });

  it("uses the resolved .exe path directly on Windows", async () => {
    const resolved = await resolveTerminalSpawnCommand("claude", ["--foo"], {
      platform: "win32",
      resolveExecutable: async () => "C:\\tools\\claude.exe",
    });

    expect(resolved).toEqual({ command: "C:\\tools\\claude.exe", args: ["--foo"] });
  });

  it.runIf(isPlatform("linux", "darwin"))(
    "spawns without shell interpretation on POSIX, so argv reaches the child byte-for-byte",
    async () => {
      // The composer substitutes {{{prompt}}} directly into `args` before this
      // ever reaches the daemon, so a raw multi-line prompt containing quotes,
      // backslashes, and shell metacharacters must arrive at the spawned
      // process exactly as typed. node-pty's POSIX backend spawns via execve
      // with no shell, so per-arg escaping is unnecessary there -- this test
      // proves that end-to-end through createTerminal (not just at the
      // resolveTerminalSpawnCommand unit level) by reading the argv the
      // spawned process actually received back out of the pty.
      const nastyPrompt =
        'line one\nline two: git commit -m "wip" && echo $HOME | grep ^x > out.txt';
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: realpathSync(tmpdir()),
          cols: 500,
          command: process.execPath,
          // Keep the PTY alive until the screen assertion; exit disposes its parser.
          args: [
            "-e",
            "process.stdout.write(JSON.stringify(process.argv.slice(1))); setInterval(() => {}, 100000)",
            nastyPrompt,
          ],
        }),
      );

      const state = await waitForState(session, (s) => getRowText(s, 0).startsWith("["));

      expect(JSON.parse(getRowText(state, 0))).toEqual([nastyPrompt]);
    },
  );

  it("creates a terminal session with an id, name, and cwd", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
      }),
    );

    expect(session.id).toBeDefined();
    expect(typeof session.id).toBe("string");
    expect(session.id.length).toBeGreaterThan(0);
    expect(session.name).toBe("Terminal");
    expect(session.cwd).toBe(realpathSync(tmpdir()));
  });

  it("uses custom name when provided", async () => {
    const shell = isPlatform("win32")
      ? (process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe")
      : "/bin/sh";
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        shell,
        env: { PS1: "$ " },
        name: "Dev Server",
      }),
    );

    expect(session.name).toBe("Dev Server");
  });

  it("uses default shell if not specified", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
      }),
    );

    expect(session.id).toBeDefined();
  });

  it("uses default rows and cols", async () => {
    const shell = isPlatform("win32")
      ? (process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe")
      : "/bin/sh";
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        shell,
        env: { PS1: "$ " },
      }),
    );

    const state = await readTerminalState(session);
    expect(state.rows).toBe(24);
    expect(state.cols).toBe(80);
  });

  it("respects custom rows and cols", async () => {
    const shell = isPlatform("win32")
      ? (process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe")
      : "/bin/sh";
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        shell,
        env: { PS1: "$ " },
        rows: 40,
        cols: 120,
      }),
    );

    const state = await readTerminalState(session);
    expect(state.rows).toBe(40);
    expect(state.cols).toBe(120);
  });

  it("preserves soft-wrap boundaries through public replay", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        cols: 40,
        rows: 10,
        command: process.execPath,
        // 100 chars with no newline soft-wraps across three rows at 40 cols.
        args: ["-e", "process.stdout.write('A'.repeat(100)); setInterval(() => {}, 100000);"],
      }),
    );

    const start = Date.now();
    while (Date.now() - start < 5000) {
      if (rowToText((await readTerminalState(session)).grid[2]).startsWith("A")) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Rows 0 and 1 continue onto the next row; row 2 is the end of the logical line.
    const withFlags = await readTerminalState(session);
    expect(withFlags.gridWrapped?.slice(0, 3)).toEqual([true, true, false]);
  });

  it("restores CJK text without injected spaces when a snapshot round-trips through the client", async () => {
    // Each Hangul syllable is a wide char: xterm stores it as a 2-cell pair
    // whose second cell has no chars. Capturing that continuation as " " made
    // every restored syllable three columns wide (paseo#3434).
    const text = "통합 구현은 전체 테스트를 통과했습니다";
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        cols: 80,
        rows: 10,
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write(${JSON.stringify(text)}); setInterval(() => {}, 100000);`,
        ],
      }),
    );

    const state = await waitForState(session, (current) => rowHasChar(current.grid[0], "다"));

    // Replay the snapshot the way the client does on tab switch and read the
    // row back the way a selection copy would.
    const restored = new xterm.Terminal({ cols: 80, rows: 10, allowProposedApi: true });
    try {
      await new Promise<void>((resolve) => restored.write(session.serializeReplay().data, resolve));
      expect(restored.buffer.active.getLine(0)?.translateToString(true)).toBe(text);
    } finally {
      restored.dispose();
    }

    // The continuation cell must stay empty so the restore path can skip it.
    expect(state.grid[0][0].char).toBe("통");
    expect(state.grid[0][1].char).toBe("");
  });

  it("reports the cursor column after an emoji cluster in DSR replies", async () => {
    // Programs that measure the cursor (prompts, TUIs) must see the same
    // column the client renders: an emoji occupies two cells.
    const program = `
      process.stdin.setRawMode(true);
      process.stdin.once("data", (reply) => {
        process.stdout.write("\\r\\nREPLY " + JSON.stringify(reply.toString()).slice(2, -1));
      });
      process.stdout.write("A😀\\x1b[6n");
      setInterval(() => {}, 100000);
    `;
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        cols: 40,
        rows: 5,
        command: process.execPath,
        args: ["-e", program],
      }),
    );

    const state = await waitForState(session, (current) =>
      getRowText(current, 1).startsWith("REPLY"),
    );

    expect(getRowText(state, 1)).toBe("REPLY u001b[1;4R");
  });

  it("replays emoji clusters at their columns with the cursor after them", async () => {
    const text = "A😀B❤️C👋🏽D👨‍👩‍👧E";
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        cols: 40,
        rows: 5,
        command: process.execPath,
        args: [
          "-e",
          `process.stdout.write(${JSON.stringify(text)}); setInterval(() => {}, 100000);`,
        ],
      }),
    );

    const state = await waitForState(session, (current) => rowHasChar(current.grid[0], "E"));

    expect(state.grid[0].slice(0, 13).map((cell) => cell.char)).toEqual([
      "A",
      "😀",
      "",
      "B",
      "❤️",
      "",
      "C",
      "👋🏽",
      "",
      "D",
      "👨‍👩‍👧",
      "",
      "E",
    ]);
    expect(state.cursor).toEqual({ row: 0, col: 13 });
  });

  it("captures exit diagnostics from the terminal buffer", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write('launch failed\\ncommand missing\\n'); process.exit(127);",
        ],
      }),
    );

    const exitInfo = await new Promise<NonNullable<ReturnType<TerminalSession["getExitInfo"]>>>(
      (resolve) => {
        session.onExit((info) => resolve(info));
      },
    );

    expect(exitInfo.exitCode).toBe(127);
    expect(exitInfo.signal).toBeNull();
    // lastOutputLines may be empty if the process exits before xterm processes the data write
    expect(Array.isArray(exitInfo.lastOutputLines)).toBe(true);
    expect(session.getExitInfo()).toEqual(exitInfo);
  });

  it.runIf(isPlatform("win32"))(
    "starts a ConPTY program when the event loop stalls past five seconds after spawn",
    async () => {
      // node-pty reports the ConPTY output worker ready by a worker message, and failed the
      // spawn with exit code -1 when that message came after 5 s. A loaded runner delays it
      // that long; blocking the event loop for 6 s makes the delay certain. Spawning and
      // blocking inside a check-phase callback makes the next loop iteration start with the
      // timers phase, so the old 5 s timer always runs before the worker message is delivered.
      const child = await new Promise<pty.IPty>((resolve) => {
        setImmediate(() => {
          const spawned = pty.spawn(process.execPath, ["-e", "process.stdout.write('STARTED')"], {
            cols: 80,
            rows: 24,
            cwd: realpathSync(tmpdir()),
          });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6000);
          resolve(spawned);
        });
      });
      let output = "";
      child.onData((data) => {
        output += data;
      });
      const exited = new Promise<number>((resolve) => {
        child.onExit(({ exitCode }) => resolve(exitCode));
      });

      expect(await exited).toBe(0);
      expect(output).toContain("STARTED");
    },
    30_000,
  );

  it("retains the final lines after output far exceeds the recent-output char cap", async () => {
    // Emit many small chunks whose total length is well past the 16000-char
    // recent-output cap, so the chunk-trimming path runs repeatedly. The final
    // distinctive lines must survive in the exit summary. The process is kept
    // alive (no self-exit) so we can wait until the last chunk has actually been
    // parsed by the headless terminal before killing — otherwise the exit
    // summary races the async xterm parse and reads a stale buffer.
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        command: process.execPath,
        args: [
          "-e",
          "for (let i = 0; i < 3000; i++) { process.stdout.write(`line-${i}\\n`); } setInterval(() => {}, 1000);",
        ],
      }),
    );

    // Poll the parsed buffer until the final line lands, so the exit summary
    // (which reads the headless buffer) can't race the async xterm parse. On a
    // loaded Windows runner these 3000 writes take from under 1s to over 10s.
    // A failure here prints the last rows, which shows how far the output got.
    await expect
      .poll(() => session.captureLines({ start: -12 }).lines, { timeout: 25_000, interval: 20 })
      .toContainEqual("line-2999");

    const exitInfo = await new Promise<NonNullable<ReturnType<TerminalSession["getExitInfo"]>>>(
      (resolve) => {
        session.onExit((info) => resolve(info));
        session.kill();
      },
    );

    expect(exitInfo.lastOutputLines.length).toBeGreaterThan(0);
    expect(exitInfo.lastOutputLines[exitInfo.lastOutputLines.length - 1]).toBe("line-2999");
  });

  it.runIf(isPlatform("linux", "darwin"))(
    "rejects a profile command that is not installed instead of opening a terminal",
    async () => {
      await expect(
        createTerminal({
          workspaceId: "ws-test",
          cwd: realpathSync(tmpdir()),
          name: "Codex",
          command: "paseo-qa-absent-codex",
          args: [],
        }),
      ).rejects.toThrow("paseo-qa-absent-codex: command not found");
    },
  );

  it.runIf(isPlatform("linux", "darwin"))(
    "opens a command found only on the PATH carried by the env option",
    async () => {
      // execve resolves the command against the child's PATH, which carries the
      // per-cwd registered environment. A version-manager shim lives there and
      // not necessarily on the daemon's own PATH.
      const binDir = createManagedTempDir("terminal-envpath-bin-");
      const toolPath = join(binDir, "paseo-qa-envpath-tool");
      writeFileSync(toolPath, "#!/usr/bin/env bash\nprintf 'paseo-launch-ok\\n'\nsleep 30\n");
      chmodSync(toolPath, 0o755);

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: realpathSync(tmpdir()),
          name: "Shim",
          command: "paseo-qa-envpath-tool",
          args: [],
          env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
        }),
      );

      await waitForLines(session, ["paseo-launch-ok"]);
      expect(getLines(await readTerminalState(session))[0]).toBe("paseo-launch-ok");
    },
  );

  it.runIf(isPlatform("linux", "darwin"))(
    "reports command not found when the command is on neither PATH",
    async () => {
      await expect(
        createTerminal({
          workspaceId: "ws-test",
          cwd: realpathSync(tmpdir()),
          name: "Codex",
          command: "paseo-qa-absent-codex",
          args: [],
          env: { PATH: `/paseo-qa-empty${delimiter}${process.env.PATH ?? ""}` },
        }),
      ).rejects.toThrow("paseo-qa-absent-codex: command not found");
    },
  );

  it.runIf(isPlatform("linux", "darwin"))(
    "opens a relative command path resolved against the terminal cwd",
    async () => {
      // execve resolves a path-ish command against the child's cwd, never the
      // daemon's own working directory.
      const projectDir = createManagedTempDir("terminal-relative-cmd-");
      mkdirSync(join(projectDir, "scripts"));
      const scriptPath = join(projectDir, "scripts", "dev.sh");
      writeFileSync(scriptPath, "#!/usr/bin/env bash\nprintf 'paseo-launch-ok\\n'\nsleep 30\n");
      chmodSync(scriptPath, 0o755);

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: realpathSync(projectDir),
          name: "Dev script",
          command: "./scripts/dev.sh",
          args: [],
        }),
      );

      await waitForLines(session, ["paseo-launch-ok"]);
      expect(getLines(await readTerminalState(session))[0]).toBe("paseo-launch-ok");
    },
  );

  it.runIf(isPlatform("linux", "darwin"))("opens an absolute command path", async () => {
    const projectDir = createManagedTempDir("terminal-absolute-cmd-");
    const scriptPath = join(projectDir, "run.sh");
    writeFileSync(scriptPath, "#!/usr/bin/env bash\nprintf 'paseo-launch-ok\\n'\nsleep 30\n");
    chmodSync(scriptPath, 0o755);

    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        name: "Absolute",
        command: scriptPath,
        args: [],
      }),
    );

    await waitForLines(session, ["paseo-launch-ok"]);
    expect(getLines(await readTerminalState(session))[0]).toBe("paseo-launch-ok");
  });

  it("leaves the command check to the terminal itself on Windows", async () => {
    // Windows checks the target once in resolveTerminalSpawnCommand.
    await expect(
      assertTerminalCommandCanStart({
        command: "paseo-qa-absent-codex",
        cwd: realpathSync(tmpdir()),
        env: { PATH: "/paseo-qa-empty" },
        platform: "win32",
      }),
    ).resolves.toBeUndefined();
  });

  it.runIf(isPlatform("linux", "darwin"))(
    "still opens a terminal for an installed command that exits non-zero",
    async () => {
      // A profile running a failing test suite must keep opening a tab with its
      // output. Only a command that cannot start at all is reported as an error,
      // and "exited non-zero" does not distinguish the two: a missing binary and
      // `false` both surface as exit code 1 from node-pty.
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: realpathSync(tmpdir()),
          name: "Failing suite",
          command: "false",
          args: [],
        }),
      );

      const exitInfo = await new Promise<{ exitCode: number | null }>((resolve) => {
        session.onExit((info) => resolve({ exitCode: info.exitCode }));
      });

      expect(exitInfo).toEqual({ exitCode: 1 });
    },
  );
});

describe.skipIf(isPlatform("win32"))("send input", () => {
  it("executes a simple echo command", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );

    // Wait for initial prompt, then send command
    await waitForLines(session, ["$"]);

    session.send({ type: "input", data: "echo hello\r" });

    // After running "echo hello", terminal should show:
    // Line 0: "$ echo hello"
    // Line 1: "hello"
    // Line 2: "$"
    await waitForLines(session, ["$ echo hello", "hello", "$"]);

    const state = await readTerminalState(session);
    expect(getRowText(state, 0)).toBe("$ echo hello");
    expect(getRowText(state, 1)).toBe("hello");
    expect(getRowText(state, 2)).toBe("$");
  });

  it("captures output from pwd in specified cwd", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );

    await waitForLines(session, ["$"]);

    session.send({ type: "input", data: "pwd\r" });

    await waitForLines(session, ["$ pwd", "/tmp", "$"]);

    const state = await readTerminalState(session);
    expect(getRowText(state, 0)).toBe("$ pwd");
    expect(getRowText(state, 1)).toBe("/tmp");
    expect(getRowText(state, 2)).toBe("$");
  });
});

describe.skipIf(isPlatform("win32"))("terminal title", () => {
  it.skipIf(!hasZsh)("restores the user's ZDOTDIR through the zsh wrapper", async () => {
    const homeDir = createManagedTempDir("terminal-zsh-home-");
    const realZdotdir = join(homeDir, ".config", "zsh");
    mkdirSync(realZdotdir, { recursive: true });
    writeFileSync(join(realZdotdir, ".zshenv"), "export PASEO_TEST_REAL_ZDOTDIR=1\n");

    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: homeDir,
        command: "/bin/zsh",
        args: ["-c", 'printf \'%s\\n%s\\n\' "${ZDOTDIR-}" "${PASEO_TEST_REAL_ZDOTDIR-}"'],
        env: {
          HOME: homeDir,
          ZDOTDIR: realZdotdir,
        },
      }),
    );

    const exitInfo = await new Promise<NonNullable<ReturnType<TerminalSession["getExitInfo"]>>>(
      (resolve) => {
        session.onExit((info) => resolve(info));
      },
    );

    expect(exitInfo.lastOutputLines).toEqual([realZdotdir, "1"]);
  });

  it("emits the initial title from command args to title listeners", async () => {
    const packageRoot = createManagedTempDir("terminal-title-script-");
    const scriptPath = join(packageRoot, "npm-cli.js");
    writeFileSync(scriptPath, "setTimeout(() => process.exit(0), 1000);\n");

    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: packageRoot,
        command: process.execPath,
        args: [scriptPath, "run", "dev"],
      }),
    );
    const seenTitles: Array<string | undefined> = [];
    const unsubscribeTitle = session.onTitleChange((title) => {
      seenTitles.push(title);
    });

    await waitForTitle(session, (title) => title === "npm run dev");
    await waitForState(session, (state) => state.title === "npm run dev");

    expect(seenTitles).toContain("npm run dev");
    expect(session.getTitle()).toBe("npm run dev");

    unsubscribeTitle();
  });

  it("emits OSC title updates to title listeners", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );
    const seenTitles: Array<string | undefined> = [];
    const unsubscribeTitle = session.onTitleChange((title) => {
      seenTitles.push(title);
    });

    await waitForLines(session, ["$"]);
    session.send({ type: "input", data: "printf '\\033]0;Build Log\\007'\r" });

    await waitForTitle(session, (title) => title === "Build Log");

    expect(seenTitles).toContain("Build Log");
    expect(session.getTitle()).toBe("Build Log");

    unsubscribeTitle();
  });

  it("keeps preset titles instead of applying OSC title updates", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
        title: "typecheck",
      }),
    );

    await waitForLines(session, ["$"]);
    session.send({ type: "input", data: "printf '\\033]0;Build Log\\007'\r" });
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(session.getTitle()).toBe("typecheck");
  });

  it("emits command completion from VS Code OSC 633 without visible output", async () => {
    const packageRoot = createManagedTempDir("terminal-command-finished-");
    const scriptPath = join(packageRoot, "emit-command-finished.sh");
    writeFileSync(scriptPath, "#!/bin/sh\nprintf '\\033]633;D;7\\007'\n");
    chmodSync(scriptPath, 0o755);

    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: packageRoot,
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );
    const commandCompletions: Array<number | null> = [];
    const unsubscribeCommandFinished = session.onCommandFinished((info) => {
      commandCompletions.push(info.exitCode);
    });

    await waitForLines(session, ["$"]);
    session.send({ type: "input", data: "./emit-command-finished.sh\r" });

    await waitForState(session, () => commandCompletions.length === 1);

    expect(commandCompletions).toEqual([7]);
    expect(getLines(await readTerminalState(session)).join("\n")).not.toContain("633;D;7");

    unsubscribeCommandFinished();
  });

  it("ignores malformed VS Code OSC 633 command completion payloads", async () => {
    const packageRoot = createManagedTempDir("terminal-command-finished-malformed-");
    const scriptPath = join(packageRoot, "emit-malformed-command-finished.sh");
    writeFileSync(
      scriptPath,
      "#!/bin/sh\nprintf '\\033]633;D;garbage\\007\\033]633;D;8;extra\\007\\033]633;D;3\\007'\n",
    );
    chmodSync(scriptPath, 0o755);

    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: packageRoot,
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );
    const commandCompletions: Array<number | null> = [];
    const unsubscribeCommandFinished = session.onCommandFinished((info) => {
      commandCompletions.push(info.exitCode);
    });

    await waitForLines(session, ["$"]);
    session.send({ type: "input", data: "./emit-malformed-command-finished.sh\r" });

    await waitForState(session, () => commandCompletions.length === 1);

    expect(commandCompletions).toEqual([3]);
    expect(getLines(await readTerminalState(session)).join("\n")).not.toContain("633;D;garbage");

    unsubscribeCommandFinished();
  });

  it("debounces rapid title changes and emits only the final title", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );
    const seenTitles: Array<string | undefined> = [];
    const seenMessages: Array<string | undefined> = [];
    const unsubscribeTitle = session.onTitleChange((title) => {
      seenTitles.push(title);
    });
    const unsubscribeMessages = session.subscribe((message) => {
      if (message.type === "titleChange") {
        seenMessages.push(message.title);
      }
    });

    await waitForLines(session, ["$"]);
    session.send({
      type: "input",
      data: "printf '\\033]0;First\\007\\033]0;Second\\007\\033]0;Final\\007'\r",
    });

    await waitForTitle(session, (title) => title === "Final");

    expect(seenTitles).toEqual(["Final"]);
    expect(seenMessages).toEqual(["Final"]);

    unsubscribeMessages();
    unsubscribeTitle();
  });

  it.skipIf(!hasZsh)("emits zsh shell integration titles for commands and prompts", async () => {
    const homeDir = createManagedTempDir("terminal-zsh-integration-home-");
    const realZdotdir = join(homeDir, ".config", "zsh");
    const workingDir = join(homeDir, "dev", "faro");
    mkdirSync(realZdotdir, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    writeFileSync(join(realZdotdir, ".zshenv"), "");
    writeFileSync(join(realZdotdir, ".zshrc"), "PS1='$ '\n");

    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: workingDir,
        shell: "/bin/zsh",
        env: {
          HOME: homeDir,
          ZDOTDIR: realZdotdir,
        },
      }),
    );

    await waitForLines(session, ["$"]);
    await waitForTitle(session, (title) => title === "~/dev/faro");

    session.send({ type: "input", data: "sleep 1\r" });

    await waitForTitle(session, (title) => title === "sleep 1");
    await waitForTitle(session, (title) => title === "~/dev/faro", 4000);
  });

  it.skipIf(!hasZsh)("loads the user's zsh prompt when the integration dir is packaged", () => {
    const homeDir = createManagedTempDir("terminal-zsh-packaged-home-");
    writeFileSync(join(homeDir, ".zshrc"), "PS1='PASEO_CUSTOM_PROMPT> '\n");

    const fakeAppRoot = join(homeDir, "Paseo.app", "Contents", "Resources");
    const inaccessiblePackagedIntegrationDir = join(
      fakeAppRoot,
      "app.asar",
      "node_modules",
      "@getpaseo",
      "server",
      "dist",
      "server",
      "terminal",
      "shell-integration",
      "zsh",
    );
    const unpackedIntegrationDir = join(
      fakeAppRoot,
      "app.asar.unpacked",
      "node_modules",
      "@getpaseo",
      "server",
      "dist",
      "server",
      "terminal",
      "shell-integration",
      "zsh",
    );
    mkdirSync(unpackedIntegrationDir, { recursive: true });
    cpSync(resolveZshShellIntegrationDir(), unpackedIntegrationDir, { recursive: true });
    writeFileSync(join(fakeAppRoot, "app.asar"), "asar archive placeholder");

    const env = buildTerminalEnvironment({
      shell: "/bin/zsh",
      env: {
        HOME: homeDir,
      },
      zshShellIntegrationDir: inaccessiblePackagedIntegrationDir,
    });

    const result = spawnSync("/bin/zsh", ["-i", "-c", "print -r -- ${PROMPT}"], {
      cwd: homeDir,
      env,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout.split(/\r?\n/)).toContain("PASEO_CUSTOM_PROMPT> ");
  });

  it.skipIf(!hasZsh || !isPlatform("linux"))(
    "strips AppImage runtime vars and ARGV0 before spawning zsh terminals",
    () => {
      const homeDir = createManagedTempDir("terminal-zsh-appimage-home-");
      writeFileSync(join(homeDir, ".zshrc"), "");
      const appDir = "/tmp/.mount_Paseo-terminal";

      const env = buildTerminalEnvironment({
        shell: "/bin/zsh",
        env: {},
        baseEnv: {
          HOME: homeDir,
          PATH: `${appDir}:${appDir}/usr/sbin:/usr/local/bin:/usr/bin:/bin`,
          APPIMAGE: "/home/user/app/Paseo-x86_64.AppImage",
          APPDIR: appDir,
          ARGV0: "/home/user/app/Paseo-x86_64.AppImage",
          OWD: "/home/user",
          APPIMAGE_LIBRARY_PATH: `${appDir}/usr/lib`,
        },
        paseoCliBinDir: null,
        paseoHookCliPath: null,
      });

      expect("APPIMAGE" in env).toBe(false);
      expect("APPDIR" in env).toBe(false);
      expect("ARGV0" in env).toBe(false);
      expect("OWD" in env).toBe(false);
      expect("APPIMAGE_LIBRARY_PATH" in env).toBe(false);
      expect(env.PATH).toBe("/usr/local/bin:/usr/bin:/bin");

      const result = spawnSync("/bin/zsh", ["-c", 'sh -c "echo \\$0"'], {
        cwd: homeDir,
        env,
        encoding: "utf8",
      });

      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("sh");
    },
  );

  it("derives COLORFGBG from defaultColors unless already set in env", () => {
    const defaultEnv = buildTerminalEnvironment({
      shell: "/bin/sh",
      env: {},
      baseEnv: { PATH: "/usr/bin:/bin", COLORFGBG: "9;9" },
      paseoCliBinDir: null,
      paseoHookCliPath: null,
    });
    expect(defaultEnv.COLORFGBG).toBe("15;0");

    const lightEnv = buildTerminalEnvironment({
      shell: "/bin/sh",
      env: {},
      baseEnv: { PATH: "/usr/bin:/bin", COLORFGBG: "15;0" },
      defaultColors: { foreground: "#1a1a1e", background: "#ffffff" },
      paseoCliBinDir: null,
      paseoHookCliPath: null,
    });
    expect(lightEnv.COLORFGBG).toBe("0;15");

    const darkEnv = buildTerminalEnvironment({
      shell: "/bin/sh",
      env: {},
      baseEnv: { PATH: "/usr/bin:/bin", COLORFGBG: "0;15" },
      defaultColors: { foreground: "#fafafa", background: "#181b1a" },
      paseoCliBinDir: null,
      paseoHookCliPath: null,
    });
    expect(darkEnv.COLORFGBG).toBe("15;0");

    const explicitEnv = buildTerminalEnvironment({
      shell: "/bin/sh",
      env: { COLORFGBG: "7;0" },
      baseEnv: { PATH: "/usr/bin:/bin" },
      defaultColors: { foreground: "#1a1a1e", background: "#ffffff" },
      paseoCliBinDir: null,
      paseoHookCliPath: null,
    });
    expect(explicitEnv.COLORFGBG).toBe("7;0");
  });

  it.skipIf(!hasZsh)("emits zsh shell integration command completion", async () => {
    const homeDir = createManagedTempDir("terminal-zsh-command-finished-home-");
    const realZdotdir = join(homeDir, ".config", "zsh");
    const workingDir = join(homeDir, "dev", "faro");
    mkdirSync(realZdotdir, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    writeFileSync(join(realZdotdir, ".zshenv"), "");
    writeFileSync(join(realZdotdir, ".zshrc"), "PS1='$ '\n");

    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: workingDir,
        shell: "/bin/zsh",
        env: {
          HOME: homeDir,
          ZDOTDIR: realZdotdir,
        },
      }),
    );
    const commandCompletions: Array<number | null> = [];
    const unsubscribeCommandFinished = session.onCommandFinished((info) => {
      commandCompletions.push(info.exitCode);
    });

    await waitForLines(session, ["$"]);
    session.send({ type: "input", data: "false\r" });

    await waitForState(session, () => commandCompletions.includes(1));

    expect(commandCompletions).toEqual([1]);
    expect(getLines(await readTerminalState(session)).join("\n")).not.toContain("633;D;1");

    unsubscribeCommandFinished();
  });

  it("clears already scheduled OSC title debounce timers when setting a user title", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );
    const seenTitles: Array<string | undefined> = [];
    const unsubscribeTitle = session.onTitleChange((title) => {
      seenTitles.push(title);
    });

    await waitForLines(session, ["$"]);
    session.send({ type: "input", data: "printf '\\033]0;Build Log\\007'\r" });

    await waitForTitle(session, (title) => title === "Build Log");

    vi.useFakeTimers();
    session.send({ type: "input", data: "printf '\\033]0;Pending Shell Title\\007'\r" });
    await waitForScheduledTimers(1);

    session.setTitle("User terminal");
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();

    expect(seenTitles).toEqual(["Build Log", "User terminal"]);
    expect(session.getTitle()).toBe("User terminal");

    unsubscribeTitle();
  });

  it("ignores later OSC title updates after setting a user title", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );
    const seenTitles: Array<string | undefined> = [];
    const unsubscribeTitle = session.onTitleChange((title) => {
      seenTitles.push(title);
    });

    await waitForLines(session, ["$"]);
    session.send({ type: "input", data: "printf '\\033]0;Build Log\\007'\r" });

    await waitForTitle(session, (title) => title === "Build Log");

    session.setTitle("User terminal");
    vi.useFakeTimers();
    try {
      session.send({
        type: "input",
        data: "printf '\\033]0;Later Shell Title\\007processed\\n'\r",
      });
      await vi.waitFor(async () => {
        expect(getLines(await readTerminalState(session))).toContain("processed");
      });
      await vi.runOnlyPendingTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(seenTitles).toEqual(["Build Log", "User terminal"]);
    expect(session.getTitle()).toBe("User terminal");

    unsubscribeTitle();
  });

  it("trims user-set titles and treats empty titles as no-ops", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ " },
      }),
    );
    const seenTitles: Array<string | undefined> = [];
    const unsubscribeTitle = session.onTitleChange((title) => {
      seenTitles.push(title);
    });

    await waitForLines(session, ["$"]);

    session.setTitle("   ");
    session.send({ type: "input", data: "printf '\\033]0;Build Log\\007'\r" });
    await waitForTitle(session, (title) => title === "Build Log");

    session.setTitle("  User terminal  ");

    expect(seenTitles).toEqual(["Build Log", "User terminal"]);
    expect(session.getTitle()).toBe("User terminal");

    unsubscribeTitle();
  });
});

describe.skipIf(isPlatform("win32"))("colors", () => {
  it("captures ANSI 16 color codes (mode 1)", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ ", TERM: "xterm-256color" },
      }),
    );

    await waitForLines(session, ["$"]);

    // \033[31m = ANSI red (color 1)
    session.send({ type: "input", data: "printf '\\033[31mRED\\033[0m'\r" });

    await waitForLines(session, ["$ printf '\\033[31mRED\\033[0m'", "RED$"]);

    const state = await readTerminalState(session);
    const outputRow = state.grid[1];

    expect(outputRow[0].char).toBe("R");
    expectPaletteColor(outputRow[0], "fg", 1); // ANSI red

    // The "$" after RED should have default color
    expect(outputRow[3].char).toBe("$");
    expect(outputRow[3].fg).toBe(undefined);
    expect(outputRow[3].fgMode).toBe(undefined);
  });

  it("captures true color RGB (mode 3)", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ ", TERM: "xterm-256color" },
      }),
    );

    await waitForLines(session, ["$"]);

    // \033[38;2;255;128;64m = true color RGB(255, 128, 64)
    session.send({ type: "input", data: "printf '\\033[38;2;255;128;64mRGB\\033[0m'\r" });

    await waitForLines(session, ["$ printf '\\033[38;2;255;128;64mRGB\\033[0m'", "RGB$"]);

    const state = await readTerminalState(session);
    const outputRow = state.grid[1];

    // Check R cell
    expect(outputRow[0].char).toBe("R");
    expect(outputRow[0].fgMode).toBe(3); // Mode 3 = true color

    // The color value should be packed RGB: (255 << 16) | (128 << 8) | 64
    const expectedPacked = (255 << 16) | (128 << 8) | 64;
    expect(outputRow[0].fg).toBe(expectedPacked);
  });

  it("captures background colors", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: "/tmp",
        shell: "/bin/sh",
        env: { PS1: "$ ", TERM: "xterm-256color" },
      }),
    );

    await waitForLines(session, ["$"]);

    // \033[41m = ANSI red background
    session.send({ type: "input", data: "printf '\\033[41mBG\\033[0m'\r" });

    await waitForLines(session, ["$ printf '\\033[41mBG\\033[0m'", "BG$"]);

    const state = await readTerminalState(session);
    const outputRow = state.grid[1];

    expect(outputRow[0].char).toBe("B");
    expectPaletteColor(outputRow[0], "bg", 1); // ANSI red
  });
});

describe("resize", () => {
  async function historyAfterGrowingScreen(): Promise<{ before: number; after: number }> {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        rows: 4,
        cols: 40,
        // The Ghostty engine decides whether growing the screen reveals history.
        baseEnv: { ...process.env, PASEO_TERMINAL_VT_ENGINE: "ghostty" } as Record<string, string>,
        command: process.execPath,
        args: [
          "-e",
          // Prints one line per keystroke, so the test decides when each line exists.
          'process.stdin.setRawMode(true); process.stdin.resume(); let i = 0; process.stdin.on("data", () => console.log("history-" + i++)); console.log("READY")',
        ],
      }),
    );
    await waitForState(session, (state) => getLines(state).includes("READY"));
    for (let line = 0; line < 20; line++) {
      session.send({ type: "input", data: "x" });
      await waitForState(session, (state) => getLines(state).includes(`history-${line}`));
    }
    const before = session.serializeReplay().metadata.retainedHistoryLines;
    // Twenty lines on a four-row screen leave more history than the growth below can reveal.
    expect(before).toBeGreaterThanOrEqual(8);
    session.send({ type: "resize", rows: 12, cols: 40 });
    await waitForState(session, (state) => state.rows === 12);
    return { before, after: session.serializeReplay().metadata.retainedHistoryLines };
  }

  it.skipIf(isPlatform("win32"))("shows history again when the screen grows", async () => {
    const { before, after } = await historyAfterGrowingScreen();

    expect(after).toBe(before - 8);
  });

  // ConPTY keeps its own screen buffer, so the terminal must not pull history back in.
  it.runIf(isPlatform("win32"))("keeps history in place when the screen grows", async () => {
    const { before, after } = await historyAfterGrowingScreen();

    expect(after).toBeGreaterThanOrEqual(before);
  });

  it("updates terminal dimensions on resize", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        rows: 24,
        cols: 80,
      }),
    );

    session.send({ type: "resize", rows: 40, cols: 120 });

    await new Promise((resolve) => setTimeout(resolve, 100));

    const state = await readTerminalState(session);
    expect(state.rows).toBe(40);
    expect(state.cols).toBe(120);
  });

  it("grid reflects new dimensions after resize", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        rows: 24,
        cols: 80,
      }),
    );

    session.send({ type: "resize", rows: 10, cols: 40 });
    await new Promise((resolve) => setTimeout(resolve, 100));

    const state = await readTerminalState(session);
    expect(state.grid.length).toBe(10);
    expect(state.grid[0].length).toBe(40);
  });

  it("exposes the current size without extracting full state", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        rows: 24,
        cols: 80,
      }),
    );

    expect(session.getSize()).toEqual({ rows: 24, cols: 80 });

    session.send({ type: "resize", rows: 10, cols: 40 });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(session.getSize()).toEqual({ rows: 10, cols: 40 });
  });
});

describe("mouse events", () => {
  it("accepts mouse events without throwing", async () => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
      }),
    );

    // Should not throw
    session.send({ type: "mouse", row: 0, col: 0, button: 0, action: "down" });
    session.send({ type: "mouse", row: 0, col: 0, button: 0, action: "up" });
  });
});

describe("terminal activity interruption", () => {
  it.each([
    ["Ctrl-C", "\x03"],
    ["Escape", "\x1b"],
  ])("clears working activity when %s is sent", async (_name, data) => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
      }),
    );
    session.setActivity("working");

    session.send({ type: "input", data });

    expect(session.getActivity()).toBeNull();
  });

  it.each([
    ["an arrow sequence", "\x1b[A"],
    ["pasted text containing Ctrl-C", "before\x03after"],
    ["ordinary input", "hello"],
  ])("keeps a working terminal active for %s", async (_name, data) => {
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
      }),
    );
    session.setActivity("working");

    session.send({ type: "input", data });

    expect(session.getActivity()).toMatchObject({ state: "working" });
  });
});

describe("killAndWait", () => {
  // A program that ignores SIGHUP, so only a hard kill ends it.
  async function startStubbornProgram() {
    const dir = createManagedTempDir("terminal-kill-and-wait-");
    const portFile = join(dir, "program.port");
    const session = trackSession(
      await createTerminal({
        workspaceId: "ws-test",
        cwd: dir,
        name: "Stubborn",
        command: process.execPath,
        args: ["-e", buildTcpTestProgramScript(portFile, { ignoreSighup: true })],
      }),
    );
    const port = await waitForTcpPortFile(portFile);
    return { session, port };
  }

  // The worker's shutdown and "Restart and close terminals" end every terminal with
  // killAndWait and then exit, so the program must be gone when it resolves.
  it("ends a program that survives the soft kill before it resolves", async () => {
    const { session, port } = await startStubbornProgram();
    let exited = false;
    try {
      expect(await probeTcpPort(port)).toBe("alive");

      await session.killAndWait({ gracefulTimeoutMs: 0 });

      expect(await probeTcpPort(port)).toBe("stopped");
      exited = true;
    } finally {
      if (!exited) {
        await stopTcpTestProgram(port);
      }
    }
  });

  // The terminal worker's shutdown calls killAndWait and exits at once. On Windows, node-pty's
  // kill reports an exit when it closes the console, and kills the program only later, from a
  // helper process whose report the exited worker never receives.
  it("ends the program before the process that called it exits", async () => {
    const dir = createManagedTempDir("terminal-kill-and-exit-");
    const portFile = join(dir, "program.port");
    const script = join(dir, "kill-and-exit.mts");
    const terminalModule = pathToFileURL(join(import.meta.dirname, "terminal.ts")).href;
    const program = buildTcpTestProgramScript(portFile, { ignoreSighup: true });
    writeFileSync(
      script,
      `import { existsSync } from "node:fs";
       import { setTimeout as delay } from "node:timers/promises";
       const { createTerminal } = await import(${JSON.stringify(terminalModule)});
       const session = await createTerminal({
         workspaceId: "ws-test",
         cwd: ${JSON.stringify(dir)},
         name: "Stubborn",
         command: process.execPath,
         args: ["-e", ${JSON.stringify(program)}],
       });
       const deadline = Date.now() + 10_000;
       while (!existsSync(${JSON.stringify(portFile)}) && Date.now() < deadline) await delay(50);
       await session.killAndWait();
       process.exit(0);`,
    );
    const caller = spawnSync(process.execPath, ["--import", "tsx", script], {
      cwd: join(import.meta.dirname, "../.."),
      encoding: "utf8",
      timeout: 30_000,
    });
    let exited = false;
    try {
      expect(caller.status, caller.stderr).toBe(0);
      const port = Number(readFileSync(portFile, "utf8"));
      await waitForProcessExit({ kind: "tcp", port }, { timeoutMs: 5_000 });
      exited = true;
    } finally {
      if (!exited && existsSync(portFile)) {
        const port = Number(readFileSync(portFile, "utf8"));
        if (Number.isInteger(port) && port > 0) {
          await stopTcpTestProgram(port);
        }
      }
    }
  });
});

// The escaping tests above assert the command line we generate. This one runs
// it: a real cmd.exe launches a real .cmd shim, which echoes the argv it was
// handed. It is the only check that proves cmd.exe's tokenizer reconstructs
// the prompt instead of executing part of it, which is the failure the
// escaping exists to prevent (the CVE-2024-27980 class).
describe.runIf(isPlatform("win32"))(".cmd shim argv round-trip on Windows", () => {
  const argvMarker = "__PASEO_ARGV__";

  function writeArgvEchoShim(): { dir: string; cmdPath: string } {
    const dir = createManagedTempDir("paseo-cmd-shim-");
    const cmdPath = join(dir, "echoargv.cmd");
    const scriptPath = join(dir, "echoargv.js");
    writeFileSync(
      scriptPath,
      `process.stdout.write(${JSON.stringify(argvMarker)} + JSON.stringify(process.argv.slice(2)) + "\\n");\n`,
    );
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return { dir, cmdPath };
  }

  function runCommandLine(command: string, args: string, cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const terminal = pty.spawn(command, args, { cwd, cols: 500, rows: 30 });
      let output = "";
      const dataDisposable = terminal.onData((data) => {
        output += data;
      });
      const timeout = setTimeout(() => {
        terminal.kill();
        reject(new Error("Timed out waiting for cmd.exe fixture"));
      }, 10_000);
      timeout.unref();
      terminal.onExit(({ exitCode }) => {
        clearTimeout(timeout);
        dataDisposable.dispose();
        if (exitCode !== 0) {
          reject(new Error(`cmd.exe fixture exited ${exitCode}: ${output}`));
          return;
        }
        resolve(output);
      });
    });
  }

  async function roundTrip(promptArg: string): Promise<string[]> {
    const { dir, cmdPath } = writeArgvEchoShim();
    const resolved = await resolveTerminalSpawnCommand("echoargv", [promptArg], {
      platform: "win32",
      env: process.env,
      resolveExecutable: async () => cmdPath,
    });
    if (typeof resolved.args !== "string") {
      throw new Error(`expected a cmd.exe command line, got ${JSON.stringify(resolved.args)}`);
    }
    const output = await runCommandLine(resolved.command, resolved.args, dir);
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

it.runIf(isPlatform("linux", "darwin"))(
  "opens a profile command from a PATH entry relative to the terminal cwd",
  async () => {
    const projectDir = createManagedTempDir("terminal-relative-path-");
    mkdirSync(join(projectDir, "bin"));
    const script = join(projectDir, "bin", "paseo-relative-path-tool");
    writeFileSync(script, "#!/bin/sh\nprintf 'paseo-launch-ok\\n'\nexec /bin/sleep 30\n");
    chmodSync(script, 0o755);
    let session: TerminalSession | undefined;
    try {
      session = await createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(projectDir),
        command: "paseo-relative-path-tool",
        env: { PATH: "bin" },
      });
      await waitForLines(session, ["paseo-launch-ok"]);
      expect(getLines(await readTerminalState(session))[0]).toBe("paseo-launch-ok");
      expect(session.cwd).toBe(realpathSync(projectDir));
      expect(session.getExitInfo()).toBeNull();
    } finally {
      await session?.killAndWait({ gracefulTimeoutMs: 1000, forceTimeoutMs: 500 });
    }
  },
);

it.runIf(isPlatform("linux", "darwin"))(
  "checks the exact command rather than accepting a trimmed executable name",
  async () => {
    await expect(
      createTerminal({
        workspaceId: "ws-test",
        cwd: realpathSync(tmpdir()),
        command: " node ",
      }),
    ).rejects.toThrow(" node : command not found");
  },
);

it.each([false, true])(
  "serializes styled Unicode, cursor presentation and modes directly (alternate=%s)",
  async (alternate) => {
    // Exercise the serializer's input model directly. ConPTY renders program
    // output: it consumes input modes and need not publish a hidden cursor move.
    const terminal = new xterm.Terminal({
      rows: 4,
      cols: 16,
      scrollback: 10000,
      allowProposedApi: true,
    });
    const serialize = createTerminalSerializer(terminal);
    const inputModes = new TerminalInputModeTracker();
    const content =
      Array.from({ length: 8 }, (_, i) => "normal-" + i + "\r\n").join("") +
      (alternate ? "\x1b[?1049h\x1b[H" : "") +
      "\x1b[38;2;255;128;64;4m界é🙂\x1b[0m\r\nVIEW-READY\x1b[?1h\x1b[?2004h\x1b[>1u\x1b[?9001h\x1b[?7l\x1b[?1000h\x1b[5 q\x1b[?25l";
    const output = content + "\x1b[2;7H";
    await new Promise<void>((resolve) => terminal.write(output, resolve));
    inputModes.feed(output);
    const data = serialize();
    const ansi = new TextDecoder().decode(data);
    expect(ansi).toContain("\x1b[?25l\x1b[5 q");
    expect(ansi).not.toContain("NaN");
    expect(terminal.buffer.normal.baseY).toBeGreaterThan(0);
    const receiver = new xterm.Terminal({
      rows: 4,
      cols: 16,
      scrollback: 10000,
      allowProposedApi: true,
    });
    try {
      await new Promise<void>((resolve) => receiver.write(data, resolve));
      await new Promise<void>((resolve) => receiver.write(inputModes.getPreamble(), resolve));
      expect(receiver.buffer.active.type).toBe(alternate ? "alternate" : "normal");
      const lines = Array.from({ length: receiver.buffer.active.length }, (_, i) =>
        receiver.buffer.active.getLine(i)!.translateToString(true),
      );
      expect(lines.join("\n")).toContain("界é🙂");
      expect(lines.join("\n")).toContain("VIEW-READY");
      const coloredIndex = lines.findIndex((line) => line.includes("界"));
      const colored = receiver.buffer.active.getLine(coloredIndex)!.getCell(0)!;
      expect(colored.getChars()).toBe("界");
      expect(colored.getFgColor()).toBe(0xff8040);
      expect(colored.isUnderline()).not.toBe(0);
      expect(receiver.buffer.normal.getLine(0)!.translateToString(true)).toBe("normal-0");
      expect({ row: receiver.buffer.active.cursorY, col: receiver.buffer.active.cursorX }).toEqual({
        row: 1,
        col: 6,
      });
      expect(receiver.modes).toMatchObject({
        applicationCursorKeysMode: true,
        bracketedPasteMode: true,
        wraparoundMode: false,
        mouseTrackingMode: "vt200",
      });
      const modes = new TerminalInputModeTracker();
      modes.feed(ansi + inputModes.getPreamble());
      expect(modes.getState()).toMatchObject({
        kittyKeyboardFlags: 1,
        win32InputMode: true,
        applicationCursorKeys: true,
        bracketedPaste: true,
      });
    } finally {
      receiver.dispose();
      terminal.dispose();
    }
  },
);

it.each([
  { name: "SGR", modes: "\x1b[?1006h", wheel: "\x1b[<64;10;5M" },
  { name: "SGR pixels", modes: "\x1b[?1016h", wheel: "\x1b[<64;80;90M" },
  { name: "disabled SGR", modes: "\x1b[?1006h\x1b[?1006l", wheel: "\x1b[M`*%" },
])("preserves $name wheel reports across repeated terminal replays", async (input) => {
  const source = new xterm.Terminal({ rows: 10, cols: 80, allowProposedApi: true });
  const receiver = new xterm.Terminal({ rows: 10, cols: 80, allowProposedApi: true });
  const serialize = createTerminalSerializer(source);
  const wheel = {
    button: 4,
    action: 0,
    col: 10,
    row: 5,
    x: 80,
    y: 90,
    ctrl: false,
    alt: false,
    shift: false,
  };
  // Mouse encoding is not exposed by xterm's public modes API.
  const mouse = (
    receiver as unknown as {
      _core: {
        mouseStateService: {
          encodeMouseEvent(event: typeof wheel): string;
        };
      };
    }
  )._core.mouseStateService;
  try {
    await new Promise<void>((resolve) =>
      source.write("\x1b[?1049h\x1b[?1002h" + input.modes + "TRANSCRIPT", resolve),
    );
    for (let replay = 0; replay < 2; replay++) {
      receiver.reset();
      await new Promise<void>((resolve) => receiver.write(serialize(), resolve));
      expect(receiver.buffer.active.type).toBe("alternate");
      expect(receiver.modes.mouseTrackingMode).toBe("drag");
      expect(mouse.encodeMouseEvent(wheel)).toBe(input.wheel);
    }
  } finally {
    receiver.dispose();
    source.dispose();
  }
});

it.each([
  { name: "unset", presentation: "", style: undefined, visible: true },
  {
    name: "reset to client default",
    presentation: "\x1b[5 q\x1b[0 q",
    style: undefined,
    visible: true,
  },
  { name: "unset hidden", presentation: "\x1b[?25l", style: undefined, visible: false },
  ...[1, 2, 3, 4, 5, 6].map((style) => ({
    name: `explicit style ${style}`,
    presentation: `\x1b[${style} q\x1b[?25l`,
    style,
    visible: false,
  })),
])("replays cursor presentation without replacing client defaults ($name)", async (input) => {
  const session = trackSession(
    await createTerminal({
      cwd: realpathSync(tmpdir()),
      workspaceId: "cursor-presentation",
      command: process.execPath,
      args: [
        "-e",
        `process.stdout.write(${JSON.stringify(input.presentation + "CURSOR-READY\r\n")});setInterval(()=>{},1000)`,
      ],
    }),
  );
  await waitForLines(session, ["CURSOR-READY"]);
  const { data } = session.serializeReplay();

  const replayed = await replayCursorPresentation(data);

  expect(replayed.styles).toEqual(input.style === undefined ? [] : [input.style]);
  expect(replayed.visible).toBe(input.visible);
});

it("captures input modes at the same committed cut as serialized bytes", async () => {
  const session = trackSession(
    await createTerminal({
      cwd: realpathSync(tmpdir()),
      workspaceId: "mode-cut",
      rows: 4,
      cols: 80,
      command: process.execPath,
      args: [
        "-e",
        'process.stdin.on("data",()=>process.stdout.write("x".repeat(1024*1024)+"\x1b[?1hMODE-CUT"));setInterval(()=>{},1000)',
      ],
    }),
  );
  const mismatches: string[] = [];
  let completed!: () => void;
  const output = new Promise<void>((resolve) => {
    completed = resolve;
  });
  const unsubscribe = session.subscribe((message) => {
    if (message.type !== "output") return;
    if (session.getReplayPreamble().includes("\x1b[?1h")) {
      const cut = session.serializeReplay({ scrollbackLines: 0 });
      if (!new TextDecoder().decode(cut.data).includes("\x1b[?1h"))
        mismatches.push(cut.metadata.replayPreamble);
    }
    if (message.data.includes("MODE-CUT")) completed();
  });
  try {
    session.send({ type: "input", data: "go\r" });
    await Promise.race([
      output,
      delay(5000).then(() => {
        throw new Error("mode cut did not complete");
      }),
    ]);
    expect(mismatches).toEqual([]);
  } finally {
    unsubscribe();
  }
});

it.each(
  [false, true].flatMap((alternate) => [
    {
      alternate,
      pendingWrap: false,
      position: "\x1b[3;16H",
      cursor: { row: 2, col: 15 },
      after: { row: 2, col: 16 },
    },
    {
      alternate,
      pendingWrap: true,
      position: "",
      cursor: { row: 0, col: 16 },
      after: { row: 1, col: 1 },
    },
  ]),
)(
  "replays a full-width row without losing cursor state ($alternate, pendingWrap=$pendingWrap)",
  async (input) => {
    const source = new xterm.Terminal({
      rows: 4,
      cols: 16,
      scrollback: 10000,
      allowProposedApi: true,
    });
    const serialize = createTerminalSerializer(source);
    const receiver = new xterm.Terminal({
      rows: 4,
      cols: 16,
      scrollback: 10000,
      allowProposedApi: true,
    });
    try {
      await new Promise<void>((resolve) =>
        source.write(
          (input.alternate ? "\x1b[?1049h" : "") + "x".repeat(16) + input.position,
          resolve,
        ),
      );
      expect({ row: source.buffer.active.cursorY, col: source.buffer.active.cursorX }).toEqual(
        input.cursor,
      );
      await new Promise<void>((resolve) => receiver.write(serialize(), resolve));
      expect({ row: receiver.buffer.active.cursorY, col: receiver.buffer.active.cursorX }).toEqual(
        input.cursor,
      );
      await new Promise<void>((resolve) => receiver.write("Z", resolve));
      expect({ row: receiver.buffer.active.cursorY, col: receiver.buffer.active.cursorX }).toEqual(
        input.after,
      );
    } finally {
      receiver.dispose();
      source.dispose();
    }
  },
);

it.each([false, true])(
  "replays the observed PTY projection including startup modes (alternate=%s)",
  async (alternate) => {
    const gate = createManagedTempDir("terminal-projection-");
    const release = join(gate, "output");
    const content =
      Array.from({ length: 8 }, (_, i) => `normal-${i}\r\n`).join("") +
      (alternate ? "\x1b[?1049h\x1b[H" : "") +
      "\x1b[38;2;255;128;64;4m界é🙂\x1b[0m\r\nVIEW-READY\x1b[?1h\x1b[?2004h\x1b[>1u\x1b[?9001h\x1b[?7l\x1b[?1000h\x1b[5 q\x1b[?25l\x1b[2;7H";
    const session = trackSession(
      await createTerminal({
        cwd: realpathSync(tmpdir()),
        workspaceId: "projection",
        rows: 4,
        cols: 16,
        command: process.execPath,
        args: [
          "-e",
          `const fs=require("node:fs");let sent=false;
      function emit(){if(!sent&&fs.existsSync(${JSON.stringify(release)})){sent=true;watcher.close();process.stdout.write(${JSON.stringify(content)});}}
      const watcher=fs.watch(${JSON.stringify(gate)},emit);emit();setInterval(()=>{},1000);`,
        ],
      }),
    );
    const bootstrap = session.serializeReplay();
    const output: string[] = [];
    const unsubscribe = session.subscribe((message) => {
      if (message.type === "output") output.push(message.data);
    });
    const reference = new xterm.Terminal({
      rows: 4,
      cols: 16,
      scrollback: 10000,
      allowProposedApi: true,
    });
    const receiver = new xterm.Terminal({
      rows: 4,
      cols: 16,
      scrollback: 10000,
      allowProposedApi: true,
    });
    try {
      await new Promise<void>((resolve) => reference.write(bootstrap.data, resolve));
      await new Promise<void>((resolve) =>
        reference.write(bootstrap.metadata.replayPreamble, resolve),
      );
      writeFileSync(release, "release");
      const deadline = Date.now() + 5000;
      while (!session.captureLines().lines.some((line) => line.includes("VIEW-READY"))) {
        if (Date.now() > deadline) throw new Error("PTY did not render fixture output");
        await delay(20);
      }
      // Bootstrap and these committed output events cover precisely this source cut.
      // Program bytes are not the oracle: ConPTY consumes modes and renders cells.
      const replay = session.serializeReplay();
      const committed = output.join("");
      await new Promise<void>((resolve) => reference.write(committed, resolve));
      await new Promise<void>((resolve) => receiver.write(replay.data, resolve));
      await new Promise<void>((resolve) => receiver.write(replay.metadata.replayPreamble, resolve));
      const text = (terminal: typeof receiver) =>
        Array.from({ length: terminal.buffer.active.length }, (_, i) =>
          terminal.buffer.active.getLine(i)!.translateToString(true).trimEnd(),
        );
      expect(text(receiver)).toEqual(text(reference));
      expect(text(receiver).join("\n")).toContain("界é🙂");
      expect(text(receiver).join("\n")).toContain("VIEW-READY");
      expect(receiver.buffer.active.type).toBe(alternate ? "alternate" : "normal");
      expect({ row: receiver.buffer.active.cursorY, col: receiver.buffer.active.cursorX }).toEqual({
        row: reference.buffer.active.cursorY,
        col: reference.buffer.active.cursorX,
      });
      expect(receiver.modes).toEqual(reference.modes);
      const expectedModes = new TerminalInputModeTracker();
      expectedModes.feed(bootstrap.metadata.replayPreamble + committed);
      const actualModes = new TerminalInputModeTracker();
      actualModes.feed(new TextDecoder().decode(replay.data) + replay.metadata.replayPreamble);
      expect(actualModes.getState()).toEqual(expectedModes.getState());
    } finally {
      unsubscribe();
      receiver.dispose();
      reference.dispose();
    }
  },
);

describe("exitOutputLines", () => {
  const recentOutput = "building\r\n\x1b[31mfailed\x1b[0m\r\n";

  it("uses the emulator's lines when it has them", () => {
    expect(
      exitOutputLines({ readEmulatorLines: () => ["screen"], recentOutput, limit: 5 }),
    ).toEqual(["screen"]);
  });

  it("falls back to recent output when the emulator has nothing", () => {
    expect(exitOutputLines({ readEmulatorLines: () => [], recentOutput, limit: 5 })).toEqual([
      "building",
      "failed",
    ]);
  });

  it("asks the emulator for, and keeps from recent output, the same number of lines", () => {
    const asked: number[] = [];
    const fromEmulator = exitOutputLines({
      readEmulatorLines: (limit) => {
        asked.push(limit);
        return [];
      },
      recentOutput,
      limit: 1,
    });

    expect(asked).toEqual([1]);
    expect(fromEmulator).toEqual(["failed"]);
  });

  it("falls back to recent output when the emulator trapped while reading", () => {
    expect(
      exitOutputLines({
        readEmulatorLines: () => {
          throw new WebAssembly.RuntimeError("unreachable");
        },
        recentOutput,
        limit: 5,
      }),
    ).toEqual(["building", "failed"]);
  });
});
