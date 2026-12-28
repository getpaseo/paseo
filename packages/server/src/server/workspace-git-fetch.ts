import { access } from "node:fs/promises";
import { join } from "node:path";
import type { ProcessEnvRecord } from "./paseo-env.js";
import { runQuarantinedGitFetch } from "../utils/git-quarantined-fetch.js";
import { runBackgroundGitRepositoryOperation } from "../utils/git-repository-queue.js";
import type { RunGitCommand } from "../utils/run-git-command.js";

const HEADLESS_DBUS_SESSION_BUS_ADDRESS = "unix:path=/dev/null";
// Stored credentials still come from `credential.helper`; these only stop Git and helpers asking.
const NON_INTERACTIVE_FETCH_CONFIG = ["-c", "credential.interactive=false", "-c", "core.askPass="];
// PuTTY's programs do not take OpenSSH's `-o` options.
const PUTTY_SSH_PROGRAM = /(^|[\\/"'\s])(tortoise)?plink(\.exe)?["']?(\s|$)/i;
// The `ssh.variant` values that do not take `-o`; Git treats any other value as OpenSSH.
const NON_OPENSSH_VARIANTS = new Set(["plink", "putty", "tortoiseplink", "simple"]);
const SSH_BATCH_MODE_SETTING = /(BatchMode(?:\s*=\s*|\s+))(?:yes|no)\b/gi;
// Matches when the first BatchMode setting, the one OpenSSH keeps, is `yes`.
const SSH_BATCH_MODE_ENABLED = /^(?:(?!BatchMode).)*BatchMode(?:\s*=\s*|\s+)yes\b/is;
const GIT_FETCH_AUTH_ERROR_PATTERN =
  /\b(terminal prompts disabled|could not read (?:username|password)|unable to get password from user|authentication failed|invalid username or (?:password|token)|invalid credentials|bad credentials|logon failed|access denied|permission denied|host key verification failed|too many authentication failures|agent refused operation|returned error: (?:401|403)|http (?:401|403)|401 unauthorized|403 forbidden)\b/i;

function extractGitFetchErrorText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    const stderr =
      "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
        ? (error as { stderr: string }).stderr
        : "";
    return stderr ? `${error.message}\n${stderr}` : error.message;
  }
  if (error && typeof error === "object" && "stderr" in error && typeof error.stderr === "string") {
    return error.stderr;
  }
  return String(error);
}

/**
 * Classifies git fetch errors that will keep failing without user intervention
 * (missing credentials, disabled prompts, bad tokens, SSH key/host rejections).
 */
export function isGitFetchAuthError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }
  return GIT_FETCH_AUTH_ERROR_PATTERN.test(extractGitFetchErrorText(error));
}

export interface BackgroundFetchEnvOptions {
  platform?: NodeJS.Platform;
  env?: ProcessEnvRecord;
  uid?: number | null;
  socketExists?: (socketPath: string) => boolean | Promise<boolean>;
}

/**
 * Builds the non-interactive subprocess environment overlay for background `git fetch`.
 * Keeps `credential.helper` active so stored credentials work, while blocking terminal,
 * SSH, and GUI prompts as well as Linux D-Bus autolaunch when no session bus exists.
 */
export async function buildBackgroundFetchEnvOverlay(
  options: BackgroundFetchEnvOptions = {},
): Promise<ProcessEnvRecord> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const overlay: ProcessEnvRecord = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GCM_INTERACTIVE: "0",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
  };
  if (platform !== "linux") {
    return overlay;
  }

  const dbusAddress = env.DBUS_SESSION_BUS_ADDRESS?.trim() ?? "";
  const needsDbusFallback = dbusAddress === "" || dbusAddress.startsWith("autolaunch:");
  if (!needsDbusFallback) {
    return overlay;
  }

  const uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;
  const socketExists = options.socketExists ?? pathExists;
  const runtimeBusSocket = await findLinuxSessionBusSocket(env, uid, socketExists);
  overlay.DBUS_SESSION_BUS_ADDRESS = runtimeBusSocket
    ? `unix:path=${runtimeBusSocket}`
    : HEADLESS_DBUS_SESSION_BUS_ADDRESS;
  return overlay;
}

async function pathExists(socketPath: string): Promise<boolean> {
  try {
    await access(socketPath);
    return true;
  } catch {
    return false;
  }
}

async function findLinuxSessionBusSocket(
  env: ProcessEnvRecord,
  uid: number | null,
  socketExists: (socketPath: string) => boolean | Promise<boolean>,
): Promise<string | null> {
  const candidates = new Set<string>();
  const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntimeDir) {
    candidates.add(join(xdgRuntimeDir, "bus"));
  }
  if (uid !== null && uid >= 0) {
    candidates.add(`/run/user/${uid}/bus`);
  }
  for (const candidate of candidates) {
    if (await socketExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

async function readGitSshConfig(
  cwd: string,
  run: RunGitCommand,
): Promise<{ command: string; variant: string }> {
  const { stdout } = await run(["config", "--get-regexp", "^(core\\.sshcommand|ssh\\.variant)$"], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  // Later lines come from more specific config files, so they win.
  const values = new Map(
    stdout.split("\n").map((line): [string, string] => {
      const [key = "", ...value] = line.split(" ");
      return [key, value.join(" ").trim()];
    }),
  );
  return {
    command: values.get("core.sshcommand") ?? "",
    variant: values.get("ssh.variant") ?? "",
  };
}

/**
 * Makes SSH fail instead of asking for a passphrase or host confirmation, on top of the command
 * Git would run anyway. Returns null to leave SSH as configured.
 */
async function composeBatchModeSshCommand(input: {
  cwd: string;
  run: RunGitCommand;
  env: ProcessEnvRecord;
}): Promise<string | null> {
  const { cwd, run, env } = input;
  const fromEnv = env.GIT_SSH_COMMAND?.trim();
  // Nothing to add, so spare the warm fetch a config read.
  if (fromEnv && SSH_BATCH_MODE_ENABLED.test(fromEnv)) return fromEnv;
  const config = await readGitSshConfig(cwd, run);
  // Git's precedence: GIT_SSH_COMMAND, then core.sshCommand, then GIT_SSH.
  const configured = fromEnv || config.command;
  // GIT_SSH names a program, not a command line, so there is nowhere to add an option.
  if (!configured && env.GIT_SSH?.trim()) return null;
  const command = configured || "ssh";
  const variant = env.GIT_SSH_VARIANT || config.variant;
  if (PUTTY_SSH_PROGRAM.test(command) || NON_OPENSSH_VARIANTS.has(variant)) return null;
  // OpenSSH keeps the first value it reads, so appending cannot override an existing setting.
  if (command.search(SSH_BATCH_MODE_SETTING) !== -1) {
    return command.replace(SSH_BATCH_MODE_SETTING, "$1yes");
  }
  return `${command} -o BatchMode=yes`;
}

async function buildRemoteFetchEnvOverlay(input: {
  cwd: string;
  run: RunGitCommand;
  options: BackgroundFetchEnvOptions;
}): Promise<ProcessEnvRecord> {
  const { cwd, run, options } = input;
  const overlay = await buildBackgroundFetchEnvOverlay(options);
  const sshCommand = await composeBatchModeSshCommand({
    cwd,
    run,
    env: options.env ?? process.env,
  });
  return sshCommand ? { ...overlay, GIT_SSH_COMMAND: sshCommand } : overlay;
}

export interface WorkspaceGitFetchOptions extends BackgroundFetchEnvOptions {
  /** Configured remote names, fetched in order. */
  remotes: readonly string[];
  /** Pre-resolved `<commonDir>/objects` directory memoized on `RepoGitTarget`. */
  objectsDir?: string;
  /**
   * When true, `RepoGitTarget.knownRefs` is already warm, so a no-op quarantined fetch
   * (`git fetch --dry-run --porcelain` with an empty plan) skips both `before` and `after`
   * `for-each-ref` snapshots. Any non-empty plan still captures both snapshots around ref
   * publication.
   */
  skipRefSnapshotsWhenNoOp?: boolean;
}

export interface WorkspaceGitFetchResult {
  changes: WorkspaceGitRemoteRefChange[] | null;
  nonRemoteRefsChanged?: boolean;
  remoteRefs?: ReadonlySet<string>;
  allRefs?: ReadonlyMap<string, string>;
  objectsDir?: string;
  /** The remotes that could not be refreshed; refs from the others are still published. */
  failures: readonly GitRemoteFetchFailure[];
}

export interface GitRemoteFetchFailure {
  remote: string;
  error: unknown;
}

export interface WorkspaceGitFetchObserver {
  onRefSnapshot(phase: "before" | "after"): void;
}

export type WorkspaceGitRemoteRefChange =
  | { kind: "moved"; ref: string; beforeOid: string; afterOid: string }
  | { kind: "added"; ref: string; afterOid: string }
  | { kind: "deleted"; ref: string; beforeOid: string };

export async function fetchWorkspaceGitRemotes(
  cwd: string,
  observer: WorkspaceGitFetchObserver,
  run: RunGitCommand,
  options: WorkspaceGitFetchOptions,
): Promise<WorkspaceGitFetchResult> {
  const skipRefSnapshotsWhenNoOp = options.skipRefSnapshotsWhenNoOp === true;
  const beforeSnapshot: { taken: boolean; refs: Map<string, string> | null } = {
    taken: false,
    refs: null,
  };
  let after: Map<string, string> | null = null;
  let resolvedObjectsDir: string | undefined;
  let snapshotError: unknown | null = null;
  const fetchFailures: GitRemoteFetchFailure[] = [];

  const captureBeforeSnapshot = async (): Promise<void> => {
    if (beforeSnapshot.taken) return;
    beforeSnapshot.taken = true;
    try {
      beforeSnapshot.refs = await readWorkspaceGitRefs(cwd, run);
      observer.onRefSnapshot("before");
    } catch (caught) {
      snapshotError = caught;
    }
  };
  // Without both ref snapshots, no remote's result can be trusted.
  const failures = (): GitRemoteFetchFailure[] => {
    if (snapshotError === null) return fetchFailures;
    return options.remotes.map(
      (remote) =>
        fetchFailures.find((failure) => failure.remote === remote) ?? {
          remote,
          error: snapshotError,
        },
    );
  };

  const envOverlay = await buildRemoteFetchEnvOverlay({ cwd, run, options });
  const fetchRemote = async (remote: string): Promise<void> => {
    if (!skipRefSnapshotsWhenNoOp) {
      await captureBeforeSnapshot();
    }
    try {
      const fetched = await runQuarantinedGitFetch({
        cwd,
        remote,
        prune: true,
        config: NON_INTERACTIVE_FETCH_CONFIG,
        // Terminal prompting and graphical credential prompting have separate controls.
        // Keep cached credentials available, but never start a login or D-Bus autolaunch from a passive fetch.
        envOverlay,
        timeout: 120_000,
        reflogMessage: `fetch ${remote} --prune (paseo background fetch)`,
        run,
        objectsDir: resolvedObjectsDir ?? options.objectsDir,
        beforePublishRefs: skipRefSnapshotsWhenNoOp ? captureBeforeSnapshot : undefined,
      });
      resolvedObjectsDir = fetched.objectsDir;
    } catch (error) {
      fetchFailures.push({ remote, error });
    }
  };
  for (const remote of options.remotes) {
    // One queue turn per remote, so a waiting user operation does not sit behind all of them.
    await runBackgroundGitRepositoryOperation(cwd, () => fetchRemote(remote));
  }

  if (skipRefSnapshotsWhenNoOp && !beforeSnapshot.taken) {
    const noOpResult: WorkspaceGitFetchResult = {
      changes: [],
      nonRemoteRefsChanged: false,
      failures: failures(),
    };
    if (resolvedObjectsDir) {
      noOpResult.objectsDir = resolvedObjectsDir;
    }
    return noOpResult;
  }

  try {
    after = await readWorkspaceGitRefs(cwd, run);
  } catch (caught) {
    snapshotError ??= caught;
  }
  const before = beforeSnapshot.refs;
  if (!before || !after) {
    const unclassifiedResult: WorkspaceGitFetchResult = {
      changes: null,
      failures: failures(),
    };
    if (resolvedObjectsDir) {
      unclassifiedResult.objectsDir = resolvedObjectsDir;
    }
    return unclassifiedResult;
  }
  const diff = diffWorkspaceGitRefs(before, after);
  const result: WorkspaceGitFetchResult = {
    changes: diff.remoteChanges,
    nonRemoteRefsChanged: diff.nonRemoteRefsChanged,
    remoteRefs: collectWorkspaceGitRemoteRefs(after),
    allRefs: after,
    failures: failures(),
  };
  if (resolvedObjectsDir) {
    result.objectsDir = resolvedObjectsDir;
  }
  observer.onRefSnapshot("after");
  return result;
}

export function collectWorkspaceGitRemoteRefs(refs: ReadonlyMap<string, string>): Set<string> {
  const remotePrefix = "refs/remotes/";
  return new Set(
    [...refs.keys()]
      .filter((ref) => ref.startsWith(remotePrefix))
      .map((ref) => ref.slice(remotePrefix.length)),
  );
}

async function readWorkspaceGitRefs(cwd: string, run: RunGitCommand): Promise<Map<string, string>> {
  const { stdout } = await run(["for-each-ref", "--format=%(refname)%00%(objectname)"], {
    cwd,
  });
  return parseWorkspaceGitRefs(stdout);
}

export async function tryReadWorkspaceGitRefs(
  cwd: string,
  run: RunGitCommand,
): Promise<Map<string, string> | null> {
  try {
    const result = await run(["for-each-ref", "--format=%(refname)%00%(objectname)"], {
      cwd,
    });
    if (result.exitCode !== 0) {
      return null;
    }
    const refs = parseWorkspaceGitRefs(result.stdout);
    if (result.stdout.trim().length > 0 && refs.size === 0) {
      return null;
    }
    return refs;
  } catch {
    return null;
  }
}

export function parseWorkspaceGitRefs(stdout: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [ref, objectId] = line.split("\0");
    if (ref?.startsWith("refs/") && objectId) {
      refs.set(ref, objectId);
    }
  }
  return refs;
}

export interface WorkspaceGitRefDiff {
  remoteChanges: WorkspaceGitRemoteRefChange[];
  nonRemoteRefsChanged: boolean;
}

export function diffWorkspaceGitRefs(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): WorkspaceGitRefDiff {
  const remotePrefix = "refs/remotes/";
  const beforeRemote = new Map<string, string>();
  const afterRemote = new Map<string, string>();
  let nonRemoteRefsChanged = false;
  for (const [ref, objectId] of before) {
    if (ref.startsWith(remotePrefix)) {
      beforeRemote.set(ref.slice(remotePrefix.length), objectId);
    } else if (after.get(ref) !== objectId) {
      nonRemoteRefsChanged = true;
    }
  }
  for (const [ref, objectId] of after) {
    if (ref.startsWith(remotePrefix)) {
      afterRemote.set(ref.slice(remotePrefix.length), objectId);
    } else if (!before.has(ref)) {
      nonRemoteRefsChanged = true;
    }
  }
  return {
    remoteChanges: diffWorkspaceGitRemoteRefs(beforeRemote, afterRemote),
    nonRemoteRefsChanged,
  };
}

export function diffWorkspaceGitRemoteRefs(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): WorkspaceGitRemoteRefChange[] {
  const changes: WorkspaceGitRemoteRefChange[] = [];
  for (const [ref, objectId] of after) {
    const beforeOid = before.get(ref);
    if (beforeOid === undefined) {
      changes.push({ kind: "added", ref, afterOid: objectId });
    } else if (beforeOid !== objectId) {
      changes.push({ kind: "moved", ref, beforeOid, afterOid: objectId });
    }
  }
  for (const [ref, beforeOid] of before) {
    if (!after.has(ref)) {
      changes.push({ kind: "deleted", ref, beforeOid });
    }
  }
  return changes;
}
