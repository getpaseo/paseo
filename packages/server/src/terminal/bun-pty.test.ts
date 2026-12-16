import { constants as osConstants } from "node:os";
import { describe, expect, it } from "vitest";
import {
  buildBunSpawnCommand,
  spawnBunPty,
  type BunSpawnFn,
  type BunSpawnTerminalOptions,
  type BunTerminalHandle,
  type PtyExitEvent,
} from "./bun-pty.js";

function createFakeBunSpawn() {
  let lastCmd: string[] = [];
  let lastOptions: BunSpawnTerminalOptions | null = null;
  const writes: Array<string | Uint8Array> = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  const kills: Array<string | number | undefined> = [];
  let closedCount = 0;
  let signalCode: string | null = null;
  let resolveExited: ((code: number) => void) | null = null;
  const exited = new Promise<number>((resolve) => {
    resolveExited = resolve;
  });

  const terminalHandle: BunTerminalHandle = {
    write(data) {
      writes.push(data);
    },
    resize(cols, rows) {
      resizes.push({ cols, rows });
    },
    close() {
      closedCount += 1;
    },
  };

  const spawn: BunSpawnFn = (cmd, options) => {
    lastCmd = cmd;
    lastOptions = options;
    return {
      pid: 4242,
      exited,
      get signalCode() {
        return signalCode;
      },
      terminal: terminalHandle,
      kill(signal) {
        kills.push(signal);
      },
    };
  };

  return {
    spawn,
    writes,
    resizes,
    kills,
    get lastCmd() {
      return lastCmd;
    },
    get lastOptions() {
      return lastOptions;
    },
    get closedCount() {
      return closedCount;
    },
    emitChunk(bytes: Uint8Array) {
      lastOptions?.terminal.data(terminalHandle, bytes);
    },
    emitTerminalExit(exitCode = 0, signal: string | null = null) {
      lastOptions?.terminal.exit(terminalHandle, exitCode, signal);
    },
    finishProcess(code: number, nextSignalCode: string | null = null) {
      signalCode = nextSignalCode;
      resolveExited?.(code);
    },
  };
}

describe("bun-pty", () => {
  it("builds argv arrays directly and preserves Windows cmd.exe lines verbatim", () => {
    expect(buildBunSpawnCommand("/bin/bash", ["-l"])).toEqual({
      cmd: ["/bin/bash", "-l"],
    });
    expect(buildBunSpawnCommand("cmd.exe", '/d /s /c ""C:\\bin\\claude.cmd" "--help""')).toEqual({
      cmd: ["cmd.exe", "/d", "/s", "/c", '""C:\\bin\\claude.cmd" "--help""'],
      windowsVerbatimArguments: true,
    });
  });

  it("streams multi-byte UTF-8 chunks, buffers pre-listener output, and forwards I/O", async () => {
    const fake = createFakeBunSpawn();
    const pty = spawnBunPty(
      "/bin/bash",
      ["-i"],
      {
        name: "xterm-256color",
        cols: 80,
        rows: 24,
        cwd: "/tmp",
        env: { PATH: "/usr/bin" },
      },
      fake.spawn,
    );

    expect(pty.pid).toBe(4242);
    expect(fake.lastCmd).toEqual(["/bin/bash", "-i"]);
    expect(fake.lastOptions?.env.TERM).toBe("xterm-256color");

    // Split a 4-byte emoji across two chunks, with the first arriving before onData attaches.
    const rocket = new TextEncoder().encode("hi 🚀");
    fake.emitChunk(rocket.subarray(0, 5));

    const received: string[] = [];
    pty.onData((chunk) => received.push(chunk));
    fake.emitChunk(rocket.subarray(5));

    pty.resize(120, 40);
    pty.write("echo ok\r");

    expect(received.join("")).toBe("hi 🚀");
    expect(fake.resizes).toEqual([{ cols: 120, rows: 40 }]);
    expect(fake.writes).toEqual(["echo ok\r"]);

    const exitPromise = new Promise<PtyExitEvent>((resolve) => pty.onExit(resolve));
    fake.emitTerminalExit(0, null);
    fake.finishProcess(7, null);

    await expect(exitPromise).resolves.toEqual({ exitCode: 7, signal: 0 });
    expect(fake.closedCount).toBe(1);

    // Post-exit writes and resizes are ignored instead of writing to a closed terminal.
    pty.write("ignored");
    pty.resize(10, 10);
    expect(fake.writes).toEqual(["echo ok\r"]);
    expect(fake.resizes).toEqual([{ cols: 120, rows: 40 }]);
  });

  it("maps POSIX signal termination and defaults kill to SIGHUP on POSIX", async () => {
    const fake = createFakeBunSpawn();
    const pty = spawnBunPty(
      "/bin/sh",
      [],
      {
        name: "xterm-256color",
        cols: 80,
        rows: 24,
        cwd: "/tmp",
        env: {},
      },
      fake.spawn,
    );

    pty.kill();
    pty.kill("SIGKILL");

    if (process.platform === "win32") {
      expect(fake.kills).toEqual([undefined, undefined]);
    } else {
      expect(fake.kills).toEqual(["SIGHUP", "SIGKILL"]);
    }

    const exitPromise = new Promise<PtyExitEvent>((resolve) => pty.onExit(resolve));
    fake.emitTerminalExit(1, "SIGHUP");
    fake.finishProcess(129, "SIGHUP");

    await expect(exitPromise).resolves.toEqual({
      exitCode: 0,
      signal: osConstants.signals.SIGHUP,
    });
  });

  it("throws when Bun.spawn is unavailable", () => {
    expect(() =>
      spawnBunPty(
        "/bin/sh",
        [],
        {
          name: "xterm-256color",
          cols: 80,
          rows: 24,
          cwd: "/tmp",
          env: {},
        },
        null,
      ),
    ).toThrow("Bun.spawn is unavailable in this runtime");
  });
});
