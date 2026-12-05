import { runGitCommand } from "./run-git-command.js";
import { buildBackgroundFetchEnvOverlay } from "../server/workspace-git-fetch.js";

const conventional = ["main", "master", "trunk", "develop"];
interface Snapshot {
  refs: Set<string>;
  upstreams: Map<string, string>;
  heads: Map<string, string>;
  remotes: string[];
}

async function readRefs(cwd: string): Promise<Snapshot> {
  const [refsResult, remotesResult] = await Promise.all([
    runGitCommand(
      [
        "for-each-ref",
        "--format=%(refname)%00%(symref)%00%(upstream)",
        "refs/heads/",
        "refs/remotes/",
      ],
      { cwd },
    ),
    runGitCommand(["remote"], { cwd }),
  ]);
  const refs = new Set<string>();
  const upstreams = new Map<string, string>();
  const symrefs = new Map<string, string>();
  for (const line of refsResult.stdout.split("\n")) {
    if (!line) continue;
    const [ref, symref, upstream] = line.split("\0");
    refs.add(ref);
    if (symref) symrefs.set(ref, symref);
    if (upstream) upstreams.set(ref, upstream);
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
  return { refs, upstreams, heads, remotes };
}
function tracked(s: Snapshot, branch: string): string | undefined {
  const upstream = s.upstreams.get(`refs/heads/${branch}`);
  return upstream?.startsWith("refs/remotes/") && s.refs.has(upstream) ? upstream : undefined;
}
function remoteForBranch(s: Snapshot, branch: string): string | undefined {
  const origin = `refs/remotes/origin/${branch}`;
  if (s.refs.has(origin)) return origin;
  const matches = s.remotes
    .map((remote) => `refs/remotes/${remote}/${branch}`)
    .filter((ref) => s.refs.has(ref));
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
export async function resolveBaseRefInput(cwd: string, input?: string): Promise<string> {
  const requested = input?.trim() ?? "";
  const s = await readRefs(cwd);
  if (!requested) {
    const ref = await defaultRef(cwd, s);
    if (ref) return ref;
    throw new Error("Base branch not found: " + requested);
  }
  if (
    requested === "HEAD" ||
    requested.endsWith("/HEAD") ||
    requested.includes("..") ||
    requested.includes("@{")
  )
    throw new Error(`Base branch not found: ${requested}`);
  if (requested.startsWith("refs/")) {
    if (
      (requested.startsWith("refs/heads/") || requested.startsWith("refs/remotes/")) &&
      s.refs.has(requested)
    )
      return requested;
    throw new Error(`Base branch not found: ${requested}`);
  }
  for (const remote of s.remotes) {
    const ref = `refs/remotes/${requested}`;
    if (requested.startsWith(`${remote}/`) && s.refs.has(ref)) return ref;
  }
  const ref =
    tracked(s, requested) ??
    remoteForBranch(s, requested) ??
    (s.refs.has(`refs/heads/${requested}`) ? `refs/heads/${requested}` : undefined);
  if (ref) return ref;
  throw new Error(`Base branch not found: ${requested}`);
}
function sourceForRefspec(refspec: string, destination: string): string | undefined {
  const [source, target] = refspec.replace(/^\+/, "").split(":");
  if (!source?.startsWith("refs/heads/") || !target) return undefined;
  const star = target.indexOf("*");
  if (star === -1) return target === destination ? source : undefined;
  const prefix = target.slice(0, star);
  const suffix = target.slice(star + 1);
  if (!destination.startsWith(prefix) || !destination.endsWith(suffix)) return undefined;
  const value = destination.slice(prefix.length, destination.length - suffix.length);
  return source.replace("*", value);
}

async function remoteSourceRef(
  cwd: string,
  remote: string,
  destination: string,
): Promise<string | null> {
  const result = await runGitCommand(["config", "--get-all", `remote.${remote}.fetch`], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  const sources = new Set(
    result.stdout
      .split("\n")
      .map((spec) => sourceForRefspec(spec, destination))
      .filter((source): source is string => !!source),
  );
  if (sources.size > 1) return null;
  return [...sources][0] ?? `refs/heads/${destination.slice(`refs/remotes/${remote}/`.length)}`;
}

export async function refreshRemoteBaseRef(cwd: string, qualifiedRef: string): Promise<void> {
  if (!qualifiedRef.startsWith("refs/remotes/")) return;
  try {
    const { stdout } = await runGitCommand(["remote"], { cwd });
    const remote = stdout
      .split("\n")
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)
      .find((name) => qualifiedRef.startsWith(`refs/remotes/${name}/`));
    if (!remote) return;
    const source = await remoteSourceRef(cwd, remote, qualifiedRef);
    if (!source) return;
    await runGitCommand(["fetch", remote, `+${source}:${qualifiedRef}`], {
      cwd,
      envOverlay: await buildBackgroundFetchEnvOverlay(),
      timeout: 15_000,
    });
  } catch {
    // Offline and authentication failures leave the cached ref usable.
  }
}
