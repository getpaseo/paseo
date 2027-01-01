import { execFile as nodeExecFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createOsSocketOwnerVerifier,
  findDarwinLoopbackSocketUid,
  findLinuxLoopbackSocketUid,
  WINDOWS_OWNER_CSHARP,
  windowsPowerShellPath,
  type WindowsWorkerProcess,
} from "./socket-owner.js";

const execFileAsync = promisify(nodeExecFile);

function createFakePowerShell(): EventEmitter &
  WindowsWorkerProcess & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    killCount: number;
  } {
  const process = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    killCount: 0,
    kill: () => {
      process.killed = true;
      process.killCount += 1;
      return true;
    },
  });
  return process;
}

function verifyThrough(powershell: ReturnType<typeof createFakePowerShell>) {
  return createOsSocketOwnerVerifier({
    platform: "win32",
    spawn: () => powershell,
  });
}

describe("OS loopback socket owner verification", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  test("parses Linux /proc/net/tcp for matching 127.0.0.1 client->server connection UID", () => {
    // 127.0.0.1 in little-endian hex is 0100007F.
    // clientPort = 45678 = 0xB26E, serverPort = 1080 = 0x0438
    const sample = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0438 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
      "   1: 0100007F:B26E 0100007F:0438 01 00000000:00000000 00:00000000 00000000  1001        0 12346 1 0000000000000000 20 4 30 10 -1",
      "   2: 0100007F:0438 0100007F:B26E 01 00000000:00000000 00:00000000 00000000  1000        0 12347 1 0000000000000000 20 4 30 10 -1",
    ].join("\n");

    expect(findLinuxLoopbackSocketUid(sample, 45678, 1080)).toBe(1001);
    expect(findLinuxLoopbackSocketUid(sample, 45679, 1080)).toBeNull();
  });

  test("parses macOS lsof machine-readable output for client UID", () => {
    const sample = ["p1234", "u501", "f12", "n127.0.0.1:45678->127.0.0.1:1080"].join("\n");
    expect(findDarwinLoopbackSocketUid(sample, 45678, 1080)).toBe(501);
    expect(findDarwinLoopbackSocketUid(sample, 45679, 1080)).toBeNull();
  });

  test("admits matching UID and rejects foreign UID or lookup failure on Linux", async () => {
    const procContent = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   1: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 12346",
      "   2: 0100007F:C351 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  2000        0 12347",
    ].join("\n");

    const verify = createOsSocketOwnerVerifier({
      platform: "linux",
      getCurrentUid: () => 1000,
      readFile: async () => procContent,
    });

    // 0xC350 = 50000, 0xC351 = 50001, 0x1F90 = 8080
    expect(await verify({ clientPort: 50000, serverPort: 8080 })).toBe(true);
    expect(await verify({ clientPort: 50001, serverPort: 8080 })).toBe(false);
    expect(await verify({ clientPort: 50002, serverPort: 8080 })).toBe(false);

    const failingVerify = createOsSocketOwnerVerifier({
      platform: "linux",
      getCurrentUid: () => 1000,
      readFile: async () => {
        throw new Error("EACCES");
      },
    });
    expect(await failingVerify({ clientPort: 50000, serverPort: 8080 })).toBe(false);
  });

  test("reuses one persistent worker across lookups on Windows and disposes cleanly", async () => {
    const children: ReturnType<typeof createFakePowerShell>[] = [];
    const receivedLines: string[] = [];
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      spawn: () => {
        const proc = createFakePowerShell();
        children.push(proc);
        let stdinBuffer = "";
        proc.stdin.on("data", (chunk: Buffer | string) => {
          stdinBuffer += chunk.toString();
          let newlineIndex = stdinBuffer.indexOf("\n");
          while (newlineIndex >= 0) {
            const line = stdinBuffer.slice(0, newlineIndex).trim();
            stdinBuffer = stdinBuffer.slice(newlineIndex + 1);
            receivedLines.push(line);
            proc.stdout.write(line === "50000 8080" ? "1\n" : "0\n");
            newlineIndex = stdinBuffer.indexOf("\n");
          }
        });
        proc.stdout.write("ready\n");
        return proc;
      },
    });

    expect(await verify({ clientPort: 50000, serverPort: 8080 })).toBe(true);
    expect(await verify({ clientPort: 50001, serverPort: 8080 })).toBe(false);
    expect(children).toHaveLength(1);
    expect(receivedLines).toEqual(["50000 8080", "50001 8080"]);

    verify.dispose?.();
    expect(children[0]!.killed).toBe(true);
    expect(children[0]!.killCount).toBe(1);
  });

  test("looks up macOS socket owners with the system lsof instead of PATH", async () => {
    const commands: string[] = [];
    const verify = createOsSocketOwnerVerifier({
      platform: "darwin",
      getCurrentUid: () => 501,
      execFile: async (command) => {
        commands.push(command);
        if (command !== "/usr/sbin/lsof") {
          throw new Error("spawn ENOEXEC");
        }
        return { stdout: ["p1234", "u501", "n127.0.0.1:50000->127.0.0.1:8080"].join("\n") };
      },
    });

    expect(await verify({ clientPort: 50000, serverPort: 8080 })).toBe(true);
    expect(commands).toEqual(["/usr/sbin/lsof"]);
  });

  test("spawns Windows PowerShell from SystemRoot instead of PATH", async () => {
    vi.stubEnv("SystemRoot", "D:\\Windows");
    const commands: string[] = [];
    const powershell = createFakePowerShell();
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      spawn: (command) => {
        commands.push(command);
        return powershell;
      },
    });

    const allowed = verify({ clientPort: 50000, serverPort: 8080 });
    powershell.stdout.write("ready\n");
    powershell.stdout.write("1\n");

    expect(await allowed).toBe(true);
    expect(commands).toEqual(["D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"]);
    verify.dispose?.();
  });

  test("resolves Windows PowerShell path from SystemRoot, WINDIR, or default C:\\Windows", () => {
    expect(windowsPowerShellPath({ SystemRoot: "D:\\Win", PATH: "" })).toBe(
      "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(windowsPowerShellPath({ SYSTEMROOT: "D:\\UpperWin" })).toBe(
      "D:\\UpperWin\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(windowsPowerShellPath({ SystemRoot: "  ", WINDIR: "E:\\Windows" })).toBe(
      "E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(windowsPowerShellPath({ windir: "F:\\Windows" })).toBe(
      "F:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(windowsPowerShellPath({})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  test.runIf(process.platform === "darwin")(
    "admits the current user's loopback connection when PATH shadows lsof with a broken binary",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "paseo-lsof-"));
      const server = net.createServer();
      let client: net.Socket | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const serverPort = (server.address() as net.AddressInfo).port;
        client = net.connect(serverPort, "127.0.0.1");
        await new Promise<void>((resolve, reject) => {
          client!.once("error", reject);
          client!.once("connect", resolve);
        });

        const brokenLsof = join(dir, "lsof");
        await writeFile(brokenLsof, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01]));
        await chmod(brokenLsof, 0o755);
        vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);

        const verify = createOsSocketOwnerVerifier({ platform: "darwin" });
        expect(await verify({ clientPort: client.localPort!, serverPort })).toBe(true);
      } finally {
        client?.destroy();
        if (server.listening) {
          await new Promise((resolve) => server.close(resolve));
        }
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("admits the first connection when PowerShell is slow to start on Windows", async () => {
    vi.useFakeTimers();
    const powershell = createFakePowerShell();
    const verify = verifyThrough(powershell);

    const allowed = verify({ clientPort: 50000, serverPort: 8080 });
    await vi.advanceTimersByTimeAsync(8_000);
    powershell.stdout.write("ready\n");
    powershell.stdout.write("1\n");

    expect(await allowed).toBe(true);
    expect(powershell.killed).toBe(false);
    verify.dispose?.();
  });

  test("rejects a lookup that a started Windows worker never answers", async () => {
    vi.useFakeTimers();
    const powershell = createFakePowerShell();
    const warn = vi.fn();
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      spawn: () => powershell,
      log: { warn },
    });

    const allowed = verify({ clientPort: 50000, serverPort: 8080 });
    powershell.stdout.write("ready\n");
    powershell.stderr.write("hang diagnostic\n");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(await allowed).toBe(false);
    expect(powershell.killed).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "[browser-proxy] Windows socket-owner worker failed",
      expect.objectContaining({
        reason: "lookup timeout",
        stderr: "hang diagnostic",
      }),
    );
    verify.dispose?.();
  });

  test("logs stderr, denies queued lookups without respawning, and retries after cooldown", async () => {
    vi.useFakeTimers();
    const children: ReturnType<typeof createFakePowerShell>[] = [];
    const warn = vi.fn();
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      spawn: () => {
        const proc = createFakePowerShell();
        children.push(proc);
        return proc;
      },
      log: { warn },
    });

    const first = verify({ clientPort: 50000, serverPort: 8080 });
    const second = verify({ clientPort: 50001, serverPort: 8080 });
    const third = verify({ clientPort: 50002, serverPort: 8080 });

    expect(children).toHaveLength(1);
    const failedProc = children[0]!;
    failedProc.stdin.emit("error", Object.assign(new Error("EPIPE"), { code: "EPIPE" }));
    failedProc.stderr.write("Add-Type : Cannot add type. ConstrainedLanguage\r\n");
    failedProc.exitCode = 1;
    failedProc.emit("close", 1, null);

    expect(await Promise.all([first, second, third])).toEqual([false, false, false]);
    expect(children).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "[browser-proxy] Windows socket-owner worker failed to start",
      expect.objectContaining({
        reason: "exited with code 1",
        stderr: "Add-Type : Cannot add type. ConstrainedLanguage",
        deniedQueued: 2,
        retryAfterMs: 15_000,
      }),
    );

    // Requests arriving during cooldown fail immediately without spawning.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await verify({ clientPort: 50003, serverPort: 8080 })).toBe(false);
    expect(children).toHaveLength(1);

    // After cooldown expires, a new lookup retries spawning the worker.
    await vi.advanceTimersByTimeAsync(10_000);
    const recovered = verify({ clientPort: 50004, serverPort: 8080 });
    expect(children).toHaveLength(2);
    children[1]!.stdout.write("ready\n");
    children[1]!.stdout.write("1\n");
    expect(await recovered).toBe(true);
    verify.dispose?.();
  });

  test("backs off and denies queued lookups when Windows worker hangs during startup", async () => {
    vi.useFakeTimers();
    const children: ReturnType<typeof createFakePowerShell>[] = [];
    const warn = vi.fn();
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      spawn: () => {
        const proc = createFakePowerShell();
        children.push(proc);
        return proc;
      },
      log: { warn },
    });

    const first = verify({ clientPort: 50000, serverPort: 8080 });
    const second = verify({ clientPort: 50001, serverPort: 8080 });
    children[0]!.stderr.write("compiling stalled\n");

    await vi.advanceTimersByTimeAsync(20_000);

    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(children[0]!.killed).toBe(true);
    expect(children).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "[browser-proxy] Windows socket-owner worker failed to start",
      expect.objectContaining({
        reason: "startup timeout",
        stderr: "compiling stalled",
        deniedQueued: 1,
      }),
    );

    expect(await verify({ clientPort: 50002, serverPort: 8080 })).toBe(false);
    expect(children).toHaveLength(1);
    verify.dispose?.();
  });

  test("does not log a worker failure warning on clean dispose", async () => {
    const powershell = createFakePowerShell();
    const warn = vi.fn();
    const verify = createOsSocketOwnerVerifier({
      platform: "win32",
      spawn: () => powershell,
      log: { warn },
    });

    const pending = verify({ clientPort: 50000, serverPort: 8080 });
    verify.dispose?.();
    powershell.emit("close", null, "SIGTERM");

    expect(await pending).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  test.runIf(process.platform === "win32")(
    "re-checks the TCP table while holding the process handle and denies on PID reuse",
    async () => {
      const driverCSharp = [
        "namespace PaseoSocketOwnerTest {",
        "  using System;",
        "  using System.Collections.Generic;",
        "  public static class Driver {",
        "    public static string Run(int firstPid, int secondPid, int openHandle, bool tokenMatches, bool throwInToken) {",
        "      var trace = new List<string>();",
        "      int findCalls = 0;",
        "      string outcome;",
        "      try {",
        "        bool ok = PaseoSocketOwner.VerifyOwnedByCurrentUser(",
        '          () => { trace.Add("find"); findCalls++; return findCalls == 1 ? firstPid : secondPid; },',
        '          pid => { trace.Add("open:" + pid); return new IntPtr(openHandle); },',
        '          handle => { trace.Add("token:" + handle.ToInt64()); if (throwInToken) throw new InvalidOperationException("boom"); return tokenMatches; },',
        '          handle => { trace.Add("close:" + handle.ToInt64()); }',
        "        );",
        '        outcome = ok ? "allow" : "deny";',
        "      } catch {",
        '        outcome = "error";',
        "      }",
        '      return outcome + "|" + string.Join(",", trace);',
        "    }",
        "  }",
        "}",
      ].join(" ");

      const script = [
        "$ErrorActionPreference = 'Stop';",
        `Add-Type -TypeDefinition '${WINDOWS_OWNER_CSHARP} ${driverCSharp}';`,
        "[Console]::Out.WriteLine([PaseoSocketOwnerTest.Driver]::Run(100, 200, 42, $true, $false));",
        "[Console]::Out.WriteLine([PaseoSocketOwnerTest.Driver]::Run(100, 0, 42, $true, $false));",
        "[Console]::Out.WriteLine([PaseoSocketOwnerTest.Driver]::Run(100, 100, 42, $true, $false));",
        "[Console]::Out.WriteLine([PaseoSocketOwnerTest.Driver]::Run(100, 100, 42, $false, $false));",
        "[Console]::Out.WriteLine([PaseoSocketOwnerTest.Driver]::Run(100, 100, 0, $true, $false));",
        "[Console]::Out.WriteLine([PaseoSocketOwnerTest.Driver]::Run(100, 100, 42, $false, $true));",
      ].join(" ");

      const { stdout } = await execFileAsync(
        windowsPowerShellPath(),
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", timeout: 30_000, windowsHide: true },
      );

      expect(stdout.trim().split(/\r?\n/u)).toEqual([
        "deny|find,open:100,find,close:42",
        "deny|find,open:100,find,close:42",
        "allow|find,open:100,find,token:42,close:42",
        "deny|find,open:100,find,token:42,close:42",
        "deny|find,open:100",
        "error|find,open:100,find,token:42,close:42",
      ]);
    },
    30_000,
  );

  test.runIf(process.platform === "win32")(
    "identifies a real loopback connection of this Windows user",
    async () => {
      const server = net.createServer();
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const serverPort = (server.address() as AddressInfo).port;
      const client = net.connect(serverPort, "127.0.0.1");
      const [accepted] = (await once(server, "connection")) as [Socket];
      const verify = createOsSocketOwnerVerifier();

      try {
        const clientPort = accepted.remotePort!;
        expect(await verify({ clientPort, serverPort })).toBe(true);
        expect(await verify({ clientPort: serverPort, serverPort: clientPort })).toBe(true);
        expect(await verify({ clientPort, serverPort: clientPort })).toBe(false);
      } finally {
        verify.dispose?.();
        client.destroy();
        accepted.destroy();
        server.close();
      }
    },
    60_000,
  );
});
