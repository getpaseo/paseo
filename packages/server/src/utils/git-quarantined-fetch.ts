import { createHash, randomBytes } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import { hostname } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { ProcessEnvRecord } from "../server/paseo-env.js";
import { isGitVersionAtLeast, readGitVersion, type GitVersion } from "./git-version.js";
import { runGitCommand, type GitCommandResult, type RunGitCommand } from "./run-git-command.js";

export interface QuarantinedGitFetchOptions {
  cwd: string;
  remote: string;
  prune?: boolean;
  refspecs?: readonly string[];
  envOverlay?: ProcessEnvRecord;
  timeout?: number;
  reflogMessage?: string;
  run?: RunGitCommand;
  /** Pre-resolved live object directory (`git rev-parse --git-path objects`), avoiding a spawn on repeated fetches. */
  objectsDir?: string;
  /**
   * Called right before promoting staged objects / publishing refs whenever the fetch will
   * mutate refs. Never called on a Git >= 2.41 empty `--dry-run --porcelain` no-op or a
   * transfer that fails before ref publication.
   */
  beforePublishRefs?: () => Promise<void> | void;
}

export interface QuarantinedGitFetchResult {
  readonly objectsDir: string;
  /**
   * True when Git >= 2.41 `--dry-run --porcelain` ran cleanly with zero planned updates,
   * deletes, or rejections so no objects were promoted and no refs were modified.
   */
  readonly noOp: boolean;
}

export interface QuarantinedGitFetchDeps {
  /** Overrides the cached `git --version` probe, e.g. to exercise the Git < 2.41 path. */
  readGitVersion?: () => Promise<GitVersion | null>;
}

const STAGE_PREFIX = "tmp_objdir-paseo-fetch-";
const STAGE_NAME = /^tmp_objdir-paseo-fetch-([0-9a-f]{8})-(\d+)-([0-9a-f]{8})-[A-Za-z0-9]{6}$/;
const ORPHAN_MIN_AGE_MS = 60_000;
const FETCH_REPORT_MAX_BYTES = 64 * 1024 * 1024;
const QUIET_CONFIG = [
  "-c",
  "maintenance.auto=false",
  "-c",
  "gc.auto=0",
  "-c",
  "fetch.writeCommitGraph=false",
];
const PORCELAIN_ROW = /^([ +\-*t!=]) ([0-9a-f]+) ([0-9a-f]+) ([^ ]+)$/;
// A rejected ref in the human-readable fetch summary. The flag column is not translated.
const REJECTED_REF_ROW = /^ ! /m;
const PROMOTION_RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const PROMOTION_RETRIES = 5;
const PROMOTION_RETRY_DELAY_MS = 100;
const DEFAULT_REFLOG_MESSAGE = "fetch (paseo background fetch)";

let hostNsId: Promise<string> | null = null;

/** Identifies this host and PID namespace, so peers sharing a disk never probe each other's PIDs. */
function readHostNsId(): Promise<string> {
  hostNsId ??= readlink("/proc/self/ns/pid").then(
    (pidNamespace) => hashHostNamespace(pidNamespace),
    () => hashHostNamespace(""),
  );
  return hostNsId;
}

function hashHostNamespace(pidNamespace: string): string {
  return createHash("sha256").update(hostname()).update(pidNamespace).digest("hex").slice(0, 8);
}

/** Distinguishes this process from a restarted daemon that reuses the same PID. */
const INSTANCE_ID = randomBytes(4).toString("hex");
const activeStageDirs = new Set<string>();

interface GitInvocation {
  options: QuarantinedGitFetchOptions;
  run: RunGitCommand;
}

interface StagedFetch extends GitInvocation {
  /** The repository's live object store. */
  objectsDir: string;
  /** The private directory Git downloads into. */
  stageDir: string;
}

interface RefChanges extends GitInvocation {
  changes: readonly RefUpdate[];
}

interface RefTransaction extends RefChanges {
  kind: "delete" | "update";
}

/**
 * Fetches from `remote` without letting Git write into the repository's live object store.
 *
 * Git downloads into a private directory under `<objects>/tmp_objdir-paseo-fetch-*`, using the
 * repository's objects as alternates. When the transfer completes, the objects move into the
 * object store and the exact ref updates Git planned are applied locally with compare-and-swap.
 * A timeout, dropped connection, or crash leaves nothing in `<objects>/pack`.
 *
 * Git rejecting some refs (exit 1 with `!` rows) applies the accepted updates and then throws.
 */
export async function runQuarantinedGitFetch(
  options: QuarantinedGitFetchOptions,
  deps: QuarantinedGitFetchDeps = {},
): Promise<QuarantinedGitFetchResult> {
  const run = options.run ?? runGitCommand;
  const nsId = await readHostNsId();
  const { objectsDir, stageDir } = await prepareStageDir({ options, run, nsId });
  activeStageDirs.add(stageDir);
  try {
    const version = await (deps.readGitVersion ?? readGitVersion)();
    const staged: StagedFetch = { options, run, objectsDir, stageDir };
    if (isGitVersionAtLeast(version, [2, 41])) {
      return await fetchWithPorcelainPlan(staged);
    }
    return await fetchWithLiveRefUpdate(staged);
  } finally {
    await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => {},
    );
    activeStageDirs.delete(stageDir);
  }
}

async function prepareStageDir(input: {
  options: QuarantinedGitFetchOptions;
  run: RunGitCommand;
  nsId: string;
}): Promise<{ objectsDir: string; stageDir: string }> {
  const { options, run, nsId } = input;
  const createInObjectsDir = async (objectsDir: string): Promise<string> => {
    await sweepAbandonedStageDirs({ objectsDir, nsId });
    return mkdtemp(join(objectsDir, `${STAGE_PREFIX}${nsId}-${process.pid}-${INSTANCE_ID}-`));
  };

  if (options.objectsDir !== undefined) {
    try {
      const stageDir = await createInObjectsDir(options.objectsDir);
      return { objectsDir: options.objectsDir, stageDir };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }
  }

  const objectsDir = await resolveObjectsDir({ options, run });
  const stageDir = await createInObjectsDir(objectsDir);
  return { objectsDir, stageDir };
}

async function resolveObjectsDir({ options, run }: GitInvocation): Promise<string> {
  const { stdout } = await run(["rev-parse", "--git-path", "objects"], {
    cwd: options.cwd,
    envOverlay: options.envOverlay,
  });
  return resolve(options.cwd, stdout.trim());
}

interface FetchArgsInput {
  options: QuarantinedGitFetchOptions;
  mode: readonly string[];
}

function fetchArgs({ options, mode }: FetchArgsInput): string[] {
  return [
    ...QUIET_CONFIG,
    "fetch",
    ...mode,
    ...(options.prune ? ["--prune"] : []),
    "--no-recurse-submodules",
    options.remote,
    ...(options.refspecs ?? []),
  ];
}

function stageEnvOverlay({ options, objectsDir, stageDir }: StagedFetch): ProcessEnvRecord {
  const inherited =
    options.envOverlay?.GIT_ALTERNATE_OBJECT_DIRECTORIES ??
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  const live = quoteAlternateEntry(objectsDir);
  return {
    ...options.envOverlay,
    GIT_OBJECT_DIRECTORY: stageDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: inherited ? `${live}${delimiter}${inherited}` : live,
  };
}

// Git splits the list on the path delimiter unless an entry is a double-quoted C-style string.
function quoteAlternateEntry(path: string): string {
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

// Git >= 2.41: `--dry-run --porcelain` downloads the objects and prints the ref updates it
// would make, so the transfer happens once and the refs are applied locally afterwards.
async function fetchWithPorcelainPlan(staged: StagedFetch): Promise<QuarantinedGitFetchResult> {
  const { options, run, objectsDir, stageDir } = staged;
  const result = await run(fetchArgs({ options, mode: ["--dry-run", "--porcelain"] }), {
    cwd: options.cwd,
    timeout: options.timeout,
    acceptExitCodes: [0, 1],
    maxOutputBytes: FETCH_REPORT_MAX_BYTES,
    envOverlay: stageEnvOverlay(staged),
  });
  if (result.truncated || result.signal !== null) {
    throw new Error("Quarantined git fetch output was truncated or interrupted");
  }
  const plan = parseFetchPorcelain(result.stdout);
  // Exit 1 without a `!` row means the fetch failed before Git applied any ref updates
  // (for example the downloaded objects did not connect). Nothing in the plan is trustworthy.
  if (result.exitCode === 1 && plan.rejected.length === 0) {
    throw fetchFailure(result);
  }
  if (plan.updates.length === 0 && plan.deletes.length === 0) {
    if (result.exitCode === 1) {
      throw new Error(
        `Git fetch rejected ref updates: ${plan.rejected.join(", ")}${stderrSuffix(result.stderr)}`,
      );
    }
    return { objectsDir, noOp: true };
  }
  await options.beforePublishRefs?.();
  if (plan.updates.length > 0) {
    await promoteStagedObjects({ stageDir, objectsDir });
  }
  await publishRefs({ options, run, plan });
  if (result.exitCode === 1) {
    throw new Error(
      `Git fetch rejected ref updates: ${plan.rejected.join(", ")}${stderrSuffix(result.stderr)}`,
    );
  }
  return { objectsDir, noOp: false };
}

// Git < 2.41 has no machine-readable plan. Stage the transfer, promote it, then let a live
// fetch update refs; it finds every object locally and downloads nothing.
async function fetchWithLiveRefUpdate(staged: StagedFetch): Promise<QuarantinedGitFetchResult> {
  const { options, run, objectsDir, stageDir } = staged;
  const result = await run(fetchArgs({ options, mode: ["--dry-run"] }), {
    cwd: options.cwd,
    timeout: options.timeout,
    acceptExitCodes: [0, 1],
    // The ref summary is on stderr, and a rejection can follow any number of prune rows.
    maxStderrBytes: FETCH_REPORT_MAX_BYTES,
    envOverlay: stageEnvOverlay(staged),
  });
  // Exit 1 with a `!` row is a partial success: promote, and the live fetch below repeats Git's
  // own partial update and reports it. Without one the transfer failed, so nothing is promoted.
  if (result.exitCode === 1 && !REJECTED_REF_ROW.test(result.stderr)) {
    throw fetchFailure(result);
  }
  await options.beforePublishRefs?.();
  await promoteStagedObjects({ stageDir, objectsDir });
  await run(fetchArgs({ options, mode: [] }), {
    cwd: options.cwd,
    timeout: options.timeout,
    envOverlay: options.envOverlay,
  });
  return { objectsDir, noOp: false };
}

function fetchFailure(result: GitCommandResult): Error {
  return new Error(
    `Git fetch failed (exit code: ${String(result.exitCode)})${stderrSuffix(result.stderr)}`,
  );
}

function stderrSuffix(stderr: string): string {
  // Git prints the cause last.
  const text = stderr.trim().slice(-2048);
  return text ? `\n${text}` : "";
}

// ---- porcelain plan ----

interface RefUpdate {
  ref: string;
  oldOid: string;
  newOid: string;
}

interface FetchPlan {
  deletes: RefUpdate[];
  updates: RefUpdate[];
  rejected: string[];
}

/** Rows are `<flag> <old> <new> <ref>`. Column 0 is a literal space for a fast-forward. */
function parseFetchPorcelain(stdout: string): FetchPlan {
  const deletes: RefUpdate[] = [];
  const updates = new Map<string, RefUpdate>();
  const rejected: string[] = [];
  for (const line of stdout.split("\n")) {
    if (line === "") continue;
    const match = PORCELAIN_ROW.exec(line);
    if (!match) {
      throw new Error(`Unrecognized git fetch --porcelain row: ${JSON.stringify(line)}`);
    }
    const [, flag, oldOid, newOid, ref] = match as unknown as [
      string,
      string,
      string,
      string,
      string,
    ];
    // Git also reports what it wrote to FETCH_HEAD, such as an upstream no refspec maps.
    if (flag === "=" || ref === "FETCH_HEAD") continue;
    if (flag === "!") {
      rejected.push(ref);
    } else if (flag === "-") {
      deletes.push({ ref, oldOid, newOid });
    } else {
      // Git prints auto-followed tags twice.
      const seen = updates.get(ref);
      if (seen && seen.newOid !== newOid) {
        throw new Error(`Git fetch planned two different values for ${ref}`);
      }
      updates.set(ref, { ref, oldOid, newOid });
    }
  }
  return { deletes, updates: [...updates.values()], rejected };
}

interface FileMove {
  source: string;
  target: string;
}

// ---- promotion (mirrors Git's tmp_objdir_migrate order) ----

interface StageLocation {
  stageDir: string;
  objectsDir: string;
}

async function promoteStagedObjects({ stageDir, objectsDir }: StageLocation): Promise<void> {
  const entries = await readdir(stageDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{2}$/.test(entry.name)) continue;
    const target = join(objectsDir, entry.name);
    await mkdir(target, { recursive: true });
    for (const file of await readdir(join(stageDir, entry.name))) {
      await moveImmutableFile({
        source: join(stageDir, entry.name, file),
        target: join(target, file),
      });
    }
  }
  const stagedPacks = join(stageDir, "pack");
  const packFiles = await readdir(stagedPacks).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const promotable = packFiles.filter(
    (name) => name.startsWith("pack-") && !name.endsWith(".keep"),
  );
  // A pack is discoverable through its `.idx`, so every other file must be in place first.
  const ordered = [
    ...promotable.filter((name) => !name.endsWith(".idx")),
    ...promotable.filter((name) => name.endsWith(".idx")),
  ];
  if (ordered.length === 0) return;
  const livePacks = join(objectsDir, "pack");
  await mkdir(livePacks, { recursive: true });
  for (const name of ordered) {
    await moveImmutableFile({ source: join(stagedPacks, name), target: join(livePacks, name) });
  }
}

/** Objects are content-addressed, so a target that already exists holds the same bytes. */
async function moveImmutableFile(paths: FileMove): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await linkOrRename(paths);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return;
      const transient =
        process.platform === "win32" && code !== undefined && PROMOTION_RETRY_CODES.has(code);
      if (!transient || attempt >= PROMOTION_RETRIES) throw error;
      await new Promise((done) => setTimeout(done, PROMOTION_RETRY_DELAY_MS));
    }
  }
}

async function linkOrRename({ source, target }: FileMove): Promise<void> {
  try {
    await link(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    await rename(source, target);
    return;
  }
  await unlink(source).catch(() => {});
}

// ---- ref publication ----

async function publishRefs({
  options,
  run,
  plan,
}: GitInvocation & { plan: FetchPlan }): Promise<void> {
  // Prunes commit first: deleting `foo` and creating `foo/bar` conflicts inside one transaction.
  // A failed prune does not stop the updates; the first failure is reported at the end.
  let firstFailure: unknown;
  for (const [changes, kind] of [
    [plan.deletes, "delete"],
    [plan.updates, "update"],
  ] as const) {
    try {
      await commitRefTransaction({ options, run, changes, kind });
    } catch (error) {
      firstFailure ??= error;
    }
  }
  if (firstFailure !== undefined) throw firstFailure;
}

async function commitRefTransaction(transaction: RefTransaction): Promise<void> {
  if (transaction.changes.length === 0) return;
  try {
    await updateRefs(transaction);
    return;
  } catch {
    // One ref failed the batch. A ref someone else moved keeps their value; every other ref is
    // published on its own, so a locked ref cannot hold back unrelated branches.
    const stillExpected = await filterUntouchedRefs(transaction);
    let firstFailure: unknown;
    for (const change of stillExpected) {
      try {
        await updateRefs({ ...transaction, changes: [change] });
      } catch (error) {
        firstFailure ??= error;
      }
    }
    if (firstFailure !== undefined) throw firstFailure;
  }
}

async function updateRefs({ options, run, changes, kind }: RefTransaction): Promise<void> {
  if (changes.length === 0) return;
  const input = changes
    .map((change) =>
      kind === "delete"
        ? `delete ${change.ref}\0${change.oldOid}\0`
        : `update ${change.ref}\0${change.newOid}\0${change.oldOid}\0`,
    )
    .join("");
  await run(
    ["update-ref", "--stdin", "-z", "-m", options.reflogMessage ?? DEFAULT_REFLOG_MESSAGE],
    {
      cwd: options.cwd,
      envOverlay: options.envOverlay,
      input,
    },
  );
}

async function filterUntouchedRefs({ options, run, changes }: RefChanges): Promise<RefUpdate[]> {
  const current = new Map<string, string>();
  const { stdout } = await run(["for-each-ref", "--format=%(refname)%00%(objectname)"], {
    cwd: options.cwd,
    envOverlay: options.envOverlay,
  });
  for (const line of stdout.split("\n")) {
    const [ref, oid] = line.split("\0");
    if (ref && oid) current.set(ref, oid);
  }
  return changes.filter((change) => {
    const now = current.get(change.ref);
    return now === change.oldOid || (now === undefined && /^0+$/.test(change.oldOid));
  });
}

// ---- crash and orphan sweep ----

/**
 * Removes stage directories this namespace left behind. Only names with our own prefix and
 * shape are considered, and a PID from another host or PID namespace is never probed.
 */
interface SweepInput {
  objectsDir: string;
  nsId: string;
}

async function sweepAbandonedStageDirs({ objectsDir, nsId }: SweepInput): Promise<void> {
  let names: string[];
  try {
    names = await readdir(objectsDir);
  } catch {
    return;
  }
  for (const name of names) {
    const match = STAGE_NAME.exec(name);
    if (!match || match[1] !== nsId) continue;
    const path = join(objectsDir, name);
    if (await isAbandoned({ path, pid: Number(match[2]), instanceId: match[3]! })) {
      await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => {},
      );
    }
  }
}

interface StageOwner {
  path: string;
  pid: number;
  instanceId: string;
}

async function isAbandoned({ path, pid, instanceId }: StageOwner): Promise<boolean> {
  if (instanceId === INSTANCE_ID) return !activeStageDirs.has(path);
  if (pid === process.pid) return true;
  if (isProcessAlive(pid)) return false;
  // Guards against a PID that was reused between the probe and a stage that is still being written.
  const info = await stat(path).catch(() => null);
  return info !== null && Date.now() - info.mtimeMs > ORPHAN_MIN_AGE_MS;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
