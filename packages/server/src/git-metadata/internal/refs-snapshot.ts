import type { GitCommandResult, RunGitCommand } from "../../utils/run-git-command.js";
import type { GitConfigLogger, GitConfigSnapshot } from "./config-snapshot.js";
import { ownRetainedString } from "./own-retained-string.js";
import { READ_ONLY_GIT_ENV } from "./read-only-git-env.js";

const SYNTHETIC_PR_REMOTE_PREFIX = "paseo-pr-";

const FOR_EACH_REF_ARGS = [
  "for-each-ref",
  "--format=%(refname)%00%(symref)%00%(upstream)%00%(upstream:remoteref)%00%(objectname)%00%(upstream:track,nobracket)",
  "refs/heads/",
  "refs/remotes/",
] as const;

export interface RepoRefsSnapshot {
  readonly refs: ReadonlySet<string>;
  readonly refOids: ReadonlyMap<string, string>;
  readonly upstreams: ReadonlyMap<string, string>;
  readonly branchUpstreams: ReadonlyMap<string, { readonly ref: string; readonly track: string }>;
  readonly remoteHeads: ReadonlyMap<string, string>;
  readonly remotes: readonly string[];
}

function isSyntheticPrRemoteName(remote: string): boolean {
  return remote.startsWith(SYNTHETIC_PR_REMOTE_PREFIX);
}

function collectRemoteHeads(
  symrefs: ReadonlyMap<string, string>,
  refs: ReadonlySet<string>,
): Map<string, string> {
  const remoteHeads = new Map<string, string>();
  for (const [ref, target] of symrefs) {
    if (!ref.startsWith("refs/remotes/") || !ref.endsWith("/HEAD")) {
      continue;
    }
    const remote = ref.slice("refs/remotes/".length, -"/HEAD".length);
    if (isSyntheticPrRemoteName(remote)) {
      continue;
    }
    if (target.startsWith("refs/remotes/") && refs.has(target)) {
      remoteHeads.set(ownRetainedString(remote), target);
    }
  }
  return remoteHeads;
}

function recordForEachRefLine(
  line: string,
  state: {
    readonly refs: Set<string>;
    readonly refOids: Map<string, string>;
    readonly upstreams: Map<string, string>;
    readonly branchUpstreams: Map<string, { readonly ref: string; readonly track: string }>;
    readonly symrefs: Map<string, string>;
  },
): void {
  const parts = line.split("\0");
  const rawRef = parts[0] ?? "";
  if (!rawRef) {
    return;
  }
  const ref = ownRetainedString(rawRef);
  const rawSymref = parts[1] ?? "";
  const rawUpstream = parts[2] ?? "";
  const rawUpstreamSource = parts[3] ?? "";
  const rawObjectName = parts[4] ?? "";
  const rawUpstreamTrack = parts[5] ?? "";

  state.refs.add(ref);
  if (rawObjectName) {
    state.refOids.set(ref, ownRetainedString(rawObjectName));
  }
  if (rawSymref) {
    state.symrefs.set(ref, ownRetainedString(rawSymref));
  }
  if (ref.startsWith("refs/heads/")) {
    state.branchUpstreams.set(ref, {
      ref: ownRetainedString(rawUpstream),
      track: ownRetainedString(rawUpstreamTrack),
    });
  }
  // A branch stands for its upstream only when the remote branch carries the same name. Git
  // also tracks the start point (`git switch -c feature origin/main`), which says nothing about
  // which branch the user means.
  if (rawUpstream && rawUpstreamSource === rawRef) {
    state.upstreams.set(ref, ownRetainedString(rawUpstream));
  }
}

export function parseForEachRefOutput(
  stdout: string,
  remotes: readonly string[],
): RepoRefsSnapshot {
  const refs = new Set<string>();
  const refOids = new Map<string, string>();
  const upstreams = new Map<string, string>();
  const branchUpstreams = new Map<string, { readonly ref: string; readonly track: string }>();
  const symrefs = new Map<string, string>();
  const state = { refs, refOids, upstreams, branchUpstreams, symrefs };

  let cursor = 0;
  while (cursor < stdout.length) {
    const newlineIndex = stdout.indexOf("\n", cursor);
    const end = newlineIndex === -1 ? stdout.length : newlineIndex;
    const lineEnd = end > cursor && stdout.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = stdout.slice(cursor, lineEnd);
    cursor = newlineIndex === -1 ? stdout.length : newlineIndex + 1;
    if (line) {
      recordForEachRefLine(line, state);
    }
  }

  const remoteHeads = collectRemoteHeads(symrefs, refs);
  const ownedRemotes = Array.from(new Set(remotes), (remote) => ownRetainedString(remote)).sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );

  return {
    refs,
    refOids,
    upstreams,
    branchUpstreams,
    remoteHeads,
    remotes: ownedRemotes,
  };
}

function parseRemoteNames(stdout: string): readonly string[] {
  return stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((remote) => ownRetainedString(remote))
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * Stateless `for-each-ref` (+ optional `git remote`) reader shared by both `GitMetadataReader`
 * and standalone callers such as `worktree-base-ref.ts`. Throws on Git failures or truncated
 * output so callers never mistake an incomplete listing for an empty repository.
 */
export async function readRepoRefsSnapshot(
  cwd: string,
  runGit: RunGitCommand,
  options?: { readonly remotes?: readonly string[]; readonly logger?: GitConfigLogger },
): Promise<RepoRefsSnapshot> {
  const [refsResult, remotesResult] = await Promise.all([
    runGit([...FOR_EACH_REF_ARGS], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger: options?.logger,
    }),
    options?.remotes !== undefined
      ? Promise.resolve<GitCommandResult | null>(null)
      : runGit(["remote"], {
          cwd,
          envOverlay: READ_ONLY_GIT_ENV,
          logger: options?.logger,
        }),
  ]);
  if (refsResult.truncated || remotesResult?.truncated) {
    throw new Error("Git ref or remote listing was truncated before completion.");
  }
  const remotes =
    options?.remotes !== undefined
      ? options.remotes
      : parseRemoteNames(remotesResult?.stdout ?? "");
  return parseForEachRefOutput(refsResult.stdout, remotes);
}

export async function runForEachRefSnapshotForCache(input: {
  readonly cwd: string;
  readonly runGit: RunGitCommand;
  readonly config: GitConfigSnapshot | null;
  readonly hasLegacyRemotes: boolean;
  readonly logger?: GitConfigLogger;
}): Promise<RepoRefsSnapshot | null> {
  const knownRemotes =
    input.config !== null && !input.hasLegacyRemotes ? input.config.getRemotes() : undefined;
  let refsResult: GitCommandResult;
  let remotesResult: GitCommandResult | null;
  try {
    [refsResult, remotesResult] = await Promise.all([
      input.runGit([...FOR_EACH_REF_ARGS], {
        cwd: input.cwd,
        envOverlay: READ_ONLY_GIT_ENV,
        logger: input.logger,
      }),
      knownRemotes !== undefined
        ? Promise.resolve<GitCommandResult | null>(null)
        : input.runGit(["remote"], {
            cwd: input.cwd,
            envOverlay: READ_ONLY_GIT_ENV,
            logger: input.logger,
          }),
    ]);
  } catch {
    return null;
  }
  if (refsResult.truncated || remotesResult?.truncated) {
    return null;
  }
  const remotes =
    knownRemotes !== undefined ? knownRemotes : parseRemoteNames(remotesResult?.stdout ?? "");
  return parseForEachRefOutput(refsResult.stdout, remotes);
}
