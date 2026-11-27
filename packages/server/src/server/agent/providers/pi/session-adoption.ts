/**
 * Sessions created while the configured engine was still upstream `pi` keep
 * pointing at its agent directory (`~/.pi/agent/sessions/...`) through their
 * persistence handle. A different engine (e.g. `lux`, a pi fork) keeps its
 * sessions under its own agent directory, and `--session` takes an explicit
 * path — so resuming such an agent would happily append the new engine's turns
 * into the other product's store, leaving both engines reading each other's
 * history.
 *
 * Resuming an agent that is still open in someone else's editor is not a thing
 * we can prevent, but we can stop *writing* there. On resume, a session file
 * that lives in the upstream agent directory is copied into the engine's own and the copied
 * file is what the engine opens. The original is never modified or removed:
 * it stays exactly where upstream left it, so the old engine (or the user)
 * still has the history it wrote.
 *
 * Only the upstream directory is adopted. A session anywhere else — a temp copy
 * made for an import, or a location the user chose on purpose — is resumed in
 * place, because moving those would be our tidiness applied to someone else's
 * decision.
 *
 * The pointer moves, the file does not.
 */
import { copyFile, mkdir, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

import type { Logger } from "pino";

/** Env vars that override the agent directory, most specific first. */
const AGENT_DIR_ENV_VARS = ["LUX_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const;
const DEFAULT_AGENT_DIR_NAME = ".lux";
const UPSTREAM_AGENT_DIR_NAME = ".pi";
const AGENT_DIR_SUBPATH = "agent";
const SESSIONS_SUBDIR = "sessions";

export interface SessionAdoptionInput {
  /** Absolute path of the session file the persistence handle points at. */
  sessionFile: string;
  /** Working directory of the resumed session; decides the target subdirectory. */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  logger?: Pick<Logger, "info" | "warn">;
}

export interface SessionAdoptionResult {
  /** Path the engine should open. The input path when no adoption happened. */
  path: string;
  /** True when the engine is now working on a copy inside our agent directory. */
  adopted: boolean;
}

/**
 * Mirrors the engine's own session directory naming: the cwd with its leading
 * separator dropped, and every `/`, `\` or `:` replaced by `-`, wrapped in `--`.
 */
export function encodeSessionDirName(cwd: string): string {
  const normalized = resolve(cwd);
  const flattened = normalized.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return `--${flattened}--`;
}

export function resolveAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  for (const variable of AGENT_DIR_ENV_VARS) {
    const value = env[variable];
    if (value && value.trim().length > 0) return resolve(value);
  }
  return join(homeDir, DEFAULT_AGENT_DIR_NAME, AGENT_DIR_SUBPATH);
}

export function resolveAgentSessionsDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string {
  return join(resolveAgentDir(env, homeDir), SESSIONS_SUBDIR);
}

/**
 * Places an upstream `pi` installation keeps its sessions. Only these are
 * adopted: they are the sessions that predate us and that our engine would
 * otherwise append into.
 */
export function resolveUpstreamSessionsDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): string[] {
  const dirs = [join(homeDir, UPSTREAM_AGENT_DIR_NAME, AGENT_DIR_SUBPATH, SESSIONS_SUBDIR)];
  const override = env.PI_CODING_AGENT_DIR;
  if (override && override.trim().length > 0) {
    const fromOverride = join(resolve(override), SESSIONS_SUBDIR);
    if (!dirs.includes(fromOverride)) dirs.push(fromOverride);
  }
  return dirs;
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every session file starts with a header line carrying a stable id:
 * `{"type":"session","version":3,"id":"<uuid>","timestamp":…,"cwd":…}`.
 * Reading just the first chunk keeps this cheap on long sessions.
 */
async function readSessionId(file: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, "r");
    const buffer = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
    if (!firstLine) return null;
    const parsed: unknown = JSON.parse(firstLine);
    if (typeof parsed !== "object" || parsed === null) return null;
    const header = parsed as { type?: unknown; id?: unknown };
    if (header.type !== "session" || typeof header.id !== "string") return null;
    return header.id;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Adoption has to converge, not fork: if this same session (same header id) is
 * already in our directory, keep working on that file. Otherwise a resume that
 * closed before the new pointer was persisted would copy the upstream file
 * again, silently abandoning the turns Lux had written in between.
 */
async function findAdoptedCopy(targetDir: string, sessionId: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(targetDir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".jsonl")) continue;
    const candidate = join(targetDir, entry);
    if ((await readSessionId(candidate)) === sessionId) return candidate;
  }
  return null;
}

function isInside(child: string, parent: string): boolean {
  const normalizedParent = resolve(parent);
  const normalizedChild = resolve(child);
  if (normalizedChild === normalizedParent) return true;
  return normalizedChild.startsWith(
    normalizedParent.endsWith(sep) ? normalizedParent : `${normalizedParent}${sep}`,
  );
}

/**
 * Picks a target path that does not overwrite an existing session. Adoption can
 * run twice for the same agent (a resume that crashed before the pointer was
 * persisted, or two agents sharing one upstream session), and silently
 * overwriting one with the other would destroy history.
 */
async function uniqueTargetPath(targetDir: string, fileName: string): Promise<string> {
  const extension = fileName.endsWith(".jsonl") ? ".jsonl" : "";
  const stem = extension ? fileName.slice(0, -extension.length) : fileName;
  let candidate = join(targetDir, fileName);
  let attempt = 2;
  while (await fileExists(candidate)) {
    candidate = join(targetDir, `${stem}-adopted-${attempt}${extension}`);
    attempt += 1;
  }
  return candidate;
}

/**
 * Copies a session file that lives outside our agent directory into it.
 *
 * Never throws: adoption is a tidiness concern, and failing to copy must not
 * cost the user their session. When it cannot copy, it returns the original
 * path so the resume proceeds exactly as it did before this existed — and says
 * so, because a silent downgrade is how you end up believing sessions are in
 * one place while they are in another.
 */
export async function adoptSessionFile(
  input: SessionAdoptionInput,
): Promise<SessionAdoptionResult> {
  const { sessionFile, cwd, env = process.env, homeDir = homedir(), logger } = input;
  const unchanged: SessionAdoptionResult = { path: sessionFile, adopted: false };

  if (!(await fileExists(sessionFile))) {
    // The resume will fail with the engine's own error; that message is more
    // accurate than anything we could invent here.
    return unchanged;
  }

  const sessionsDir = resolveAgentSessionsDir(env, homeDir);
  if (isInside(sessionFile, sessionsDir)) return unchanged;

  const upstreamDirs = resolveUpstreamSessionsDirs(env, homeDir).filter(
    (dir) => dir !== sessionsDir,
  );
  if (!upstreamDirs.some((dir) => isInside(sessionFile, dir))) return unchanged;

  try {
    const targetDir = join(sessionsDir, encodeSessionDirName(cwd));
    await mkdir(targetDir, { recursive: true });
    const sessionId = await readSessionId(sessionFile);
    const existing = sessionId ? await findAdoptedCopy(targetDir, sessionId) : null;
    if (existing) {
      logger?.info(
        { sessionFile, adoptedSessionFile: existing, cwd },
        "Pi: session already adopted; continuing the copy in the Lux agent directory",
      );
      return { path: existing, adopted: true };
    }
    const targetFile = await uniqueTargetPath(targetDir, basename(sessionFile));
    await copyFile(sessionFile, targetFile);
    logger?.info(
      { sessionFile, adoptedSessionFile: targetFile, cwd },
      "Pi: adopted session into the Lux agent directory (original left untouched)",
    );
    return { path: targetFile, adopted: true };
  } catch (error) {
    logger?.warn(
      { err: error, sessionFile, sessionsDir, cwd },
      "Pi: could not adopt session into the Lux agent directory; resuming in place",
    );
    return unchanged;
  }
}
