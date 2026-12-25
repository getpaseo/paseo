/**
 * Put a test repository into a starting state while launching as few git processes as possible.
 * A process launch is expensive on Windows; a file write is not.
 *
 * The file writes take a repository with a `.git` directory, not a linked worktree, and assume
 * the files ref backend with loose refs, which is what a freshly initialized repository has.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatGitConfigString } from "./git-fixture.js";

/** Add keys such as `branch.main.pushRemote` that the repository does not set yet. */
export function addGitConfig(repoDir: string, entries: Record<string, string>): void {
  const configPath = join(repoDir, ".git", "config");
  for (const [key, value] of Object.entries(entries)) {
    appendConfig(configPath, key, value);
  }
}

/** The state `git remote add` leaves behind. */
export function addGitRemote(repoDir: string, name: string, url: string): void {
  addGitConfig(repoDir, {
    [`remote.${name}.url`]: url,
    [`remote.${name}.fetch`]: `+refs/heads/*:refs/remotes/${name}/*`,
  });
}

/** The state `git branch <name>` leaves behind. */
export function createBranch(repoDir: string, name: string): void {
  writeHeadTo(repoDir, `refs/heads/${name}`, "wx");
}

/** Point a ref such as `refs/remotes/origin/main` at a commit, as a fetch, push or tag would. */
export function setRef(repoDir: string, ref: string, sha?: string): void {
  if (sha === undefined) {
    writeHeadTo(repoDir, ref, "w");
  } else {
    writeRef(repoDir, ref, `${sha}\n`, "w");
  }
}

/**
 * The config `git push -u` leaves behind. Without a matching remote-tracking ref this is also what
 * remains after the remote branch is deleted and pruned.
 */
export function setUpstream(
  repoDir: string,
  localBranch: string,
  { remote = "origin", branch = localBranch }: { remote?: string; branch?: string } = {},
): void {
  addGitConfig(repoDir, {
    [`branch.${localBranch}.remote`]: remote,
    [`branch.${localBranch}.merge`]: `refs/heads/${branch}`,
  });
}

/** Add a key to a bare repository that does not set it yet. */
export function addBareGitConfig(gitDir: string, key: string, value: string): void {
  appendConfig(join(gitDir, "config"), key, value);
}

/** The state `git checkout -b <name>` leaves behind, apart from the reflog. */
export function checkoutNewBranch(repoDir: string, name: string): void {
  createBranch(repoDir, name);
  writeFileSync(join(repoDir, ".git", "HEAD"), `ref: refs/heads/${name}\n`);
}

export interface UpstreamCommit {
  remoteDir: string;
  /** A clone that has already fetched the commit: its remote-tracking ref moves too. */
  fetchedInto?: string;
  remote?: string;
  branch?: string;
  /** Branch to start from when `branch` does not exist on the remote yet. */
  startPoint?: string;
  files: Record<string, string>;
  message: string;
}

/**
 * Commit to a bare remote, as another contributor would. This takes one git process, or two with
 * `fetchedInto`, where a clone, commit, push and fetch take more than a dozen.
 */
export function commitUpstream(commit: UpstreamCommit): string {
  const { remoteDir, fetchedInto, remote = "origin", branch = "main" } = commit;
  const parent = commit.startPoint ?? branch;
  const timestamp = Math.floor(Date.now() / 1000);
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const stream = (refPrefix: string) =>
    [
      `commit ${refPrefix}${branch}\n`,
      "mark :1\n",
      `committer Test <test@test.com> ${timestamp} +0000\n`,
      data(commit.message),
      `from ${refPrefix}${parent}^0\n`,
      ...Object.entries(commit.files).map(
        ([path, content]) => `M 100644 inline ${path}\n${data(content)}`,
      ),
      "\nget-mark :1\n",
    ].join("");
  const importInto = (gitDir: string, refPrefix: string) =>
    execFileSync(
      "git",
      // Without the limit, fast-import launches `git unpack-objects` for a small commit.
      ["--git-dir", gitDir, "-c", "fastimport.unpackLimit=0", "fast-import", "--quiet"].concat(
        "--date-format=raw",
      ),
      { input: stream(refPrefix), encoding: "utf8" },
    ).trim();

  const sha = importInto(remoteDir, "refs/heads/");
  if (fetchedInto) {
    // A stale remote-tracking ref gives the second import another parent, so another commit.
    const fetched = importInto(join(fetchedInto, ".git"), `refs/remotes/${remote}/`);
    if (fetched !== sha) {
      throw new Error(`${remote}/${branch} is at ${fetched}, but the remote has ${sha}`);
    }
  }
  return sha;
}

function appendConfig(configPath: string, key: string, value: string): void {
  const parts = key.split(".");
  const name = parts.pop()!;
  const [section, ...rest] = parts;
  const header =
    rest.length === 0 ? `[${section}]` : `[${section} ${formatGitConfigString(rest.join("."))}]`;
  const sections = readFileSync(configPath, "utf8").split(/^(?=\[)/m);
  const isSet = sections.some(
    (block) => block.startsWith(header) && new RegExp(`^\\s*${name}\\s*=`, "im").test(block),
  );
  if (isSet) {
    throw new Error(`${key} is already set in ${configPath}; change it with git config`);
  }
  appendFileSync(configPath, `\n${header}\n\t${name} = ${formatGitConfigString(value)}\n`);
}

function writeHeadTo(repoDir: string, ref: string, flag: "w" | "wx"): void {
  const gitDir = join(repoDir, ".git");
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  const sha = head.startsWith("ref: ")
    ? readFileSync(join(gitDir, head.slice("ref: ".length)), "utf8")
    : `${head}\n`;
  writeRef(repoDir, ref, sha, flag);
}

function writeRef(repoDir: string, ref: string, content: string, flag: "w" | "wx"): void {
  const refPath = join(repoDir, ".git", ref);
  mkdirSync(dirname(refPath), { recursive: true });
  writeFileSync(refPath, content, { flag });
}
