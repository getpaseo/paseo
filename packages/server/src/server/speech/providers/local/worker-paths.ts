import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

export interface WorkerPathApi {
  resolve: (...paths: string[]) => string;
  relative: (from: string, to: string) => string;
  isAbsolute: (p: string) => boolean;
}

export interface WorkerModelsDirScopeDeps {
  mkdirSync?: (target: string, options: { recursive: boolean }) => void;
  chdir?: (target: string) => void;
  baseCwd?: string;
  pathApi?: WorkerPathApi;
}

function isEscapingRelativePath(rel: string, pathApi: WorkerPathApi): boolean {
  if (pathApi.isAbsolute(rel)) {
    return true;
  }
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\");
}

/**
 * Resolves `targetPath` relative to `modelsDir` with POSIX `/` separators and
 * rejects any path that escapes `modelsDir` (including cross-drive Windows paths).
 */
export function resolveSherpaRelativePath(
  modelsDir: string,
  targetPath: string,
  pathApi: WorkerPathApi = path,
): string {
  if (!modelsDir.trim()) {
    throw new Error("modelsDir must be a non-empty path");
  }
  const resolvedRoot = pathApi.resolve(modelsDir);
  const resolvedTarget = pathApi.isAbsolute(targetPath)
    ? pathApi.resolve(targetPath)
    : pathApi.resolve(resolvedRoot, targetPath);
  const rel = pathApi.relative(resolvedRoot, resolvedTarget);
  if (isEscapingRelativePath(rel, pathApi)) {
    throw new Error(`Speech model path escapes modelsDir: ${targetPath}`);
  }
  return rel === "" ? "." : rel.replace(/\\/g, "/");
}

/**
 * Joins a model directory and relative asset file name, keeping relative model
 * directories normalized with POSIX `/` separators for native sherpa-onnx APIs.
 */
export function joinSherpaModelPath(modelDir: string, fileName: string): string {
  if (!path.isAbsolute(modelDir)) {
    return path.posix.join(modelDir.replace(/\\/g, "/"), fileName);
  }
  return path.join(modelDir, fileName);
}

export function assertSherpaModelFileExists(
  filePath: string,
  label: string,
  fileExists: (target: string) => boolean = existsSync,
): void {
  if (!fileExists(filePath)) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
}

/**
 * Owns the isolated local speech worker's `cwd` (`modelsDir`) so native
 * `sherpa-onnx` and `espeak-ng` receive pure-ASCII relative paths instead of
 * non-ASCII Windows profile paths that fail ANSI Win32 file APIs.
 */
export class WorkerModelsDirScope {
  private currentModelsDir: string | null = null;
  private readonly mkdir: (target: string, options: { recursive: boolean }) => void;
  private readonly chdir: (target: string) => void;
  private readonly baseCwd: string;
  private readonly pathApi: WorkerPathApi;

  constructor(deps: WorkerModelsDirScopeDeps = {}) {
    this.mkdir = deps.mkdirSync ?? mkdirSync;
    this.chdir = deps.chdir ?? process.chdir;
    this.baseCwd = deps.baseCwd ?? process.cwd();
    this.pathApi = deps.pathApi ?? path;
  }

  enterModelsDir(modelsDir: string): string {
    if (!modelsDir.trim()) {
      throw new Error("modelsDir must be a non-empty path");
    }
    // Always resolve against the worker's initial cwd so relative modelsDir values
    // do not drift after earlier process.chdir() calls.
    const resolvedModelsDir = this.pathApi.resolve(this.baseCwd, modelsDir);
    if (this.currentModelsDir !== resolvedModelsDir) {
      this.mkdir(resolvedModelsDir, { recursive: true });
      this.chdir(resolvedModelsDir);
      this.currentModelsDir = resolvedModelsDir;
    }
    return resolvedModelsDir;
  }

  resolveRelative(modelsDir: string, targetPath: string): string {
    const resolvedModelsDir = this.enterModelsDir(modelsDir);
    return resolveSherpaRelativePath(resolvedModelsDir, targetPath, this.pathApi);
  }

  /**
   * Runs `load` with `modelDir` as the cwd, then returns to `modelsDir`. The pinned
   * sherpa-onnx looks up external weights (`encoder.int8.weights`) in the cwd, not
   * beside the model, and aborts the process when they are missing.
   */
  loadFromModelDir<T>(modelsDir: string, modelDir: string, load: () => T): T {
    const resolvedModelsDir = this.enterModelsDir(modelsDir);
    this.chdir(this.pathApi.resolve(resolvedModelsDir, modelDir));
    try {
      return load();
    } finally {
      this.chdir(resolvedModelsDir);
    }
  }
}
