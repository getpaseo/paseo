import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLoginShellEnv, type LoginShellEnv } from "./login-shell-env";

const zsh = "/bin/zsh";
const bash = "/bin/bash";
const basePath = "/usr/bin:/bin:/usr/sbin:/sbin";

interface RecordedLog {
  message: string;
  fields: Record<string, unknown>;
}

class RecordingLogger {
  readonly infos: RecordedLog[] = [];
  readonly warnings: RecordedLog[] = [];

  info(message: string, fields: Record<string, unknown>): void {
    this.infos.push({ message, fields });
  }

  warn(message: string, fields: Record<string, unknown>): void {
    this.warnings.push({ message, fields });
  }
}

const APPLIED = [
  "[login-shell-env] start",
  "[login-shell-env] attempt applied",
  "[login-shell-env] applied",
];
const FAILED = [
  "[login-shell-env] attempt failed; retrying",
  "[login-shell-env] attempt failed",
  "[login-shell-env] failed; keeping inherited env",
];

function messages(logs: RecordedLog[]): string[] {
  return logs.map((entry) => entry.message);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function waitUntil(condition: () => boolean): Promise<void> {
  return vi.waitFor(() => expect(condition()).toBe(true), { timeout: 10_000, interval: 10 });
}

function waitUntilExited(pids: number[]): Promise<void> {
  return waitUntil(() => !pids.some(isAlive));
}

// Real shells need time to start on a busy runner.
describe.skipIf(process.platform === "win32")("login shell env", { timeout: 20_000 }, () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let logger: RecordingLogger;
  let started: LoginShellEnv[];

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paseo-login-shell-env-"));
    env = { HOME: home, USER: "paseo-test", LOGNAME: "paseo-test", PATH: basePath };
    logger = new RecordingLogger();
    started = [];
  });

  afterEach(async () => {
    for (const loginShellEnv of started) loginShellEnv.cancel();
    await rm(home, { recursive: true, force: true });
  });

  function start(platform?: NodeJS.Platform): LoginShellEnv {
    const loginShellEnv = createLoginShellEnv({ env, logger, platform });
    started.push(loginShellEnv);
    loginShellEnv.start();
    return loginShellEnv;
  }

  /**
   * Installs a shell whose `body` runs in place of the user's startup files. `$command` is the
   * command Paseo asked for, and `$1` is `-i` only in the interactive attempt.
   */
  async function useShell(body: string): Promise<void> {
    const shell = path.join(home, "test-shell");
    await writeFile(shell, `#!/bin/sh\nfor command; do :; done\n${body}\n`);
    await chmod(shell, 0o755);
    env.SHELL = shell;
  }

  async function pidsWrittenTo(file: string): Promise<number[]> {
    const written = () => {
      const lines = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
      return lines.length === 2 ? lines : null;
    };
    await waitUntil(() => written() !== null);
    return (written() ?? []).map(Number);
  }

  /** Writes the shell's own pid and its child's, then never finishes on its own. */
  const hangWithChild = 'sleep 600 & printf "%s\\n" "$$" "$!" > "$HOME/pids"; wait; sleep 600';

  it("applies the interactive env without retrying", async () => {
    await useShell('PATH="/interactive/bin:$PATH" exec /bin/sh -c "$command"');

    await start().whenReady();

    expect(env.PATH).toBe(`/interactive/bin:${basePath}`);
    expect(messages(logger.infos)).toEqual(APPLIED);
    expect(logger.infos[1]?.fields).toMatchObject({
      attemptKind: "interactive",
      shellArgs: ["-i", "-l", "-c"],
      timeoutMs: 15_000,
    });
    expect(logger.infos[2]?.fields).toMatchObject({
      attemptKind: "interactive",
      timeoutMs: 30_000,
      beforePath: basePath,
      afterPath: `/interactive/bin:${basePath}`,
      pathChanged: true,
    });
    expect(logger.warnings).toEqual([]);
  });

  it("returns from start while a slow shell runs, and is ready once it finishes", async () => {
    await useShell(`
      : > "$HOME/running"
      while [ ! -e "$HOME/finish" ]; do sleep 0.02; done
      PASEO_HOME=/custom/home exec /bin/sh -c "$command"
    `);

    const loginShellEnv = start();
    const homeWhenReady = loginShellEnv.whenReady().then((ready) => ready.PASEO_HOME);
    await waitUntil(() => existsSync(path.join(home, "running")));
    expect(env.PASEO_HOME).toBeUndefined();
    await writeFile(path.join(home, "finish"), "");

    await expect(homeWhenReady).resolves.toBe("/custom/home");
    expect(env.PASEO_HOME).toBe("/custom/home");
  });

  it("kills a shell that ignores SIGTERM, with its children, and does not use its output", async () => {
    env.PASEO_SHELL_ENV_TIMEOUT_MS = "4000";
    await useShell(`
      if [ "$1" = "-i" ]; then
        trap '' TERM
        PATH=/timed-out/bin:$PATH /bin/sh -c "$command"
        ${hangWithChild}
      fi
      PATH="/login/bin:$PATH" exec /bin/sh -c "$command"
    `);

    const ready = start().whenReady();
    const pids = await pidsWrittenTo(path.join(home, "pids"));
    await ready;

    await waitUntilExited(pids);
    expect(env.PATH).toBe(`/login/bin:${basePath}`);
    expect(messages(logger.warnings)).toEqual(["[login-shell-env] attempt failed; retrying"]);
    expect(logger.warnings[0]?.fields).toMatchObject({
      reason: "timeout",
      errorCode: "ETIMEDOUT",
      attemptKind: "interactive",
      signal: "SIGKILL",
      markerFound: true,
      timeoutMs: 2_000,
    });
    expect(logger.warnings[0]?.fields).not.toHaveProperty("stdout");
    expect(logger.infos[1]?.fields).toMatchObject({
      attemptKind: "non-interactive",
      shellArgs: ["-l", "-c"],
    });
    // The retry gets only what the first attempt left of the 4 seconds.
    expect(logger.infos[1]?.fields.timeoutMs).toBeLessThanOrEqual(
      4_000 - Number(logger.warnings[0]?.fields.durationMs),
    );
  });

  it.each(["stdout", "stderr"])(
    "kills a shell that floods %s and does not use it",
    async (stream) => {
      const redirect = stream === "stderr" ? ">&2" : "";
      await useShell(`
      if [ "$1" = "-i" ]; then
        PATH=/flooded/bin:$PATH /bin/sh -c "$command"
        printf "%s\\n" "$$" "$$" > "$HOME/pids"
        while :; do echo "startup script error"; done ${redirect}
      fi
      exec /bin/sh -c "$command"
    `);

      const ready = start().whenReady();
      const pids = await pidsWrittenTo(path.join(home, "pids"));
      await ready;

      await waitUntilExited(pids);
      expect(env.PATH).toBe(basePath);
      expect(logger.warnings[0]?.fields).toMatchObject({
        errorCode: "ENOBUFS",
        attemptKind: "interactive",
        markerFound: true,
      });
    },
  );

  it("gives startup files that read input an immediate end of file", async () => {
    env.SHELL = bash;
    await writeFile(
      path.join(home, ".bash_profile"),
      'read -r answer; export PASEO_TEST_STDIN="end of file:$?"\n' +
        'read -r answer 2>/dev/null </dev/tty; export PASEO_TEST_TTY="end of file:$?"\n',
    );

    await start().whenReady();

    expect(env.PASEO_TEST_STDIN).toBe("end of file:1");
    expect(env.PASEO_TEST_TTY).toBe("end of file:1");
    expect(logger.warnings).toEqual([]);
  });

  it("kills the shell and its children when cancelled, and starts no other attempt", async () => {
    await useShell(`printf '%s\\n' "$1" >> "$HOME/attempts"; ${hangWithChild}`);
    const loginShellEnv = start();
    const ready = loginShellEnv.whenReady();
    const pids = await pidsWrittenTo(path.join(home, "pids"));

    loginShellEnv.cancel();

    await expect(ready).rejects.toThrow("Paseo is quitting");
    await waitUntilExited(pids);
    expect(readFileSync(path.join(home, "attempts"), "utf8")).toBe("-i\n");
    expect(env.PATH).toBe(basePath);
  });

  it("stays ready when cancelled after the read finished", async () => {
    await useShell('PATH="/interactive/bin:$PATH" exec /bin/sh -c "$command"');
    const loginShellEnv = start();
    await loginShellEnv.whenReady();

    loginShellEnv.cancel();

    await expect(loginShellEnv.whenReady()).resolves.toBe(env);
  });

  it("retries non-interactively when the interactive marker is missing", async () => {
    await useShell(`
      if [ "$1" = "-i" ]; then echo "switched shells before command"; exit 0; fi
      PATH="/profile/bin:$PATH" exec /bin/sh -c "$command"
    `);

    await start().whenReady();

    expect(env.PATH).toBe(`/profile/bin:${basePath}`);
    expect(messages(logger.warnings)).toEqual(["[login-shell-env] attempt failed; retrying"]);
    expect(logger.warnings[0]?.fields).toMatchObject({
      reason: "marker-missing",
      status: 0,
      stdoutLength: "switched shells before command\n".length,
      markerFound: false,
    });
    expect(logger.warnings[0]?.fields).not.toHaveProperty("stdout");
  });

  it("keeps the inherited env when the shell cannot be started", async () => {
    env.SHELL = path.join(home, "missing-shell");

    await expect(start().whenReady()).resolves.toBe(env);

    expect(env.PATH).toBe(basePath);
    expect(messages(logger.infos)).toEqual(["[login-shell-env] start"]);
    expect(messages(logger.warnings)).toEqual(FAILED);
    expect(logger.warnings[2]?.fields).toMatchObject({
      reason: "spawn-error",
      errorCode: "ENOENT",
      attemptKind: "non-interactive",
      pathChanged: false,
    });
  });

  it("retries tcsh as a login shell through argv0", async () => {
    // Bash stands in for tcsh: like tcsh, it treats a leading dash in argv0 as a login shell.
    env.SHELL = path.join(home, "tcsh");
    await symlink(bash, env.SHELL);
    await writeFile(path.join(home, ".bashrc"), "exit 3\n");
    await writeFile(path.join(home, ".bash_profile"), "export PASEO_TEST_LOGIN=1\n");

    await start().whenReady();

    expect(env.PASEO_TEST_LOGIN).toBe("1");
    expect(logger.warnings[0]?.fields).toMatchObject({ shellArgs: ["-ic"], status: 3 });
    expect(logger.infos[1]?.fields).toMatchObject({ argv0: "-tcsh", shellArgs: ["-c"] });
  });

  it("strips AppImage runtime vars from the shell while keeping env.APPIMAGE", async () => {
    const appImagePath = "/home/paseo-test/app/Paseo-x86_64.AppImage";
    const appDir = "/tmp/.mount_Paseo-xyz123";
    Object.assign(env, {
      APPIMAGE: appImagePath,
      APPDIR: appDir,
      ARGV0: appImagePath,
      OWD: "/home/paseo-test",
      APPIMAGE_LIBRARY_PATH: `${appDir}/usr/lib`,
      PATH: `${appDir}:${appDir}/usr/sbin:${basePath}`,
      XDG_DATA_DIRS: `${appDir}/usr/share:/usr/share`,
      GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
    });
    await useShell(
      '/usr/bin/env > "$HOME/shell-env"; PATH="/mise/shims:$PATH" exec /bin/sh -c "$command"',
    );

    await start("linux").whenReady();

    const shellEnv = readFileSync(path.join(home, "shell-env"), "utf8");
    expect(shellEnv).not.toMatch(/^(APPIMAGE|APPDIR|ARGV0|OWD|APPIMAGE_LIBRARY_PATH|GSETTINGS)/m);
    expect(shellEnv).toContain(`\nPATH=${basePath}\n`);
    expect(shellEnv).toContain("XDG_DATA_DIRS=/usr/share\n");
    expect(env.APPIMAGE).toBe(appImagePath);
    expect(env.PATH).toBe(`/mise/shims:${basePath}`);
  });

  describe.skipIf(!existsSync(zsh))("with zsh", () => {
    beforeEach(() => {
      env.SHELL = zsh;
    });

    it("applies PATH and variables from the user's startup files", async () => {
      const binDir = path.join(home, "tools");
      await mkdir(binDir);
      await writeFile(path.join(home, ".zprofile"), 'export PATH="$HOME/tools:$PATH"\n');
      await writeFile(path.join(home, ".zshrc"), "export PASEO_TEST_ZSHRC_LOADED=1\n");

      await start().whenReady();

      expect(env.PATH?.split(path.delimiter)[0]).toBe(binDir);
      expect(env.PASEO_TEST_ZSHRC_LOADED).toBe("1");
      expect(messages(logger.infos)).toEqual(APPLIED);
      expect(logger.warnings).toEqual([]);
    });

    it("keeps the inherited env and logs stdout diagnostics when shell startup fails", async () => {
      await writeFile(path.join(home, ".zshenv"), "print -r -- premarker\nexit 42\n");

      await start().whenReady();

      expect(env.PATH).toBe(basePath);
      expect(messages(logger.infos)).toEqual(["[login-shell-env] start"]);
      expect(messages(logger.warnings)).toEqual(FAILED);
      for (const { fields } of logger.warnings) {
        expect(fields).toMatchObject({
          reason: "non-zero-exit",
          status: 42,
          stdoutLength: "premarker\n".length,
          markerFound: false,
        });
        expect(fields).not.toHaveProperty("stdout");
      }
    });

    it("kills an interactive zsh stuck in its startup files, with its children", async () => {
      env.PASEO_SHELL_ENV_TIMEOUT_MS = "4000";
      await writeFile(path.join(home, ".zshrc"), `${hangWithChild}\n`);

      const ready = start().whenReady();
      const pids = await pidsWrittenTo(path.join(home, "pids"));
      await ready;

      await waitUntilExited(pids);
      expect(logger.warnings[0]?.fields).toMatchObject({ reason: "timeout", signal: "SIGKILL" });
    });

    it.runIf(process.platform === "linux")(
      "keeps ARGV0 from rewriting argv[0] of commands in startup files",
      async () => {
        env.ARGV0 = "/home/paseo-test/app/Paseo-x86_64.AppImage";
        env.APPIMAGE = env.ARGV0;
        env.APPDIR = "/tmp/.mount_Paseo-zsh-test";
        await writeFile(
          path.join(home, ".zshrc"),
          "export PASEO_TEST_SH_ARGV0=\"$(sh -c 'echo $0')\"\n",
        );

        await start("linux").whenReady();

        expect(env.PASEO_TEST_SH_ARGV0).toBe("sh");
        expect(logger.warnings).toEqual([]);
      },
    );
  });
});
