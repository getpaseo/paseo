import { access, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

import { runGitCommand } from "../../../utils/run-git-command.js";
import { countUnpushedSubmoduleCommits, readWorktreeStatuses } from "../../../utils/worktree.js";

const READ_ONLY_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
};

const MAX_UNTRACKED_FILES_TO_COUNT = 500;
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

interface ParsedPorcelainStatus {
  files: number;
  untrackedFiles: string[];
}

function parsePorcelainZStatus(stdout: string): ParsedPorcelainStatus {
  if (!stdout) {
    return { files: 0, untrackedFiles: [] };
  }
  const tokens = stdout.split("\0");
  let files = 0;
  const untrackedFiles: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 3) {
      continue;
    }
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    files += 1;
    if (xy === "??" && filePath) {
      untrackedFiles.push(filePath);
    }
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      // Porcelain -z appends the original path as the next NUL-delimited token for renames/copies.
      i += 1;
    }
  }

  return { files, untrackedFiles };
}

function parseShortstat(text: string): { additions: number; deletions: number } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { additions: 0, deletions: 0 };
  }
  const addMatch = trimmed.match(/(\d+)\s+insertion/);
  const delMatch = trimmed.match(/(\d+)\s+deletion/);
  return {
    additions: addMatch ? Number.parseInt(addMatch[1]!, 10) : 0,
    deletions: delMatch ? Number.parseInt(delMatch[1]!, 10) : 0,
  };
}

async function countUntrackedLines(
  worktreePath: string,
  untrackedFiles: readonly string[],
): Promise<number> {
  let additions = 0;
  for (const relativePath of untrackedFiles.slice(0, MAX_UNTRACKED_FILES_TO_COUNT)) {
    const absolutePath = resolve(worktreePath, relativePath);
    try {
      const metadata = await stat(absolutePath);
      if (!metadata.isFile() || metadata.size === 0 || metadata.size > MAX_UNTRACKED_FILE_BYTES) {
        continue;
      }
      const buffer = await readFile(absolutePath);
      if (buffer.includes(0)) {
        continue;
      }
      const normalized = buffer.toString("utf-8").replace(/\r\n/g, "\n");
      if (normalized.length === 0) {
        continue;
      }
      const lineCount = normalized.split("\n").length;
      additions += normalized.endsWith("\n") ? lineCount - 1 : lineCount;
    } catch {
      // Skip unreadable or vanished files; the file is still counted in `files`.
    }
  }
  return additions;
}

async function computeTrackedShortstat(
  worktreePath: string,
): Promise<{ additions: number; deletions: number }> {
  try {
    const { stdout } = await runGitCommand(["diff", "--shortstat", "HEAD"], {
      cwd: worktreePath,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    return parseShortstat(stdout);
  } catch {
    // Unborn HEAD or missing revision: sum staged and unstaged diffs best-effort.
    const [staged, unstaged] = await Promise.all([
      runGitCommand(["diff", "--cached", "--shortstat"], {
        cwd: worktreePath,
        envOverlay: READ_ONLY_GIT_ENV,
      }).catch(() => ({ stdout: "" })),
      runGitCommand(["diff", "--shortstat"], {
        cwd: worktreePath,
        envOverlay: READ_ONLY_GIT_ENV,
      }).catch(() => ({ stdout: "" })),
    ]);
    const a = parseShortstat(staged.stdout);
    const b = parseShortstat(unstaged.stdout);
    return {
      additions: a.additions + b.additions,
      deletions: a.deletions + b.deletions,
    };
  }
}

async function countUncommittedChanges({
  checkoutPath,
  status,
}: {
  checkoutPath: string;
  status: string;
}): Promise<{ files: number; additions: number; deletions: number }> {
  const { files, untrackedFiles } = parsePorcelainZStatus(status);
  if (files === 0) {
    return { files, additions: 0, deletions: 0 };
  }
  const [tracked, untrackedAdditions] = await Promise.all([
    computeTrackedShortstat(checkoutPath),
    countUntrackedLines(checkoutPath, untrackedFiles),
  ]);
  return {
    files,
    additions: tracked.additions + untrackedAdditions,
    deletions: tracked.deletions,
  };
}

export async function inspectWorktreeUncommittedChanges(
  worktreePath: string,
  options?: { signal?: AbortSignal },
): Promise<WorkspaceArchiveWarning[]> {
  if (options?.signal?.aborted) {
    return [];
  }
  if (!(await pathExists(worktreePath))) {
    return [];
  }
  if (!(await pathExists(join(worktreePath, ".git")))) {
    throw new Error("Git could not check the worktree for uncommitted changes.");
  }

  const changes = await readWorktreeStatuses(worktreePath)
    .then((checkouts) => Promise.all(checkouts.map(countUncommittedChanges)))
    .catch(() => {
      throw new Error("Git could not check the worktree for uncommitted changes.");
    });

  const submoduleCommits = await countUnpushedSubmoduleCommits(worktreePath).catch(() => {
    throw new Error("Git could not check the worktree's submodules for unpushed commits.");
  });

  if (options?.signal?.aborted) {
    return [];
  }

  const warnings: WorkspaceArchiveWarning[] = [];
  if (submoduleCommits > 0) {
    warnings.push({
      code: "worktree.unpushed_submodule_commits",
      params: { count: submoduleCommits },
      message:
        submoduleCommits === 1
          ? "1 unpushed commit in a submodule will be deleted."
          : `${submoduleCommits} unpushed commits in submodules will be deleted.`,
    });
  }

  let files = 0;
  let additions = 0;
  let deletions = 0;
  for (const change of changes) {
    files += change.files;
    additions += change.additions;
    deletions += change.deletions;
  }
  if (files === 0) {
    return warnings;
  }

  const message =
    files === 1
      ? "1 file has uncommitted changes that will be deleted."
      : `${files} files have uncommitted changes that will be deleted.`;

  warnings.unshift({
    code: "worktree.uncommitted_changes",
    params: { files, additions, deletions },
    message,
  });
  return warnings;
}
