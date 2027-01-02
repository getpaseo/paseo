import type { ChildProcess, ExecFileException } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import * as esbuild from "esbuild";
import ts from "typescript";
import { afterEach, describe, expect, test } from "vitest";
import {
  createProcessLauncher,
  isLibuvPosixSpawnSupported,
  type ProcessLauncher,
  type ResolvedProcessLauncherMode,
} from "./index.js";
import { isProcessGoneOrZombie, waitUntil } from "./internal/test-helpers.js";

const isLinux = process.platform === "linux";
const isPosix = process.platform !== "win32";

function collectLifecycleEvents(child: ChildProcess): Promise<string[]> {
  const events: string[] = [];
  return new Promise<string[]>((resolve, reject) => {
    child.on("spawn", () => events.push("spawn"));
    child.on("exit", (code, signal) => events.push(`exit:${String(code)}:${String(signal)}`));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      events.push(`close:${String(code)}:${String(signal)}`);
      resolve(events);
    });
  });
}

function collectOutput(child: ChildProcess): Promise<{
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly events: string[];
}> {
  return new Promise((resolve, reject) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const events: string[] = [];

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on("spawn", () => events.push("spawn"));
    child.on("exit", (code, signal) => events.push(`exit:${String(code)}:${String(signal)}`));
    child.on("error", (error) => {
      events.push(`error:${(error as NodeJS.ErrnoException).code ?? error.name}`);
      reject(error);
    });
    child.on("close", (code, signal) => {
      events.push(`close:${String(code)}:${String(signal)}`);
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
        code,
        signal,
        events,
      });
    });
  });
}

describe("platform & libuv policy", () => {
  test("detects libuv >= 1.53.0 POSIX spawn support accurately", () => {
    expect(isLibuvPosixSpawnSupported("1.51.0")).toBe(false);
    expect(isLibuvPosixSpawnSupported("1.52.1")).toBe(false);
    expect(isLibuvPosixSpawnSupported("1.52.99")).toBe(false);
    expect(isLibuvPosixSpawnSupported("1.53.0")).toBe(true);
    expect(isLibuvPosixSpawnSupported("1.53.0-rc1")).toBe(true);
    expect(isLibuvPosixSpawnSupported("1.54.2")).toBe(true);
    expect(isLibuvPosixSpawnSupported("2.0.0")).toBe(true);
    expect(isLibuvPosixSpawnSupported("")).toBe(false);
  });

  test("resolves auto mode to proxy only on Linux with libuv < 1.53.0", () => {
    expect(
      createProcessLauncher({ mode: "auto", platform: "darwin", uvVersion: "1.51.0" }).mode,
    ).toBe("direct");
    expect(
      createProcessLauncher({ mode: "auto", platform: "win32", uvVersion: "1.51.0" }).mode,
    ).toBe("direct");
    expect(
      createProcessLauncher({ mode: "auto", platform: "linux", uvVersion: "1.53.0" }).mode,
    ).toBe("direct");
    expect(
      createProcessLauncher({ mode: "auto", platform: "linux", uvVersion: "1.54.1" }).mode,
    ).toBe("direct");
    expect(
      createProcessLauncher({ mode: "auto", platform: "linux", uvVersion: "1.51.0" }).mode,
    ).toBe("proxy");
    expect(
      createProcessLauncher({ mode: "auto", platform: "linux", uvVersion: "1.52.1" }).mode,
    ).toBe("proxy");
    expect(
      createProcessLauncher({ mode: "direct", platform: "linux", uvVersion: "1.51.0" }).mode,
    ).toBe("direct");
    expect(
      createProcessLauncher({ mode: "proxy", platform: "linux", uvVersion: "1.54.0" }).mode,
    ).toBe("proxy");
  });
});

function listProductionSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listProductionSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      entry.name !== "test-helpers.ts"
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

describe("CommonJS and Playwright TS-loader compatibility", () => {
  test("transpiles all production source files to valid CommonJS without import.meta", () => {
    const sourceFiles = listProductionSourceFiles(import.meta.dirname);
    expect(sourceFiles.length).toBeGreaterThan(0);

    for (const filePath of sourceFiles) {
      const source = fs.readFileSync(filePath, "utf8");
      const { outputText } = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      });
      // Playwright's CJS TS loader evaluates transpiled files in CommonJS (or fails in
      // `"type": "module"` packages if `import.meta` forces ESM scope). Parsing as a
      // script rejects `import.meta` immediately with SyntaxError.
      expect(() => new vm.Script(outputText, { filename: filePath })).not.toThrow();
    }
  });

  test("bundles and evaluates cleanly as CommonJS without warnings", async () => {
    const indexPath = path.resolve(import.meta.dirname, "index.ts");
    const result = await esbuild.build({
      entryPoints: [indexPath],
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
    });
    expect(result.warnings).toEqual([]);
    expect(result.outputFiles).toHaveLength(1);

    const cjsModule: { exports: Record<string, unknown> } = { exports: {} };
    const cjsRequire = createRequire(indexPath);
    const evaluate = vm.runInThisContext(
      `(function (exports, require, module, __filename, __dirname) {\n${result.outputFiles[0].text}\n})`,
      { filename: "process-launcher-bundle.cjs" },
    ) as (
      exports: Record<string, unknown>,
      require: NodeRequire,
      module: { exports: Record<string, unknown> },
      filename: string,
      dirname: string,
    ) => void;
    evaluate(cjsModule.exports, cjsRequire, cjsModule, indexPath, import.meta.dirname);

    expect(typeof cjsModule.exports.createProcessLauncher).toBe("function");
    expect(typeof cjsModule.exports.runProcessLauncherWorker).toBe("function");
  });
});

const modesToTest: ResolvedProcessLauncherMode[] = isLinux ? ["direct", "proxy"] : ["direct"];

describe.each(modesToTest)("ProcessLauncher parity (%s mode)", (mode) => {
  const launchers: ProcessLauncher[] = [];
  const tempDirs: string[] = [];

  async function makeLauncher(): Promise<ProcessLauncher> {
    const launcher = createProcessLauncher({ mode });
    launchers.push(launcher);
    await launcher.start();
    return launcher;
  }

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(launchers.splice(0).map((launcher) => launcher.close()));
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("exposes synchronous stdin/stdout/stderr and delivers early stdin write with exact event order", async () => {
    const launcher = await makeLauncher();
    const child = launcher.spawn(
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout); process.stderr.write('err-line\\n');"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    expect(child.stdin).not.toBeNull();
    expect(child.stdout).not.toBeNull();
    expect(child.stderr).not.toBeNull();
    expect(child.stdio[0]).toBe(child.stdin);
    expect(child.stdio[1]).toBe(child.stdout);
    expect(child.stdio[2]).toBe(child.stderr);

    // Synchronous write immediately after spawn (before IPC "spawned" arrives in proxy mode).
    child.stdin?.end("hello-from-stdin\n");

    const result = await collectOutput(child);
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout.toString("utf8")).toBe("hello-from-stdin\n");
    expect(result.stderr.toString("utf8")).toBe("err-line\n");
    expect(result.events).toEqual(["spawn", "exit:0:null", "close:0:null"]);
    expect(child.exitCode).toBe(0);
    expect(child.signalCode).toBeNull();
    expect(typeof child.pid).toBe("number");
  });

  test("does not emit read ECONNRESET on stdin when a child exits with unread stdin bytes", async () => {
    const launcher = await makeLauncher();
    const child = launcher.spawn(
      process.execPath,
      [
        "-e",
        'process.stderr.write("Error: Unknown option: --invalid-option\\n"); process.exit(1);',
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const stdinErrors: NodeJS.ErrnoException[] = [];
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => stdinErrors.push(error));
    child.stdin?.write('{"type":"get_state"}\n');

    const result = await collectOutput(child);
    expect(stdinErrors).toEqual([]);
    expect(result.code).toBe(1);
    expect(result.signal).toBeNull();
    expect(result.stderr.toString("utf8")).toContain("Error: Unknown option: --invalid-option");
  });

  test("preserves cwd and explicit env without leaking unrelated variables", async () => {
    const launcher = await makeLauncher();
    const cwd = fs.realpathSync(makeTempDir("pl-cwd-"));

    const result = await launcher.execFile(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify({ cwd: process.cwd(), marker: process.env.PL_MARKER, extra: process.env.PL_ABSENT ?? null }))",
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH,
          PL_MARKER: "exact-value",
        },
      },
    );

    const parsed = JSON.parse(result.stdout.trim()) as {
      cwd: string;
      marker: string;
      extra: string | null;
    };
    expect(fs.realpathSync(parsed.cwd)).toBe(cwd);
    expect(parsed.marker).toBe("exact-value");
    expect(parsed.extra).toBeNull();
  });

  test("streams 20 MB binary stdout and 2 MB binary stdin with SHA-256 integrity and pause backpressure", async () => {
    const launcher = await makeLauncher();

    // 1) 20 MB stdout stream with explicit pause/resume backpressure check.
    const totalBytes = 20 * 1024 * 1024;
    const stdoutChild = launcher.spawn(
      process.execPath,
      [
        "-e",
        `
        const chunk = Buffer.alloc(65536);
        for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 31 + 7) & 0xff;
        let remaining = ${totalBytes};
        function writeMore() {
          while (remaining > 0) {
            const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
            remaining -= slice.length;
            if (!process.stdout.write(slice)) {
              process.stdout.once("drain", writeMore);
              return;
            }
          }
          process.stdout.end();
        }
        writeMore();
        `,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    const expectedChunk = Buffer.alloc(65536);
    for (let index = 0; index < expectedChunk.length; index += 1) {
      expectedChunk[index] = (index * 31 + 7) & 0xff;
    }
    const expectedHash = createHash("sha256");
    let expectedRemaining = totalBytes;
    while (expectedRemaining > 0) {
      const slice =
        expectedRemaining >= expectedChunk.length
          ? expectedChunk
          : expectedChunk.subarray(0, expectedRemaining);
      expectedHash.update(slice);
      expectedRemaining -= slice.length;
    }
    const expectedDigest = expectedHash.digest("hex");

    const actualHash = createHash("sha256");
    let receivedBytes = 0;
    let pausedOnce = false;
    let bytesDuringPause = 0;
    let isPaused = false;

    const resumeAfterPause = (): void => {
      isPaused = false;
      stdoutChild.stdout?.resume();
    };

    const stdoutResult = await new Promise<{ code: number | null }>((resolve, reject) => {
      stdoutChild.stdout?.on("data", (chunk: Buffer) => {
        expect(Buffer.isBuffer(chunk)).toBe(true);
        actualHash.update(chunk);
        receivedBytes += chunk.length;
        if (isPaused) {
          bytesDuringPause += chunk.length;
        }
        if (!pausedOnce && receivedBytes >= 512 * 1024) {
          pausedOnce = true;
          isPaused = true;
          stdoutChild.stdout?.pause();
          setTimeout(resumeAfterPause, 50);
        }
      });
      stdoutChild.on("error", reject);
      stdoutChild.on("close", (code) => resolve({ code }));
    });

    expect(stdoutResult.code).toBe(0);
    expect(receivedBytes).toBe(totalBytes);
    expect(actualHash.digest("hex")).toBe(expectedDigest);
    expect(pausedOnce).toBe(true);
    // Backpressure: pausing stdout stops delivering chunks until resume.
    expect(bytesDuringPause).toBe(0);

    // 2) 2 MB binary stdin integrity.
    const stdinPayload = randomBytes(2 * 1024 * 1024);
    const stdinExpectedHash = createHash("sha256").update(stdinPayload).digest("hex");
    const stdinChild = launcher.spawn(
      process.execPath,
      [
        "-e",
        `
        const crypto = require("node:crypto");
        const h = crypto.createHash("sha256");
        process.stdin.on("data", (c) => h.update(c));
        process.stdin.on("end", () => process.stdout.write(h.digest("hex")));
        `,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    const outputPromise = collectOutput(stdinChild);
    stdinChild.stdin?.end(stdinPayload);
    const stdinResult = await outputPromise;
    expect(stdinResult.code).toBe(0);
    expect(stdinResult.stdout.toString("utf8")).toBe(stdinExpectedHash);
  });

  test("supports Web Streams (Writable.toWeb / Readable.toWeb) and stdout.setEncoding('utf8')", async () => {
    const launcher = await makeLauncher();

    const webChild = launcher.spawn(
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout);"],
      { stdio: ["pipe", "pipe", "ignore"] },
    );

    const webWritable = Writable.toWeb(webChild.stdin!);
    const webReadable = Readable.toWeb(webChild.stdout!) as ReadableStream<Uint8Array>;

    const writer = webWritable.getWriter();
    await writer.write(Buffer.from("web-stream-payload"));
    await writer.close();

    const reader = webReadable.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const read = await reader.read();
      if (read.done) {
        break;
      }
      chunks.push(read.value);
    }

    expect(Buffer.concat(chunks).toString("utf8")).toBe("web-stream-payload");

    const encodedChild = launcher.spawn(
      process.execPath,
      ["-e", "process.stdout.write('utf8-✓-rocket-🚀');"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    encodedChild.stdout?.setEncoding("utf8");
    const strings: string[] = [];
    await new Promise<void>((resolve, reject) => {
      encodedChild.stdout?.on("data", (chunk: string) => {
        expect(typeof chunk).toBe("string");
        strings.push(chunk);
      });
      encodedChild.on("error", reject);
      encodedChild.on("close", () => resolve());
    });
    expect(strings.join("")).toBe("utf8-✓-rocket-🚀");
  });

  test("handles 50 concurrent fast-exiting spawns with strict spawn -> exit -> close ordering", async () => {
    const launcher = await makeLauncher();
    const cmd = isPosix ? "/bin/true" : process.execPath;
    const args = isPosix ? [] : ["-e", ""];

    const runs = await Promise.all(
      Array.from({ length: 50 }, () => {
        const child = launcher.spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
        return collectLifecycleEvents(child);
      }),
    );

    for (const events of runs) {
      expect(events).toEqual(["spawn", "exit:0:null", "close:0:null"]);
    }
  });

  test("emits error followed by close (and never exit) on ENOENT, EACCES, and ENOTDIR", async () => {
    const launcher = await makeLauncher();
    const tempDir = makeTempDir("pl-errors-");

    // 1) ENOENT
    const missingPath = path.join(tempDir, "definitely-does-not-exist");
    const enoentChild = launcher.spawn(missingPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    enoentChild.stdin?.end("early-input");
    const enoentEvents: string[] = [];
    const enoentError = await new Promise<{
      error: NodeJS.ErrnoException;
      closeCode: number | null;
      closeSignal: NodeJS.Signals | null;
    }>((resolve) => {
      let capturedError: NodeJS.ErrnoException | null = null;
      enoentChild.on("spawn", () => enoentEvents.push("spawn"));
      enoentChild.on("exit", () => enoentEvents.push("exit"));
      enoentChild.on("error", (err: NodeJS.ErrnoException) => {
        enoentEvents.push("error");
        capturedError = err;
      });
      enoentChild.on("close", (code, signal) => {
        enoentEvents.push("close");
        resolve({ error: capturedError!, closeCode: code, closeSignal: signal });
      });
    });

    expect(enoentEvents).toEqual(["error", "close"]);
    expect(enoentError.error.code).toBe("ENOENT");
    expect(enoentError.error.errno).toBeLessThan(0);
    expect(enoentError.error.path).toBe(missingPath);
    expect(enoentError.closeCode).toBe(enoentError.error.errno);
    expect(enoentError.closeSignal).toBeNull();

    if (isPosix) {
      // 2) EACCES (non-executable file)
      const nonExecFile = path.join(tempDir, "not-executable.sh");
      fs.writeFileSync(nonExecFile, "#!/bin/sh\necho hi\n", { mode: 0o644 });
      const eaccesChild = launcher.spawn(nonExecFile, [], { stdio: ["ignore", "pipe", "pipe"] });
      const eaccesEvents: string[] = [];
      const eaccesError = await new Promise<NodeJS.ErrnoException>((resolve) => {
        let captured: NodeJS.ErrnoException | null = null;
        eaccesChild.on("spawn", () => eaccesEvents.push("spawn"));
        eaccesChild.on("exit", () => eaccesEvents.push("exit"));
        eaccesChild.on("error", (err: NodeJS.ErrnoException) => {
          eaccesEvents.push("error");
          captured = err;
        });
        eaccesChild.on("close", () => {
          eaccesEvents.push("close");
          resolve(captured!);
        });
      });
      expect(eaccesEvents).toEqual(["error", "close"]);
      expect(eaccesError.code).toBe("EACCES");

      // 3) Missing cwd directory (ENOENT async error -> close)
      const missingCwd = path.join(tempDir, "missing-cwd");
      const missingCwdChild = launcher.spawn("/bin/true", [], {
        cwd: missingCwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const missingCwdEvents: string[] = [];
      const missingCwdError = await new Promise<NodeJS.ErrnoException>((resolve) => {
        let captured: NodeJS.ErrnoException | null = null;
        missingCwdChild.on("exit", () => missingCwdEvents.push("exit"));
        missingCwdChild.on("error", (err: NodeJS.ErrnoException) => {
          missingCwdEvents.push("error");
          captured = err;
        });
        missingCwdChild.on("close", () => {
          missingCwdEvents.push("close");
          resolve(captured!);
        });
      });
      expect(missingCwdEvents).toEqual(["error", "close"]);
      expect(missingCwdError.code).toBe("ENOENT");

      // 4) ENOTDIR (file passed as cwd): Node throws sync in direct mode and emits async in proxy mode;
      // execFile rejects with ENOTDIR identically in both modes.
      await expect(launcher.execFile("/bin/true", [], { cwd: nonExecFile })).rejects.toMatchObject({
        code: "ENOTDIR",
      });
    }
  });

  test.runIf(isPosix)(
    "supports detached: true and process-group SIGKILL via process.kill(-pid)",
    async () => {
      const launcher = await makeLauncher();
      const child = launcher.spawn("sh", ["-c", "trap '' TERM; sleep 60 & echo $!; wait"], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      const grandchildPid = await new Promise<number>((resolve, reject) => {
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const line = stdout.trim();
          if (/^\d+$/.test(line)) {
            resolve(Number(line));
          }
        });
        child.once("error", reject);
      });

      expect(typeof child.pid).toBe("number");
      const leaderPid = child.pid!;

      // Kill the entire process group directly from the daemon (tree-kill.ts path).
      process.kill(-leaderPid, "SIGKILL");

      await new Promise<void>((resolve) => child.once("close", () => resolve()));
      await waitUntil(
        () => isProcessGoneOrZombie(leaderPid) && isProcessGoneOrZombie(grandchildPid),
        5_000,
        `leader ${leaderPid} and grandchild ${grandchildPid} to exit`,
      );
    },
  );

  test("handles synchronous kill() before spawn event and pre-aborted / mid-flight AbortSignal", async () => {
    const launcher = await makeLauncher();

    // 1) Synchronous kill() immediately after spawn().
    const earlyKillChild = launcher.spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: isPosix,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const killResult = earlyKillChild.kill("SIGKILL");
    expect(killResult).toBe(true);
    expect(earlyKillChild.killed).toBe(true);
    const earlyClose = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        earlyKillChild.on("error", reject);
        earlyKillChild.on("close", (code, signal) => resolve({ code, signal }));
      },
    );
    if (isPosix) {
      expect(earlyClose.signal).toBe("SIGKILL");
    } else {
      expect(earlyClose.code).not.toBe(0);
    }
    expect(typeof earlyKillChild.pid).toBe("number");
    await waitUntil(
      () => isProcessGoneOrZombie(earlyKillChild.pid!),
      3_000,
      `early-killed child ${earlyKillChild.pid} to exit`,
    );

    // 2) Pre-aborted AbortSignal.
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortedChild = launcher.spawn(process.execPath, ["-e", "console.log('nope')"], {
      signal: preAborted.signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const preAbortEvents: string[] = [];
    await new Promise<void>((resolve) => {
      preAbortedChild.on("error", (err: NodeJS.ErrnoException) => {
        preAbortEvents.push(`error:${err.name}:${err.code}`);
      });
      preAbortedChild.on("close", () => {
        preAbortEvents.push("close");
        resolve();
      });
    });
    expect(preAbortEvents).toEqual(["error:AbortError:ABORT_ERR", "close"]);

    // 3) Mid-flight AbortSignal.
    const midAbort = new AbortController();
    const midChild = launcher.spawn(
      process.execPath,
      ["-e", "console.log('ready'); setTimeout(() => {}, 30000);"],
      {
        signal: midAbort.signal,
        detached: isPosix,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const midErrors: NodeJS.ErrnoException[] = [];
    midChild.on("error", (err: NodeJS.ErrnoException) => midErrors.push(err));
    await new Promise<void>((resolve) => {
      midChild.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString("utf8").includes("ready")) {
          resolve();
        }
      });
    });
    midAbort.abort();
    await new Promise<void>((resolve) => midChild.once("close", () => resolve()));
    expect(midErrors.some((err) => err.code === "ABORT_ERR")).toBe(true);
    expect(typeof midChild.pid).toBe("number");
    await waitUntil(
      () => isProcessGoneOrZombie(midChild.pid!),
      3_000,
      `mid-aborted child ${midChild.pid} to exit`,
    );
  });

  test("falls through transparently for stdio: 'inherit'", async () => {
    const launcher = await makeLauncher();
    const child = launcher.spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "inherit",
    });
    expect(child.stdin).toBeNull();
    expect(child.stdout).toBeNull();
    expect(child.stderr).toBeNull();

    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (exitCode) => resolve(exitCode));
    });
    expect(code).toBe(0);
  });

  test("execFile matches Node ExecFileException semantics across success, non-zero exit, ENOENT, timeout, and maxBuffer", async () => {
    const launcher = await makeLauncher();

    // 1) Success
    const ok = await launcher.execFile(process.execPath, [
      "-e",
      "process.stdout.write('ok-out'); process.stderr.write('ok-err');",
    ]);
    expect(ok).toEqual({ stdout: "ok-out", stderr: "ok-err" });

    // 2) Non-zero exit code 7 (preserving partial stdout & stderr!)
    let exitError: (ExecFileException & { stdout?: string; stderr?: string }) | null = null;
    try {
      await launcher.execFile(process.execPath, [
        "-e",
        "process.stdout.write('partial-json'); process.stderr.write('warn-msg'); process.exit(7);",
      ]);
    } catch (error) {
      exitError = error as ExecFileException & { stdout?: string; stderr?: string };
    }
    expect(exitError).not.toBeNull();
    expect(exitError?.code).toBe(7);
    expect(exitError?.killed).toBe(false);
    expect(exitError?.signal).toBeNull();
    expect(exitError?.stdout).toBe("partial-json");
    expect(exitError?.stderr).toBe("warn-msg");

    // 3) ENOENT
    let enoentError: NodeJS.ErrnoException | null = null;
    try {
      await launcher.execFile(path.join(makeTempDir("pl-exec-"), "missing-binary"), []);
    } catch (error) {
      enoentError = error as NodeJS.ErrnoException;
    }
    expect(enoentError).not.toBeNull();
    expect(enoentError?.code).toBe("ENOENT");
    expect(enoentError?.errno).toBeLessThan(0);

    // 4) Timeout + killSignal: SIGKILL
    let timeoutError: (ExecFileException & { stdout?: string; stderr?: string }) | null = null;
    try {
      await launcher.execFile(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
        timeout: 80,
        killSignal: "SIGKILL",
      });
    } catch (error) {
      timeoutError = error as ExecFileException & { stdout?: string; stderr?: string };
    }
    expect(timeoutError).not.toBeNull();
    expect(timeoutError?.killed).toBe(true);
    expect(timeoutError?.code).toBeNull();
    expect(timeoutError?.signal).toBe("SIGKILL");

    // 5) maxBuffer exceeded
    let maxBufferError: (ExecFileException & { stdout?: string; stderr?: string }) | null = null;
    try {
      await launcher.execFile(process.execPath, ["-e", "process.stdout.write('a'.repeat(4096));"], {
        maxBuffer: 128,
      });
    } catch (error) {
      maxBufferError = error as ExecFileException & { stdout?: string; stderr?: string };
    }
    expect(maxBufferError).not.toBeNull();
    expect(maxBufferError?.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    expect(maxBufferError?.stdout?.length).toBe(128);
  });

  test.runIf(isPosix)(
    "execFile settles promptly when stopped even while a background child holds stdout/stderr open",
    async () => {
      const launcher = await makeLauncher();
      const pidFile = path.join(makeTempDir("pl-held-pipe-"), "bg.pid");
      const abortController = new AbortController();
      const execPromise = launcher.execFile(
        "sh",
        ["-c", `sleep 60 & pid=$!; echo "$pid" > ${JSON.stringify(pidFile)}; sleep 60`],
        { signal: abortController.signal, killSignal: "SIGKILL" },
      );

      let bgPid = 0;
      try {
        await waitUntil(
          () => {
            if (!fs.existsSync(pidFile)) {
              return false;
            }
            const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
            if (Number.isInteger(parsed) && parsed > 0) {
              bgPid = parsed;
              return true;
            }
            return false;
          },
          5_000,
          "background child holding stdout/stderr open to write its pid",
        );

        const abortStartedAt = Date.now();
        abortController.abort();

        let abortError: NodeJS.ErrnoException | null = null;
        try {
          await execPromise;
        } catch (error) {
          abortError = error as NodeJS.ErrnoException;
        }
        const settleElapsedMs = Date.now() - abortStartedAt;

        expect(abortError?.code).toBe("ABORT_ERR");
        expect(settleElapsedMs).toBeLessThan(5_000);
      } finally {
        if (!abortController.signal.aborted) {
          abortController.abort();
        }
        await execPromise.catch(() => undefined);
        if (bgPid > 0) {
          try {
            process.kill(bgPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    },
  );
});

describe.runIf(isLinux)("ProcessLauncher Linux proxy-specific guarantees", () => {
  const launchers: ProcessLauncher[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(launchers.splice(0).map((launcher) => launcher.close()));
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns synchronously before the helper reports spawned, offloading fork() off the main thread", async () => {
    const launcher = createProcessLauncher({ mode: "proxy" });
    launchers.push(launcher);
    await launcher.start();

    let spawnEventFired = false;
    const child = launcher.spawn("echo", ["non-blocking"], { stdio: ["pipe", "pipe", "pipe"] });
    child.once("spawn", () => {
      spawnEventFired = true;
    });

    // Structural proof: spawn() returns immediately with live stream facades while the
    // actual OS fork()/execve() executes asynchronously inside the tiny helper process.
    expect(child.pid).toBeUndefined();
    expect(spawnEventFired).toBe(false);
    expect(child.stdin).not.toBeNull();
    expect(child.stdout).not.toBeNull();
    expect(child.stderr).not.toBeNull();

    const result = await collectOutput(child);
    expect(spawnEventFired).toBe(true);
    expect(typeof child.pid).toBe("number");
    expect(result.code).toBe(0);
    expect(result.stdout.toString("utf8").trim()).toBe("non-blocking");
  });

  test("spawns grandchildren under the helper PID and isolates helper stdio fds", async () => {
    const launcher = createProcessLauncher({ mode: "proxy" });
    launchers.push(launcher);
    await launcher.start();

    const helperPid = launcher.helperPid;
    expect(helperPid).not.toBeNull();
    expect(helperPid).not.toBe(process.pid);

    // Verify child's PPID is helperPid, not the daemon/test-runner process.pid.
    const { stdout } = await launcher.execFile("sh", ["-c", "echo $PPID"]);
    expect(Number(stdout.trim())).toBe(helperPid);

    // Verify helper stdout/stderr fds point to /dev/null (isolated from parent pipes).
    const helperFd1 = fs.readlinkSync(`/proc/${helperPid}/fd/1`);
    const helperFd2 = fs.readlinkSync(`/proc/${helperPid}/fd/2`);
    expect(helperFd1).toBe("/dev/null");
    expect(helperFd2).toBe("/dev/null");
  });

  test("keeps the worker source out of the helper's command line", async () => {
    const launcher = createProcessLauncher({ mode: "proxy" });
    launchers.push(launcher);
    await launcher.start();

    const argv = fs.readFileSync(`/proc/${launcher.helperPid}/cmdline`, "utf8").split("\0");
    expect(argv).toEqual([process.execPath, expect.stringMatching(/^\//), ""]);
    expect(fs.statSync(argv[1]!).isFile()).toBe(true);
  });

  test("supports multiple independent instances concurrently without interference", async () => {
    const baseA = fs.mkdtempSync(path.join(os.tmpdir(), "pl-a-"));
    const baseB = fs.mkdtempSync(path.join(os.tmpdir(), "pl-b-"));
    tempDirs.push(baseA, baseB);

    const launcherA = createProcessLauncher({ mode: "proxy", socketBaseDir: baseA });
    const launcherB = createProcessLauncher({ mode: "proxy", socketBaseDir: baseB });
    launchers.push(launcherA, launcherB);

    await Promise.all([launcherA.start(), launcherB.start()]);
    expect(launcherA.helperPid).not.toBeNull();
    expect(launcherB.helperPid).not.toBeNull();
    expect(launcherA.helperPid).not.toBe(launcherB.helperPid);

    const [resA, resB] = await Promise.all([
      launcherA.execFile("sh", ["-c", "echo $PPID"]),
      launcherB.execFile("sh", ["-c", "echo $PPID"]),
    ]);
    expect(Number(resA.stdout.trim())).toBe(launcherA.helperPid);
    expect(Number(resB.stdout.trim())).toBe(launcherB.helperPid);

    // Closing instance A must not affect instance B.
    await launcherA.close();
    expect(launcherA.helperPid).toBeNull();

    const resBAfter = await launcherB.execFile("sh", ["-c", "echo still-alive:$PPID"]);
    expect(resBAfter.stdout.trim()).toBe(`still-alive:${launcherB.helperPid}`);
  });

  test("does not hold the Node event loop open when idle without calling close()", async () => {
    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, "index.ts")).href;
    const launcher = createProcessLauncher({ mode: "direct" });
    launchers.push(launcher);

    const script = `
      const { createProcessLauncher } = await import(${JSON.stringify(indexUrl)});
      const l = createProcessLauncher({ mode: "proxy" });
      await l.start();
      const res = await l.execFile("echo", ["unref-ok"]);
      process.stdout.write(res.stdout);
      // Intentionally do NOT call l.close(): idle helper & socket server must be unref'd.
    `;

    const result = await launcher.execFile(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { timeout: 10_000 },
    );
    expect(result.stdout.trim()).toBe("unref-ok");
  });

  test("supports SEA-style helperCommand invoking runProcessLauncherWorker()", async () => {
    const socketBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pl-sea-"));
    tempDirs.push(socketBaseDir);
    const indexUrl = pathToFileURL(path.resolve(import.meta.dirname, "index.ts")).href;
    const launcher = createProcessLauncher({
      mode: "proxy",
      socketBaseDir,
      helperCommand: {
        executable: process.execPath,
        args: [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `const { runProcessLauncherWorker } = await import(${JSON.stringify(indexUrl)}); runProcessLauncherWorker();`,
        ],
      },
    });
    launchers.push(launcher);

    await launcher.start();
    expect(launcher.helperPid).not.toBeNull();

    const [dir] = fs.readdirSync(socketBaseDir);
    const entries = fs.readdirSync(path.join(socketBaseDir, dir!), { withFileTypes: true });
    expect(entries.map((entry) => entry.isSocket())).toEqual([true]);
    const { stdout } = await launcher.execFile("sh", ["-c", "echo sea:$PPID"]);
    expect(stdout.trim()).toBe(`sea:${launcher.helperPid}`);
  });

  test("supports CommonJS-bundled helperCommand invoking runProcessLauncherWorker()", async () => {
    const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "pl-cjs-"));
    tempDirs.push(bundleDir);
    const bundlePath = path.join(bundleDir, "process-launcher.cjs");

    await esbuild.build({
      entryPoints: [path.resolve(import.meta.dirname, "index.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: bundlePath,
    });

    const launcher = createProcessLauncher({
      mode: "proxy",
      helperCommand: {
        executable: process.execPath,
        args: ["-e", `require(${JSON.stringify(bundlePath)}).runProcessLauncherWorker();`],
      },
    });
    launchers.push(launcher);

    await launcher.start();
    expect(launcher.helperPid).not.toBeNull();

    const { stdout } = await launcher.execFile("sh", ["-c", "echo cjs:$PPID"]);
    expect(stdout.trim()).toBe(`cjs:${launcher.helperPid}`);
  });
});
