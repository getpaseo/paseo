import type { ChildProcess, ExecFileException, SpawnOptions } from "node:child_process";
import { createAbortError } from "./proxied-child-process.js";

const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;

export interface LauncherExecFileOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly encoding?: BufferEncoding;
  readonly killSignal?: NodeJS.Signals | number;
  readonly timeout?: number;
  readonly maxBuffer?: number;
  readonly shell?: boolean | string;
  readonly signal?: AbortSignal;
  readonly windowsHide?: boolean;
  readonly windowsVerbatimArguments?: boolean;
}

export interface LauncherExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

type SpawnFn = (command: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;

interface ExecFileErrorWithOutput extends Omit<ExecFileException, "code" | "signal"> {
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function formatCmd(command: string, args: readonly string[]): string {
  return args.length > 0 ? `${command} ${args.join(" ")}` : command;
}

function createMaxBufferError(streamName: "stdout" | "stderr", cmd: string): ExecFileException {
  const error: ExecFileException = new Error(`${streamName} maxBuffer length exceeded`);
  error.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
  error.cmd = cmd;
  return error;
}

export function execFileWithSpawn(
  spawnFn: SpawnFn,
  command: string,
  args: readonly string[] = [],
  options: LauncherExecFileOptions = {},
): Promise<LauncherExecFileResult> {
  const cmd = formatCmd(command, args);
  const encoding = options.encoding ?? "utf8";
  const killSignal = options.killSignal ?? "SIGTERM";
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES;

  if (options.signal?.aborted) {
    return Promise.reject(createAbortError(options.signal.reason));
  }

  return new Promise<LauncherExecFileResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnFn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        shell: options.shell,
        windowsHide: options.windowsHide,
        windowsVerbatimArguments: options.windowsVerbatimArguments,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let maxBufferError: ExecFileException | null = null;
    let spawnError: NodeJS.ErrnoException | null = null;
    let settled = false;
    let timeoutHandle: NodeJS.Timeout | null = null;

    const killChild = (): void => {
      try {
        child.kill(killSignal);
      } catch {
        // Ignore cleanup races when the child already exited.
      }
      // Match native execFile(): destroy stdio pipes so a grandchild inheriting stdout/stderr
      // cannot hold the promise open indefinitely after timeout, abort, or maxBuffer.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };

    const onAbort = (): void => {
      aborted = true;
      killChild();
    };

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    if (options.timeout !== undefined && options.timeout > 0) {
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        timedOut = true;
        killChild();
      }, options.timeout);
      timeoutHandle.unref();
    }

    const appendChunk = (
      streamName: "stdout" | "stderr",
      chunks: Buffer[],
      currentBytes: number,
      chunk: Buffer | string,
    ): number => {
      if (maxBufferError !== null || settled) {
        return currentBytes;
      }
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = maxBuffer - currentBytes;
      if (buffer.length > remaining) {
        if (remaining > 0) {
          chunks.push(buffer.subarray(0, remaining));
        }
        maxBufferError = createMaxBufferError(streamName, cmd);
        killChild();
        return maxBuffer;
      }
      chunks.push(buffer);
      return currentBytes + buffer.length;
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutBytes = appendChunk("stdout", stdoutChunks, stdoutBytes, chunk);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBytes = appendChunk("stderr", stderrChunks, stderrBytes, chunk);
    });

    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnError = error;
    });

    child.once("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }

      const stdout = Buffer.concat(stdoutChunks).toString(encoding);
      const stderr = Buffer.concat(stderrChunks).toString(encoding);

      if (aborted) {
        const abortError = createAbortError(options.signal?.reason) as ExecFileErrorWithOutput;
        abortError.cmd = cmd;
        abortError.stdout = stdout;
        abortError.stderr = stderr;
        reject(abortError);
        return;
      }

      if (maxBufferError !== null) {
        const bufferError = maxBufferError as ExecFileErrorWithOutput;
        bufferError.stdout = stdout;
        bufferError.stderr = stderr;
        reject(bufferError);
        return;
      }

      if (spawnError !== null) {
        const failure = spawnError as ExecFileErrorWithOutput;
        failure.cmd = cmd;
        failure.stdout = stdout;
        failure.stderr = stderr;
        reject(failure);
        return;
      }

      if (timedOut || code !== 0 || signal !== null) {
        const resolvedSignal =
          signal ?? (timedOut && typeof killSignal === "string" ? killSignal : null);
        const failure = new Error(`Command failed: ${cmd}\n${stderr}`) as ExecFileErrorWithOutput;
        failure.killed = timedOut || child.killed;
        failure.code = timedOut ? null : (code ?? null);
        failure.signal = resolvedSignal;
        failure.cmd = cmd;
        failure.stdout = stdout;
        failure.stderr = stderr;
        reject(failure);
        return;
      }

      resolve({ stdout, stderr });
    });
  });
}
