import type { ChildProcess, SpawnOptions } from "node:child_process";

export interface ProcessBackendExecFileOptions {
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

export interface ProcessBackendExecFileResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProcessSpawnBackend {
  spawn(command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess;
  execFile(
    command: string,
    args?: readonly string[],
    options?: ProcessBackendExecFileOptions,
  ): Promise<ProcessBackendExecFileResult>;
}

let activeProcessSpawnBackend: ProcessSpawnBackend | null = null;

export function setProcessSpawnBackend(backend: ProcessSpawnBackend | null): void {
  activeProcessSpawnBackend = backend;
}

export function getProcessSpawnBackend(): ProcessSpawnBackend | null {
  return activeProcessSpawnBackend;
}
