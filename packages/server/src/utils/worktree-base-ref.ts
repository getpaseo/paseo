import { runGitCommand } from "./run-git-command.js";
import { buildBackgroundFetchEnvOverlay } from "../server/workspace-git-fetch.js";

const conventional = ["main", "master", "trunk", "develop"];
interface Snapshot {
  refs: Set<string>;
  upstreams: Map<string, string>;
  heads: Map<string, string>;
  remotes: string[];
  fetchSpecs: Map<string, string[]>;
}

async function readRefs(cwd: string): Promise<Snapshot> {
  const [refsResult, remotesResult, fetchSpecsResult] = await Promise.all([
    runGitCommand(
      [
        "for-each-ref",
        "--format=%(refname)%00%(symref)%00%(upstream)%00%(upstream:remoteref)",
        "refs/heads/",
        "refs/remotes/",
        "refs/tags/",
      ],
      { cwd },
    ),
    runGitCommand(["remote"], { cwd }),
    runGitCommand(["config", "--get-regexp", "^remote\\..*\\.fetch$"], {
      cwd,
      acceptExitCodes: [0, 1],
    }),
  ]);
  const refs = new Set<string>();
  const upstreams = new Map<string, string>();
  const symrefs = new Map<string, string>();
  for (const line of refsResult.stdout.split("\n")) {
    if (!line) continue;
    const [ref, symref, upstream, upstreamSource] = line.split("\0");
    refs.add(ref);
    if (symref) symrefs.set(ref, symref);
    // A branch stands for its upstream only when the remote branch carries the same name. Git
    // also tracks the start point (`git switch -c feature origin/main`), which says nothing about
    // which branch the user means.
    if (upstream && upstreamSource === ref) upstreams.set(ref, upstream);
  }
  const remotes = remotesResult.stdout
    .split("\n")
    .filter(Boolean)
    .sort((a, b) => b.length - a.length || a.localeCompare(b));
  const heads = new Map<string, string>();
  for (const [ref, target] of symrefs) {
    if (!ref.startsWith("refs/remotes/") || !ref.endsWith("/HEAD")) continue;
    if (target.startsWith("refs/remotes/") && refs.has(target)) {
      heads.set(ref.slice("refs/remotes/".length, -"/HEAD".length), target);
    }
  }
  const fetchSpecs = new Map<string, string[]>();
  for (const line of fetchSpecsResult.stdout.split("\n")) {
    const separator = line.indexOf(" ");
    if (separator === -1) continue;
    const remote = line.slice("remote.".length, separator - ".fetch".length);
    fetchSpecs.set(remote, [...(fetchSpecs.get(remote) ?? []), line.slice(separator + 1)]);
  }
  return { refs, upstreams, heads, remotes, fetchSpecs };
}
function tracked(s: Snapshot, branch: string): string | undefined {
  const upstream = s.upstreams.get(`refs/heads/${branch}`);
  return upstream?.startsWith("refs/remotes/") && s.refs.has(upstream) ? upstream : undefined;
}
function remoteForBranch(s: Snapshot, branch: string): string | undefined {
  const cached = (remote: string) => {
    const ref = trackingRefFor(s.fetchSpecs.get(remote) ?? [], { remote, branch });
    return ref && s.refs.has(ref) ? ref : undefined;
  };
  const origin = cached("origin");
  if (origin) return origin;
  const matches = s.remotes.map(cached).filter((ref): ref is string => !!ref);
  return matches.length === 1 ? matches[0] : undefined;
}
async function currentBranch(cwd: string): Promise<string | null> {
  const result = await runGitCommand(["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd,
    acceptExitCodes: [0, 1, 128],
  });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}
async function defaultRef(cwd: string, s: Snapshot): Promise<string | null> {
  const origin = s.heads.get("origin");
  if (origin) return tracked(s, origin.slice("refs/remotes/origin/".length)) ?? origin;
  if (s.heads.size === 1) return [...s.heads.values()][0];
  if (s.heads.size > 1) {
    const current = await currentBranch(cwd);
    const preferred = new Set(
      [...conventional, ...(current ? [current] : [])]
        .map((branch) => tracked(s, branch))
        .map(
          (ref) =>
            [...s.heads.entries()].find(([remote]) =>
              ref?.startsWith(`refs/remotes/${remote}/`),
            )?.[1],
        )
        .filter((ref): ref is string => !!ref),
    );
    if (preferred.size === 1) return [...preferred][0];
    return (
      s.heads.get("upstream") ?? [...s.heads.entries()].sort(([a], [b]) => a.localeCompare(b))[0][1]
    );
  }
  for (const branch of conventional) {
    const ref = tracked(s, branch) ?? remoteForBranch(s, branch);
    if (ref) return ref;
  }
  const locals = [...s.refs].filter((ref) => ref.startsWith("refs/heads/"));
  const conventionalLocal = conventional.find((branch) => s.refs.has(`refs/heads/${branch}`));
  let selected: string | null = null;
  if (conventionalLocal) selected = `refs/heads/${conventionalLocal}`;
  else if (locals.length === 1) selected = locals[0];
  else {
    const current = await currentBranch(cwd);
    if (current && s.refs.has(`refs/heads/${current}`)) selected = `refs/heads/${current}`;
  }
  return selected ? (tracked(s, selected.slice("refs/heads/".length)) ?? selected) : null;
}
export async function resolveRepositoryDefaultBaseRef(cwd: string): Promise<string | null> {
  return defaultRef(cwd, await readRefs(cwd));
}
function isInvalidBaseInput(input: string): boolean {
  return (
    input === "HEAD" || input.endsWith("/HEAD") || input.includes("..") || input.includes("@{")
  );
}

export async function resolveBaseRefInput(cwd: string, input?: string): Promise<string> {
  const requested = input?.trim() ?? "";
  const s = await readRefs(cwd);
  if (!requested) {
    const ref = await defaultRef(cwd, s);
    if (ref) return ref;
    throw new Error("Base branch not found: " + requested);
  }
  if (isInvalidBaseInput(requested)) throw new Error(`Base branch not found: ${requested}`);
  if (requested.startsWith("refs/heads/") || requested.startsWith("refs/remotes/")) {
    if (s.refs.has(requested)) return requested;
    throw new Error(`Base branch not found: ${requested}`);
  }
  if (requested.startsWith("refs/") && !requested.startsWith("refs/tags/")) {
    throw new Error(`Base branch not found: ${requested}`);
  }
  if (requested.startsWith("refs/tags/")) return resolveTagOrCommit(cwd, requested, requested);

  for (const remote of s.remotes) {
    const ref = `refs/remotes/${requested}`;
    if (requested.startsWith(`${remote}/`) && s.refs.has(ref)) return ref;
  }
  const ref =
    tracked(s, requested) ??
    remoteForBranch(s, requested) ??
    (s.refs.has(`refs/heads/${requested}`) ? `refs/heads/${requested}` : undefined);
  if (ref) return ref;
  const tag = `refs/tags/${requested}`;
  if (s.refs.has(tag)) return resolveTagOrCommit(cwd, tag, requested);
  return resolveTagOrCommit(cwd, requested, requested);
}

async function resolveTagOrCommit(cwd: string, ref: string, requested: string): Promise<string> {
  const result = await runGitCommand(
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
    { cwd, acceptExitCodes: [0, 1, 128] },
  );
  if (result.exitCode !== 0) throw new Error(`Base branch not found: ${requested}`);
  return ref.startsWith("refs/tags/") ? ref : result.stdout.trim();
}

function mapRef(pattern: string, replacement: string, ref: string): string | undefined {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === ref ? replacement : undefined;
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (!ref.startsWith(prefix) || !ref.endsWith(suffix)) return undefined;
  return replacement.replace("*", ref.slice(prefix.length, ref.length - suffix.length));
}

function parseRefspec(refspec: string): [string, string] | undefined {
  const [source, target] = refspec.replace(/^\+/, "").split(":");
  return source?.startsWith("refs/heads/") && target ? [source, target] : undefined;
}

function sourceForRefspec(refspec: string, destination: string): string | undefined {
  const mapping = parseRefspec(refspec);
  return mapping ? mapRef(mapping[1], mapping[0], destination) : undefined;
}

async function remoteFetchSpecs(cwd: string, remote: string): Promise<string[]> {
  const result = await runGitCommand(["config", "--get-all", `remote.${remote}.fetch`], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  return result.stdout.split("\n").filter(Boolean);
}

export interface RemoteBranch {
  remote: string;
  branch: string;
}

/**
 * Fetches a branch the remote serves into its configured tracking ref and returns that ref.
 * Returns null when the branch has no tracking ref of its own (the candidate tracks a different
 * remote branch, or several refs track it) or when neither the fetch nor the cache provides it.
 */
export async function resolveRemoteBranchBaseRef(
  cwd: string,
  { remote, branch }: RemoteBranch,
): Promise<string | null> {
  if (isInvalidBaseInput(branch)) return null;
  const destination = trackingRefFor(await remoteFetchSpecs(cwd, remote), { remote, branch });
  if (!destination) return null;
  await fetchRemoteRef(cwd, remote, `refs/heads/${branch}`, destination);
  const result = await runGitCommand(["show-ref", "--verify", "--quiet", destination], {
    cwd,
    acceptExitCodes: [0, 1, 128],
  });
  return result.exitCode === 0 ? destination : null;
}

/**
 * The tracking ref a remote's fetch mapping keeps for one of its branches. Without a mapping for
 * the branch it is the conventional `refs/remotes/<remote>/<branch>`. Returns null when several
 * refs track the branch, or when the candidate ref tracks a different remote branch.
 */
function trackingRefFor(specs: string[], { remote, branch }: RemoteBranch): string | null {
  const source = `refs/heads/${branch}`;
  const destinations = new Set(
    specs
      .map(parseRefspec)
      .filter((entry): entry is [string, string] => !!entry)
      .map(([from, to]) => mapRef(from, to, source))
      .filter((ref): ref is string => !!ref && ref.startsWith(`refs/remotes/${remote}/`)),
  );
  if (destinations.size > 1) return null;
  const destination = [...destinations][0] ?? `refs/remotes/${remote}/${branch}`;
  const trackedSources = specs.map((spec) => sourceForRefspec(spec, destination)).filter(Boolean);
  return trackedSources.every((candidate) => candidate === source) ? destination : null;
}

async function fetchRemoteRef(
  cwd: string,
  remote: string,
  source: string,
  destination: string,
): Promise<void> {
  try {
    await runGitCommand(["fetch", remote, `+${source}:${destination}`], {
      cwd,
      envOverlay: await buildBackgroundFetchEnvOverlay(),
      timeout: 15_000,
    });
  } catch {
    // Offline and authentication failures leave the cached ref usable.
  }
}

/**
 * The remote branch a tracking ref holds, from the remote's fetch mapping. Returns null for refs
 * outside a configured remote and for refs that several remote branches map to.
 */
export async function resolveTrackedRemoteBranch(
  cwd: string,
  trackingRef: string,
): Promise<RemoteBranch | null> {
  if (!trackingRef.startsWith("refs/remotes/")) return null;
  const { stdout } = await runGitCommand(["remote"], { cwd });
  const remote = stdout
    .split("\n")
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .find((name) => trackingRef.startsWith(`refs/remotes/${name}/`));
  if (!remote) return null;
  const sources = new Set(
    (await remoteFetchSpecs(cwd, remote))
      .map((spec) => sourceForRefspec(spec, trackingRef))
      .filter((source): source is string => !!source),
  );
  if (sources.size > 1) return null;
  const source = [...sources][0];
  const branch = source
    ? source.slice("refs/heads/".length)
    : trackingRef.slice(`refs/remotes/${remote}/`.length);
  return { remote, branch };
}

export async function refreshRemoteBaseRef(cwd: string, qualifiedRef: string): Promise<void> {
  try {
    const remoteBranch = await resolveTrackedRemoteBranch(cwd, qualifiedRef);
    if (!remoteBranch) return;
    await fetchRemoteRef(
      cwd,
      remoteBranch.remote,
      `refs/heads/${remoteBranch.branch}`,
      qualifiedRef,
    );
  } catch {
    // Offline and authentication failures leave the cached ref usable.
  }
}
