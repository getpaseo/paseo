import { expectPaletteColor, readTerminalState } from "./test-utils/terminal-state.js";
import type { TerminalState } from "@getpaseo/protocol/messages";
// POSIX-only: node-pty + POSIX shell assertions
/* eslint-disable max-nested-callbacks */
import { describe, it, expect, afterEach } from "vitest";
import { isPlatform } from "../test-utils/platform.js";
import {
  buildTerminalEnvironment,
  createTerminal,
  resolveZshShellIntegrationDir,
  type LocalTerminalSession as TerminalSession,
} from "./terminal.js";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir, userInfo } from "node:os";

const hasZsh = existsSync("/bin/zsh");

if (isPlatform("win32") && !process.env.ComSpec && !process.env.COMSPEC) {
  process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
}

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

  const lines = getLines(await readTerminalState(session)).filter((line) => line.length > 0);
  throw new Error(
    `Timeout waiting for terminal state predicate to match.\nScreen:\n${lines.join("\n")}`,
  );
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

const sessions: TerminalSession[] = [];

const temporaryDirs: string[] = [];

afterEach(async () => {
  for (const session of sessions) {
    await session.killAndWait();
  }
  sessions.length = 0;
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function trackSession(session: TerminalSession): TerminalSession {
  sessions.push(session);
  return session;
}

const DA_HELPER_SCRIPT = `process.stdin.setRawMode(true);
process.stdin.resume();
let buf = "";
const timer = setTimeout(() => {
  process.stdout.write("DA_TIMEOUT\\n");
  process.exit(2);
}, 2500);
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("binary");
  const m = buf.match(/\\x1b\\[\\?[\\d;]+c/);
  if (m) {
    clearTimeout(timer);
    process.stdout.write("DA_OK:" + m[0].slice(1) + "\\n");
    process.exit(0);
  }
});
process.stdout.write("\\x1b[c");
`;

// Waits for the first Kitty reply, then asks DSR 5. Its answer arrives after every reply the
// query produced, so the count does not depend on how long the terminal takes.
const KITTY_QUERY_HELPER_SCRIPT = `process.stdin.setRawMode(true);
process.stdin.resume();
let buf = "";
let sentinelSent = false;
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("binary");
  const kittyReply = /\\x1b\\[\\?\\d+u/g;
  if (!sentinelSent && kittyReply.test(buf)) {
    sentinelSent = true;
    process.stdout.write("\\x1b[5n");
  }
  const sentinel = buf.indexOf("\\x1b[0n");
  if (sentinel === -1) {
    return;
  }
  const replies = buf.slice(0, sentinel).match(/\\x1b\\[\\?\\d+u/g) ?? [];
  process.stdout.write("KITTY_REPLIES:" + replies.length + "\\n");
  process.exit(0);
});
process.stdout.write("\\x1b[?u");
`;

const DSR_HELPER_SCRIPT = `process.stdin.setRawMode(true);
process.stdin.resume();
const mode = process.argv[2] || "cursor";
const query = mode === "private-cursor" ? "\\x1b[?6n" : mode === "status" ? "\\x1b[5n" : "\\x1b[6n";
const pattern = mode === "private-cursor" ? /\\x1b\\[\\?(\\d+);(\\d+)(?:;(\\d+))?R/ : mode === "status" ? /\\x1b\\[0n/ : /\\x1b\\[(\\d+);(\\d+)R/;
let buf = "";
const timer = setTimeout(() => {
  process.stdout.write("DSR_TIMEOUT\\n");
  process.exit(2);
}, 2500);
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("binary");
  const match = buf.match(pattern);
  if (!match) {
    return;
  }
  clearTimeout(timer);
  if (mode === "status") {
    process.stdout.write("DSR_OK:status\\n");
  } else {
    process.stdout.write("DSR_OK:" + match[1] + ":" + match[2] + (match[3] ? ":" + match[3] : "") + "\\n");
  }
  process.exit(0);
});
process.stdout.write(query);
`;

const OSC_COLOR_HELPER_SCRIPT = `process.stdin.setRawMode(true);
process.stdin.resume();
const code = process.argv[2];
let buf = "";
const timer = setTimeout(() => {
  process.stdout.write("OSC_COLOR_TIMEOUT\\n");
  process.exit(2);
}, 2500);
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("binary");
  const match = buf.match(new RegExp("\\\\x1b\\\\](" + code + ";rgb:[0-9a-f/]+)\\\\x1b\\\\\\\\"));
  if (!match) {
    return;
  }
  clearTimeout(timer);
  process.stdout.write("OSC_COLOR_OK:" + code + ":ESC]" + match[1] + "\\n");
  process.exit(0);
});
process.stdout.write("\\x1b]" + code + ";?\\x07");
`;

const COLOR_SCHEME_HELPER_SCRIPT = `process.stdin.setRawMode(true);
process.stdin.resume();
const mode = process.argv[2];
let buf = "";
const timer = setTimeout(() => {
  process.stdout.write("SCHEME_TIMEOUT:" + buf.replace(/\\x1b/g, "ESC") + "\\n");
  process.exit(2);
}, 4000);
if (mode === "query") {
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("binary");
    const match = buf.match(/\\x1b\\[\\?997;([12])n/);
    if (!match) return;
    clearTimeout(timer);
    process.stdout.write("SCHEME_QUERY_OK:" + match[1] + "\\n");
    process.exit(0);
  });
  process.stdout.write("\\x1b[?996n");
} else if (mode === "decrqm") {
  let stage = 0;
  let before = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("binary");
    if (stage === 0) {
      const m = buf.match(/\\x1b\\[\\?2031;(\\d)\\$y/);
      if (!m) return;
      before = m[1];
      buf = "";
      stage = 1;
      process.stdout.write("\\x1b[?2031h\\x1b[?2031$p");
    } else if (stage === 1) {
      const m = buf.match(/\\x1b\\[\\?2031;(\\d)\\$y/);
      if (!m) return;
      clearTimeout(timer);
      process.stdout.write("DECRQM_OK:" + before + ":" + m[1] + "\\n");
      process.exit(0);
    }
  });
  process.stdout.write("\\x1b[?2031$p");
} else if (mode === "watch") {
  const reports = [];
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("binary");
    if (buf.includes("D")) {
      buf = buf.replaceAll("D", "");
      process.stdout.write("\\x1b[?2031l");
      process.stdout.write("SCHEME_DISABLED\\n");
    }
    if (buf.includes("Q")) {
      clearTimeout(timer);
      process.stdout.write("SCHEME_DONE:" + reports.join(",") + "\\n");
      process.exit(0);
    }
    let match;
    while ((match = buf.match(/\\x1b\\[\\?997;([12])n/))) {
      reports.push(match[1]);
      process.stdout.write("SCHEME_EVENT:" + match[1] + "\\n");
      buf = buf.slice(match.index + match[0].length);
    }
  });
  process.stdout.write("\\x1b[?2031hSCHEME_WATCH_READY\\n");
}
`;

/** Stages a node script a foreground program runs inside the terminal; removed with the temporary dirs. */
function writeHelper(prefix: string, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  const path = join(dir, "helper.cjs");
  writeFileSync(path, script);
  return path;
}

function waitForOutputLine(session: TerminalSession, line: string): Promise<TerminalState> {
  return waitForState(session, (state) => getLines(state).includes(line));
}

function isDaOkLine(line: string): boolean {
  return line.startsWith("DA_OK:");
}

function isDsrOkLine(line: string): boolean {
  return line.startsWith("DSR_OK:");
}

function hasDaOkLine(state: TerminalState): boolean {
  return getLines(state).some(isDaOkLine);
}

function hasDsrOkLine(state: TerminalState): boolean {
  return getLines(state).some(isDsrOkLine);
}

function lastNonEmptyLineIsPrompt(state: TerminalState): boolean {
  const last =
    getLines(state)
      .toReversed()
      .find((line) => line.length > 0) ?? "";
  return last === "$";
}

// Type a command only once the shell shows its prompt. Typed ahead while the
// previous helper still runs, its output lands on the prompt row ("$ OK:...").
async function runAtPrompt(session: TerminalSession, command: string): Promise<void> {
  await waitForState(session, lastNonEmptyLineIsPrompt);
  session.send({ type: "input", data: `${command}\r` });
}

function removeZshShellIntegrationRuntimeDir(): void {
  rmSync(join(tmpdir(), `${userInfo().username || "unknown"}-paseo-zsh-${process.pid}`), {
    recursive: true,
    force: true,
  });
}

describe.skipIf(isPlatform("win32"))("terminal POSIX-only", () => {
  it("sets zsh wrapper env when spawning zsh", () => {
    const resolvedEnv = buildTerminalEnvironment({
      shell: "/bin/zsh",
      env: {
        HOME: "/tmp/paseo-home",
        ZDOTDIR: "/tmp/paseo-zdotdir",
      },
    });

    expect(resolvedEnv.TERM).toBe("xterm-256color");
    expect(resolvedEnv.TERM_PROGRAM).toBe("kitty");
    expect(resolvedEnv.PASEO_ZSH_ZDOTDIR).toBe("/tmp/paseo-zdotdir");
    expect(resolvedEnv.ZDOTDIR).toBe(
      join(tmpdir(), `${userInfo().username || "unknown"}-paseo-zsh-${process.pid}`),
    );
    expect(existsSync(join(resolvedEnv.ZDOTDIR, ".zshenv"))).toBe(true);
    expect(existsSync(join(resolvedEnv.ZDOTDIR, "paseo-integration.zsh"))).toBe(true);
  });

  it("reuses zsh shell integration copied from read-only source files", () => {
    const integrationSourceDir = mkdtempSync(join(tmpdir(), "paseo-zsh-readonly-source-"));
    const tmpHome = mkdtempSync(join(tmpdir(), "paseo-zsh-readonly-home-"));
    temporaryDirs.push(integrationSourceDir, tmpHome);
    cpSync(resolveZshShellIntegrationDir(), integrationSourceDir, { recursive: true });
    chmodSync(join(integrationSourceDir, ".zshenv"), 0o444);
    chmodSync(join(integrationSourceDir, "paseo-integration.zsh"), 0o444);
    removeZshShellIntegrationRuntimeDir();

    const buildEnvironment = () =>
      buildTerminalEnvironment({
        shell: "/bin/zsh",
        env: { HOME: tmpHome },
        zshShellIntegrationDir: integrationSourceDir,
      });

    buildEnvironment();

    expect(buildEnvironment).not.toThrow();
  });

  describe("send input", () => {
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

    it("executes multiple commands sequentially", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: "echo first\r" });
      await waitForLines(session, ["$ echo first", "first", "$"]);

      session.send({ type: "input", data: "echo second\r" });
      await waitForLines(session, ["$ echo first", "first", "$ echo second", "second", "$"]);

      const state = await readTerminalState(session);
      expect(getRowText(state, 0)).toBe("$ echo first");
      expect(getRowText(state, 1)).toBe("first");
      expect(getRowText(state, 2)).toBe("$ echo second");
      expect(getRowText(state, 3)).toBe("second");
      expect(getRowText(state, 4)).toBe("$");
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

  describe("terminal title", () => {
    it.skipIf(!hasZsh)("restores the user's ZDOTDIR through the zsh wrapper", async () => {
      const homeDir = mkdtempSync(join(tmpdir(), "terminal-zsh-home-"));
      temporaryDirs.push(homeDir);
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
      const packageRoot = mkdtempSync(join(tmpdir(), "terminal-title-script-"));
      temporaryDirs.push(packageRoot);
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
      expect(session.getTitle()).toBe("typecheck");
    });

    it("emits command completion from VS Code OSC 633 without visible output", async () => {
      const packageRoot = mkdtempSync(join(tmpdir(), "terminal-command-finished-"));
      temporaryDirs.push(packageRoot);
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
      const packageRoot = mkdtempSync(join(tmpdir(), "terminal-command-finished-malformed-"));
      temporaryDirs.push(packageRoot);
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
      const homeDir = mkdtempSync(join(tmpdir(), "terminal-zsh-integration-home-"));
      temporaryDirs.push(homeDir);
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
      const homeDir = mkdtempSync(join(tmpdir(), "terminal-zsh-packaged-home-"));
      temporaryDirs.push(homeDir);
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

    it.skipIf(!hasZsh)("emits zsh shell integration command completion", async () => {
      const homeDir = mkdtempSync(join(tmpdir(), "terminal-zsh-command-finished-home-"));
      temporaryDirs.push(homeDir);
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
  });

  describe("colors", () => {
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

    it("captures 256 color codes (mode 2)", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ ", TERM: "xterm-256color" },
        }),
      );

      await waitForLines(session, ["$"]);

      // \033[38;5;208m = 256-color orange (color 208)
      session.send({ type: "input", data: "printf '\\033[38;5;208mORG\\033[0m'\r" });

      await waitForLines(session, ["$ printf '\\033[38;5;208mORG\\033[0m'", "ORG$"]);

      const state = await readTerminalState(session);
      const outputRow = state.grid[1];

      // Check O cell
      expect(outputRow[0].char).toBe("O");
      expect(outputRow[0].fg).toBe(208); // 256-color index
      expect(outputRow[0].fgMode).toBe(2); // Mode 2 = 256 colors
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

  describe("subscribe", () => {
    it("receives readiness on initial subscription", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: realpathSync(tmpdir()),
        }),
      );

      const messages: Array<{ type: string }> = [];
      const unsubscribe = session.subscribe((msg) => {
        messages.push(msg);
      });

      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(messages.length).toBeGreaterThan(0);
      expect(messages[0].type).toBe("snapshotReady");

      unsubscribe();
    });

    it("receives output messages on updates without replay snapshots", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);

      const messages: Array<{ type: string }> = [];
      const unsubscribe = session.subscribe((msg) => {
        messages.push(msg);
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      messages.length = 0;

      session.send({ type: "input", data: "echo test\r" });

      await waitForLines(session, ["$ echo test", "test", "$"]);

      expect(messages.some((message) => message.type === "output")).toBe(true);
      expect(
        messages.every((message) => message.type === "output" || message.type === "titleChange"),
      ).toBe(true);

      unsubscribe();
    });

    it("keeps resize updates in the live observation lifecycle", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
          rows: 24,
          cols: 80,
        }),
      );

      const messages: Array<{ type: string }> = [];
      const unsubscribe = session.subscribe((msg) => {
        messages.push(msg);
      });

      await new Promise((resolve) => setTimeout(resolve, 100));
      messages.length = 0;

      session.send({ type: "resize", rows: 30, cols: 100 });
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(
        messages.every((message) => message.type === "output" || message.type === "titleChange"),
      ).toBe(true);
      expect(session.getSize()).toEqual({ rows: 30, cols: 100 });

      unsubscribe();
    });

    it("emits output only after text capture reflects the new data", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);
      const outputSeenInState = new Promise<boolean>((resolve) => {
        const unsubscribe = session.subscribe((message) => {
          if (message.type !== "output" || !message.data.includes("state-after-output")) {
            return;
          }
          unsubscribe();
          const stateText = session.captureLines().lines.join("\n");
          resolve(stateText.includes("state-after-output"));
        });
      });

      session.send({ type: "input", data: "echo state-after-output\r" });
      expect(await outputSeenInState).toBe(true);
    });

    it("unsubscribe stops receiving messages", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);

      const messages: Array<{ type: string }> = [];
      const unsubscribe = session.subscribe((msg) => {
        messages.push(msg);
      });

      unsubscribe();
      messages.length = 0;

      session.send({ type: "input", data: "echo after\r" });
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(messages.length).toBe(0);
    });
  });

  describe("terminal protocol queries", () => {
    it("delivers a DA1 reply to a foreground app on stdin", async () => {
      const helperPath = writeHelper("terminal-da-helper-", DA_HELPER_SCRIPT);

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );
      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: `${process.execPath} ${helperPath}\r` });
      const state = await waitForState(session, hasDaOkLine);

      const ack = getLines(state).find(isDaOkLine) ?? "";
      expect(ack).toMatch(/^DA_OK:\[\?[\d;]+c$/);
    });

    it("answers a Kitty keyboard query from a foreground app exactly once", async () => {
      const helperPath = writeHelper("terminal-kitty-helper-", KITTY_QUERY_HELPER_SCRIPT);
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );
      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: `${process.execPath} ${helperPath}\r` });
      const state = await waitForState(session, (candidate) =>
        getLines(candidate).some((line) => line.startsWith("KITTY_REPLIES:")),
      );

      expect(getLines(state)).toContain("KITTY_REPLIES:1");
    });

    it("does not echo DA1 replies onto the prompt after the foreground app exits", async () => {
      const helperPath = writeHelper("terminal-da-cleanup-", DA_HELPER_SCRIPT);

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );
      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: `${process.execPath} ${helperPath}\r` });
      await waitForState(session, hasDaOkLine);
      await waitForState(session, lastNonEmptyLineIsPrompt);
    });

    it("delivers public DSR cursor-position replies to a foreground app on stdin", async () => {
      const helperPath = writeHelper("terminal-dsr-helper-", DSR_HELPER_SCRIPT);

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );
      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: `${process.execPath} ${helperPath} cursor\r` });
      const state = await waitForState(session, hasDsrOkLine);

      const ack = getLines(state).find(isDsrOkLine) ?? "";
      expect(ack).toMatch(/^DSR_OK:\d+:\d+$/);
    });

    it("delivers private DECXCPR cursor-position replies to a foreground app on stdin", async () => {
      const helperPath = writeHelper("terminal-dsr-private-helper-", DSR_HELPER_SCRIPT);
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );
      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: `${process.execPath} ${helperPath} private-cursor\r` });
      const state = await waitForState(session, hasDsrOkLine);

      // libghostty-vt includes the VT420 page number in DECXCPR replies.
      const ack = getLines(state).find(isDsrOkLine) ?? "";
      expect(ack).toMatch(/^DSR_OK:\d+:\d+:1$/);
    });

    it("delivers DSR terminal-status replies to a foreground app on stdin", async () => {
      const helperPath = writeHelper("terminal-dsr-status-helper-", DSR_HELPER_SCRIPT);

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );
      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: `${process.execPath} ${helperPath} status\r` });
      const state = await waitForState(session, hasDsrOkLine);

      const ack = getLines(state).find(isDsrOkLine) ?? "";
      expect(ack).toBe("DSR_OK:status");
    });

    it("delivers OSC 11 background-color replies to a foreground app on stdin", async () => {
      const helperPath = writeHelper("terminal-osc11-helper-", OSC_COLOR_HELPER_SCRIPT);

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );
      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: `${process.execPath} ${helperPath} 11\r` });
      await waitForOutputLine(session, "OSC_COLOR_OK:11:ESC]11;rgb:0b0b/0b0b/0b0b");
    });

    it("reports the terminal creation palette for OSC 10/11/12 queries and sets COLORFGBG", async () => {
      const colors = {
        foreground: "#112233",
        background: "#abcdef",
        cursor: "#445566",
      };
      const helperPath = writeHelper("terminal-osc-all-helper-", OSC_COLOR_HELPER_SCRIPT);
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
          defaultColors: colors,
        }),
      );
      await waitForLines(session, ["$"]);

      await runAtPrompt(session, 'echo "CFGBG=$COLORFGBG"');
      await waitForOutputLine(session, "CFGBG=0;15");

      for (const [code, expected] of [
        [10, "rgb:1111/2222/3333"],
        [11, "rgb:abab/cdcd/efef"],
        [12, "rgb:4444/5555/6666"],
      ] as const) {
        await runAtPrompt(session, `${process.execPath} ${helperPath} ${code}`);
        const state = await waitForState(session, (candidate) =>
          getLines(candidate).some((line) => line.startsWith(`OSC_COLOR_OK:${code}:`)),
        );
        const ack = getLines(state).find((line) => line.startsWith(`OSC_COLOR_OK:${code}:`)) ?? "";
        expect(ack).toBe(`OSC_COLOR_OK:${code}:ESC]${code};${expected}`);
      }
    });

    it("composites translucent terminal colors before reporting OSC queries", async () => {
      const colors = {
        foreground: "#33669980",
        background: "#112233cc",
        cursor: "#abcdef40",
      };
      const helperPath = writeHelper("terminal-osc-alpha-helper-", OSC_COLOR_HELPER_SCRIPT);
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
          defaultColors: colors,
        }),
      );
      await waitForLines(session, ["$"]);

      for (const [code, response] of [
        [10, "rgb:2222/4242/6262"],
        [11, "rgb:1010/1d1d/2b2b"],
        [12, "rgb:3737/4949/5c5c"],
      ] as const) {
        await runAtPrompt(session, `${process.execPath} ${helperPath} ${code}`);
        const state = await waitForState(session, (candidate) =>
          getLines(candidate).some((line) => line.startsWith(`OSC_COLOR_OK:${code}:`)),
        );
        const ack = getLines(state).find((line) => line.startsWith(`OSC_COLOR_OK:${code}:`)) ?? "";
        expect(ack).toBe(`OSC_COLOR_OK:${code}:ESC]${code};${response}`);
      }
    });

    it("updates OSC 10/11/12, answers DSR 996/997 + DECRQM 2031, and emits DEC 2031 polarity changes live", async () => {
      const oscHelper = writeHelper("terminal-osc-live-helper-", OSC_COLOR_HELPER_SCRIPT);
      const schemeHelper = writeHelper("terminal-scheme-live-helper-", COLOR_SCHEME_HELPER_SCRIPT);
      const light = { foreground: "#1a1a1e", background: "#ffffff", cursor: "#1a1a1e" };
      const dark = { foreground: "#fafafa", background: "#181b1a", cursor: "#fafafa" };

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
          defaultColors: light,
        }),
      );
      await waitForLines(session, ["$"]);

      // DSR 996 query reports light (2) initially
      await runAtPrompt(session, `${process.execPath} ${schemeHelper} query`);
      await waitForOutputLine(session, "SCHEME_QUERY_OK:2");

      // DECRQM 2031 reports reset (2) before enabling and set (1) after enabling
      await runAtPrompt(session, `${process.execPath} ${schemeHelper} decrqm`);
      await waitForOutputLine(session, "DECRQM_OK:2:1");

      // Start mode 2031 watcher
      await runAtPrompt(session, `${process.execPath} ${schemeHelper} watch`);
      await waitForOutputLine(session, "SCHEME_WATCH_READY");

      // Same polarity update (another light palette) does NOT emit a 997 report
      session.send({
        type: "palette",
        defaultColors: { foreground: "#111111", background: "#fafafa", cursor: "#111111" },
      });
      // Flip light -> dark emits CSI ? 997 ; 1 n
      session.send({ type: "palette", defaultColors: dark });
      await waitForOutputLine(session, "SCHEME_EVENT:1");

      // Flip dark -> light emits CSI ? 997 ; 2 n
      session.send({ type: "palette", defaultColors: light });
      await waitForOutputLine(session, "SCHEME_EVENT:2");

      // Disable mode 2031, flip to dark again, confirm no third event is emitted
      session.send({ type: "input", data: "D" });
      await waitForOutputLine(session, "SCHEME_DISABLED");
      session.send({ type: "palette", defaultColors: dark });
      session.send({ type: "input", data: "Q" });
      await waitForOutputLine(session, "SCHEME_DONE:1,2");

      // Subsequent OSC 11 and DSR 996 queries immediately reflect the updated dark palette
      await runAtPrompt(session, `${process.execPath} ${oscHelper} 11`);
      await waitForOutputLine(session, "OSC_COLOR_OK:11:ESC]11;rgb:1818/1b1b/1a1a");

      await runAtPrompt(session, `${process.execPath} ${schemeHelper} query`);
      await waitForOutputLine(session, "SCHEME_QUERY_OK:1");
    });
  });

  describe("stream snapshots", () => {
    it("streams raw output messages without replay metadata", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);

      const outputMessages: string[] = [];
      const unsubscribe = session.subscribe((message) => {
        if (message.type !== "output") {
          return;
        }
        outputMessages.push(message.data);
      });

      session.send({ type: "input", data: "echo raw-stream\r" });
      await waitForLines(session, ["$ echo raw-stream", "raw-stream", "$"]);

      expect(outputMessages.join("")).toContain("raw-stream");

      unsubscribe();
    });

    it("announces readiness for a fresh replay instead of replaying raw live output", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);

      session.send({ type: "input", data: "echo before-detach\r" });
      await waitForLines(session, ["$ echo before-detach", "before-detach", "$"]);

      session.send({ type: "input", data: "echo after-detach\r" });
      await waitForLines(session, [
        "$ echo before-detach",
        "before-detach",
        "$ echo after-detach",
        "after-detach",
        "$",
      ]);

      let ready!: () => void;
      const readiness = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const unsubscribe = session.subscribe((message) => {
        if (message.type === "snapshotReady") ready();
      });
      await readiness;
      const state = await readTerminalState(session);
      const text = [...state.scrollback, ...state.grid].map(rowToText).join("\n");
      expect(text).toContain("before-detach");
      expect(text).toContain("after-detach");
      unsubscribe();
    });
  });

  describe("ANSI replay observation", () => {
    it("reconstructs current terminal state from ANSI", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
          rows: 24,
          cols: 80,
        }),
      );

      const state = await readTerminalState(session);

      expect(state.rows).toBe(24);
      expect(state.cols).toBe(80);
      expect(state.grid).toBeDefined();
      expect(state.grid.length).toBe(24);
      expect(state.grid[0].length).toBe(80);
      expect(state.cursor).toBeDefined();
      expect(typeof state.cursor.row).toBe("number");
      expect(typeof state.cursor.col).toBe("number");
    });

    it("grid cells have char and color attributes", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);

      const state = await readTerminalState(session);
      // First cell should be "$"
      expect(state.grid[0][0].char).toBe("$");
      expect(state.grid[0][0]).toHaveProperty("fg");
      expect(state.grid[0][0]).toHaveProperty("bg");
    });
  });

  describe("scrollback", () => {
    it("preserves scrollback buffer", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
          rows: 5,
          cols: 80,
        }),
      );

      await waitForLines(session, ["$"]);

      // seq 1 20 produces 20 lines of output
      // With 5 rows, we expect lines to scroll into scrollback
      session.send({ type: "input", data: "seq 1 20\r" });

      // Wait for command to finish - final prompt appears after "20"
      // In a 5-row terminal, we'll see the last lines plus prompt
      // The visible area will show something like: 17, 18, 19, 20, $
      await waitForLines(session, ["17", "18", "19", "20", "$"]);

      const state = await readTerminalState(session);

      // Scrollback should contain the earlier output
      expect(state.scrollback.length).toBeGreaterThan(0);

      const scrollbackText = state.scrollback.map(rowToText).filter((line) => line.length > 0);

      // The scrollback should contain the command and early numbers
      expect(scrollbackText).toContain("$ seq 1 20");
      expect(scrollbackText).toContain("1");
      expect(scrollbackText).toContain("2");
      expect(scrollbackText).toContain("3");
    });
  });

  describe("kill", () => {
    it("terminates the shell process", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      await waitForLines(session, ["$"]);

      session.kill();

      // Should not throw when trying to get state after kill
      const state = await readTerminalState(session);
      expect(state).toBeDefined();
    });

    it("send after kill is a no-op", async () => {
      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          shell: "/bin/sh",
          env: { PS1: "$ " },
        }),
      );

      session.kill();

      // Should not throw
      session.send({ type: "input", data: "echo test\r" });
    });
  });

  describe("OSC 7501 program status", () => {
    it("answers OSC 7501;? over the real PTY and emits activity transitions", async () => {
      const helper = writeHelper(
        "osc-7501-pty-",
        `process.stdin.setRawMode(true);
process.stdin.resume();
let started = false;
let done = false;
let buf = "";
const timer = setTimeout(() => {
  process.stdout.write("OSC7501_TIMEOUT\\n");
  process.exit(2);
}, 4000);
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("binary");
  if (!started) {
    if (!text.includes("G")) return;
    started = true;
    process.stdout.write("\\x1b]7501;?\\x1b\\\\");
    return;
  }
  if (done) {
    if (text.includes("Q")) {
      clearTimeout(timer);
      process.exit(0);
    }
    return;
  }
  buf += text;
  const expected = "\\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\\x1b\\\\";
  if (!buf.includes(expected)) return;
  done = true;
  process.stdout.write(
    "OSC7501_QUERY_OK\\n" +
      "\\x1b]7501;state=working:app=test\\x1b\\\\" +
      "\\x1b]7501;state=blocked:kind=permission:app=test\\x1b\\\\" +
      "\\x1b]7501;state=done:app=test\\x1b\\\\" +
      "\\x1b]7501;state=idle:app=test\\x1b\\\\" +
      "\\x1b]7501;state=clear\\x1b\\\\"
  );
});
process.stdout.write("OSC7501_READY\\n");
`,
      );

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          command: process.execPath,
          args: [helper],
        }),
      );

      const transitions: Array<{
        state: string | null;
        attentionReason: string | null;
      }> = [];
      session.onActivityChange(({ activity }) => {
        transitions.push({
          state: activity?.state ?? null,
          attentionReason: activity?.attentionReason ?? null,
        });
      });

      await waitForOutputLine(session, "OSC7501_READY");
      session.send({ type: "input", data: "G" });
      await waitForOutputLine(session, "OSC7501_QUERY_OK");
      await waitForState(session, () => transitions.length >= 4);
      session.send({ type: "input", data: "Q" });

      expect(transitions.slice(0, 4)).toEqual([
        { state: "working", attentionReason: null },
        { state: "idle", attentionReason: "needs_input" },
        { state: "idle", attentionReason: "finished" },
        { state: null, attentionReason: null },
      ]);
    });

    it("clears stuck OSC 7501 working on 633;D and 633;A separately while ignoring 133;A", async () => {
      const helper = writeHelper(
        "osc-7501-markers-",
        `process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write("\\x1b]633;C\\x07\\x1b]7501;state=working\\x1b\\\\\\x1b]133;A\\x07AFTER_133A\\n");
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("binary");
  if (text.includes("D")) {
    process.stdout.write("\\x1b]633;D;137\\x07AFTER_633D\\n");
  } else if (text.includes("W")) {
    process.stdout.write("\\x1b]7501;state=working\\x1b\\\\WORKING_AGAIN\\n");
  } else if (text.includes("A")) {
    process.stdout.write("\\x1b]633;A\\x07AFTER_633A\\n");
  } else if (text.includes("Q")) {
    process.exit(0);
  }
});
`,
      );

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          command: process.execPath,
          args: [helper],
        }),
      );

      await waitForOutputLine(session, "AFTER_133A");
      expect(session.getActivity()).toMatchObject({ state: "working" });

      session.send({ type: "input", data: "D" });
      await waitForOutputLine(session, "AFTER_633D");
      expect(session.getActivity()).toBeNull();

      session.send({ type: "input", data: "W" });
      await waitForOutputLine(session, "WORKING_AGAIN");
      expect(session.getActivity()).toMatchObject({ state: "working" });

      session.send({ type: "input", data: "A" });
      await waitForOutputLine(session, "AFTER_633A");
      expect(session.getActivity()).toBeNull();

      session.send({ type: "input", data: "Q" });
    });

    it("suppresses a false finished mark when Ctrl-C precedes idle", async () => {
      const helper = writeHelper(
        "osc-7501-interrupt-",
        `process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write("\\x1b]7501;state=working\\x1b\\\\WORKING_READY\\n");
process.stdin.on("data", (chunk) => {
  if (chunk.includes(3)) {
    process.stdout.write("\\x1b]7501;state=idle\\x1b\\\\INTERRUPTED_IDLE\\n");
  } else if (chunk.toString("binary").includes("Q")) {
    process.exit(0);
  }
});
`,
      );

      const session = trackSession(
        await createTerminal({
          workspaceId: "ws-test",
          cwd: "/tmp",
          command: process.execPath,
          args: [helper],
        }),
      );

      await waitForOutputLine(session, "WORKING_READY");
      expect(session.getActivity()).toMatchObject({ state: "working" });

      session.send({ type: "input", data: "\x03" });
      await waitForOutputLine(session, "INTERRUPTED_IDLE");
      await waitForState(session, () => session.getActivity()?.state === "idle");

      expect(session.getActivity()).toMatchObject({ state: "idle" });
      expect(session.getActivity()?.attentionReason).toBeUndefined();
      session.send({ type: "input", data: "Q" });
    });
  });
});
