import { spawn } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createIsolatedGitEnv } from "../utils/git-test-env.js";
import { createTempDir, removeTempDir, removeTempDirSync } from "./temp-dir.js";

export type GitFixtureOptions =
  | {
      dir?: undefined;
      withRemote?: boolean;
      branch?: string;
      cleanup?: "test" | "manual";
    }
  | {
      dir: string;
      initialCommit?: "empty" | "readme";
      branch?: string;
      withRemote?: never;
      cleanup?: never;
    };

export interface GitFixture {
  dir: string;
  headOid: string;
  remoteDir?: string;
  git: (args: string[], options?: { cwd?: string; input?: string }) => Promise<string>;
  cleanup: () => Promise<void>;
}

export type RefUpdate =
  | { action: "create"; ref: string; target: string }
  | { action: "update"; ref: string; target: string; oldTarget?: string }
  | { action: "delete"; ref: string; oldTarget?: string };

interface TemplateSpec {
  initialCommit: "empty" | "readme";
  branch: string;
  withRemote: boolean;
}

interface CachedTemplate {
  root: string;
  headOid: string;
}

const REPO_TEMPLATE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
  ["core.fsmonitor", "false"],
  ["commit.gpgsign", "false"],
  ["user.name", "Paseo Test"],
  ["user.email", "test@paseo.invalid"],
];

const REMOTE_TEMPLATE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

const templateCache = new Map<string, Promise<CachedTemplate>>();
const templateRoots = new Set<string>();
let exitCleanupRegistered = false;

/**
 * Create an isolated git repository fixture by copying a per-worker cached template repo.
 * When `withRemote` is true, also provisions a paired bare `origin` remote repository.
 * When `dir` is provided, populates that caller-owned directory directly without creating a temp dir.
 */
export async function createGitFixture(options?: GitFixtureOptions): Promise<GitFixture> {
  const spec: TemplateSpec = {
    initialCommit: options?.dir === undefined ? "readme" : (options.initialCommit ?? "readme"),
    branch: options?.branch ?? "main",
    withRemote: options?.dir === undefined && (options?.withRemote ?? false),
  };

  const template = await getOrCreateTemplate(spec);

  if (options?.dir !== undefined) {
    const dir = options.dir;
    await mkdir(dir, { recursive: true });
    await cp(path.join(template.root, "repo"), dir, { recursive: true });
    return buildGitFixture({
      dir,
      headOid: template.headOid,
      cleanup: () => Promise.resolve(),
    });
  }

  const fixtureRoot = await createTempDir("paseo-git-fixture-", { cleanup: options?.cleanup });
  const dir = path.join(fixtureRoot, "repo");
  const remoteDir = spec.withRemote ? path.join(fixtureRoot, "remote.git") : undefined;

  try {
    await cp(template.root, fixtureRoot, { recursive: true });
    if (remoteDir !== undefined) {
      await pointOriginToRemote(dir, remoteDir);
    }
  } catch (error) {
    await removeTempDir(fixtureRoot);
    throw error;
  }

  return buildGitFixture({
    dir,
    headOid: template.headOid,
    remoteDir,
    cleanup: () => removeTempDir(fixtureRoot),
  });
}

function buildGitFixture(input: {
  dir: string;
  headOid: string;
  remoteDir?: string;
  cleanup: () => Promise<void>;
}): GitFixture {
  let cleanupPromise: Promise<void> | null = null;
  return {
    dir: input.dir,
    headOid: input.headOid,
    ...(input.remoteDir !== undefined ? { remoteDir: input.remoteDir } : {}),
    git: (args, gitOptions) =>
      runGit(args, {
        cwd: gitOptions?.cwd ?? input.dir,
        input: gitOptions?.input,
      }),
    cleanup: () => {
      cleanupPromise ??= input.cleanup();
      return cleanupPromise;
    },
  };
}

/** Execute multiple ref updates atomically in a single `git update-ref --stdin -z` invocation. */
export async function batchUpdateRefs(cwd: string, ops: RefUpdate[]): Promise<void> {
  if (ops.length === 0) {
    return;
  }
  const input = ops.map(formatRefUpdateCommand).join("");
  await runGit(["update-ref", "--stdin", "-z"], { cwd, input });
}

function formatRefUpdateCommand(op: RefUpdate): string {
  switch (op.action) {
    case "create":
      return `create ${op.ref}\0${op.target}\0`;
    case "update":
      return `update ${op.ref}\0${op.target}\0${op.oldTarget ?? ""}\0`;
    case "delete":
      return `delete ${op.ref}\0${op.oldTarget ?? ""}\0`;
  }
}

/**
 * Remove cached git fixture templates created in this worker.
 * Called from Vitest `afterAll` setup because `pool: "forks"` terminates workers via `kill()`
 * and bypasses `process.once("exit")`.
 */
export async function cleanupGitFixtureTemplates(): Promise<void> {
  if (templateCache.size === 0 && templateRoots.size === 0) {
    return;
  }
  const entries = [...templateCache.entries()];
  for (const [key, promise] of entries) {
    if (templateCache.get(key) === promise) {
      templateCache.delete(key);
    }
  }
  const settled = await Promise.allSettled(entries.map(([, promise]) => promise));
  const rootsToRemove = new Set<string>();
  for (const result of settled) {
    if (result.status === "fulfilled") {
      rootsToRemove.add(result.value.root);
    }
  }
  if (templateCache.size === 0) {
    for (const root of templateRoots) {
      rootsToRemove.add(root);
    }
  }
  for (const root of rootsToRemove) {
    templateRoots.delete(root);
  }
  await Promise.all([...rootsToRemove].map((root) => removeTempDir(root)));
}

function getOrCreateTemplate(spec: TemplateSpec): Promise<CachedTemplate> {
  const key = JSON.stringify(spec);
  const existing = templateCache.get(key);
  if (existing) {
    return existing;
  }

  registerExitCleanup();
  const created = initializeTemplate(spec).catch((error) => {
    templateCache.delete(key);
    throw error;
  });
  templateCache.set(key, created);
  return created;
}

function registerExitCleanup(): void {
  if (exitCleanupRegistered) {
    return;
  }
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const root of templateRoots) {
      try {
        removeTempDirSync(root);
      } catch {
        // Best-effort cleanup during worker exit.
      }
    }
    templateRoots.clear();
  });
}

async function initializeTemplate(spec: TemplateSpec): Promise<CachedTemplate> {
  const root = await createTempDir("paseo-git-template-", { cleanup: "manual" });
  templateRoots.add(root);

  try {
    const repoDir = path.join(root, "repo");
    await mkdir(repoDir, { recursive: true });
    await runGit(["init", "-b", spec.branch], { cwd: repoDir });
    if (spec.initialCommit === "empty") {
      const config = REPO_TEMPLATE_CONFIG.flatMap(([key, value]) => ["-c", key + "=" + value]);
      await runGit([...config, "commit", "--allow-empty", "-m", "initial"], { cwd: repoDir });
    } else {
      await applyGitConfig(repoDir, REPO_TEMPLATE_CONFIG);

      await writeFile(path.join(repoDir, "README.md"), "initial\n", "utf8");
      await runGit(["add", "README.md"], { cwd: repoDir });
      await runGit(["commit", "-m", "initial commit"], { cwd: repoDir });
    }
    const headOid = await runGit(["rev-parse", "HEAD"], { cwd: repoDir });

    if (spec.withRemote) {
      const remoteDir = path.join(root, "remote.git");
      await mkdir(remoteDir, { recursive: true });
      await runGit(["init", "--bare", "-b", spec.branch], { cwd: remoteDir });
      await applyGitConfig(remoteDir, REMOTE_TEMPLATE_CONFIG);
      await runGit(["remote", "add", "origin", remoteDir], { cwd: repoDir });
      await runGit(["push", "-u", "origin", spec.branch], { cwd: repoDir });
    }

    return { root, headOid };
  } catch (error) {
    templateRoots.delete(root);
    await removeTempDir(root);
    throw error;
  }
}

async function applyGitConfig(
  cwd: string,
  entries: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  for (const [key, value] of entries) {
    await runGit(["config", key, value], { cwd });
  }
}

async function pointOriginToRemote(repoDir: string, remoteDir: string): Promise<void> {
  const configPath = path.join(repoDir, ".git", "config");
  const raw = await readFile(configPath, "utf8");
  const formattedUrl = formatGitConfigString(remoteDir);
  const pattern =
    /(\[remote "origin"\](?:\r?\n(?![ \t]*\[)[^\r\n]*)*?\r?\n[ \t]*url[ \t]*=[ \t]*).*$/m;
  const updated = raw.replace(pattern, (_match, prefix: string) => `${prefix}${formattedUrl}`);
  if (updated === raw) {
    throw new Error(`Expected [remote "origin"] url entry in ${configPath}`);
  }
  await writeFile(configPath, updated, "utf8");
}

export function formatGitConfigString(value: string): string {
  // Quote and C-escape so spaces, `#`, `;`, and Windows backslashes parse identically in git config.
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${escaped}"`;
}

function runGit(args: string[], options: { cwd: string; input?: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: options.cwd,
      env: createIsolatedGitEnv(),
      shell: false,
      windowsHide: true,
      stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let stdinError: Error | null = null;

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    };

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    child.on("error", (error) => {
      fail(error);
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          stdinError = error;
        }
      });
      child.stdin.end(options.input);
    }

    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      if (stdinError) {
        fail(stdinError);
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code !== 0) {
        const detail = stderr ? `: ${stderr}` : "";
        fail(
          new Error(
            `git ${args.join(" ")} failed with exit code ${String(code)} (signal ${signal ?? "none"})${detail}`,
          ),
        );
        return;
      }
      settled = true;
      resolve(stdout.trimEnd());
    });
  });
}
