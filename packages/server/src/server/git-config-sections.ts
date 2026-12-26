import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

// `git push -u`, `git branch -d` and `git worktree add` rewrite a repository's shared
// `.git/config` only to add or remove `[branch "<name>"]` sections. Paseo reads those
// keys solely for checkouts referencing that branch, so a change limited to them must
// not re-scan every worktree of the repository.

const MAX_SHARED_GIT_CONFIG_BYTES = 1024 * 1024;
const SECTION_HEADER = /^\[([A-Za-z0-9.-]+)(?:[ \t]+"((?:[^"\\]|\\.)*)")?\](.*)$/;

interface NonBranchSectionBlock {
  section: string;
  subsection: string | null;
  entries: readonly string[];
}

interface BranchSectionBlock {
  includeEpoch: number;
  entries: readonly string[];
}

export interface GitConfigSections {
  nonBranchBlocks: readonly NonBranchSectionBlock[];
  branchBlocks: ReadonlyMap<string, readonly BranchSectionBlock[]>;
}

interface LineScanResult {
  inQuote: boolean;
  continues: boolean;
}

function scanPhysicalLine(line: string, initialInQuote: boolean): LineScanResult {
  let inQuote = initialInQuote;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (!inQuote && (ch === "#" || ch === ";")) {
      return { inQuote: false, continues: false };
    }
    if (ch === "\\") {
      if (i === line.length - 1) {
        return { inQuote, continues: true };
      }
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
    }
  }
  return { inQuote, continues: false };
}

function readLogicalLines(text: string): string[] | null {
  const normalized = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rawLines = normalized.split("\n");
  const logicalLines: string[] = [];
  let accumulator = "";
  let continuing = false;
  let inQuote = false;

  for (const rawLine of rawLines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!continuing) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
        continue;
      }
    }
    const scan = scanPhysicalLine(line, inQuote);
    if (scan.continues) {
      accumulator += line.slice(0, -1);
      continuing = true;
      inQuote = scan.inQuote;
      continue;
    }
    if (scan.inQuote) {
      return null;
    }
    const completed = continuing ? `${accumulator}${line}` : line;
    accumulator = "";
    continuing = false;
    inQuote = false;
    const trimmed = completed.trim();
    if (trimmed && !trimmed.startsWith("#") && !trimmed.startsWith(";")) {
      logicalLines.push(trimmed);
    }
  }

  if (continuing || inQuote) {
    return null;
  }
  return logicalLines;
}

/**
 * Parses a Git config file into an ordered, precedence-preserving structure, or returns
 * null when syntax uncertainty (malformed headers, unclosed quotes, content before any
 * section header) prevents safe narrow classification.
 */
export function parseGitConfigSections(text: string): GitConfigSections | null {
  const logicalLines = readLogicalLines(text);
  if (logicalLines === null) {
    return null;
  }

  const nonBranchBlocks: NonBranchSectionBlock[] = [];
  const branchBlocks = new Map<string, BranchSectionBlock[]>();
  let currentEntries: string[] | null = null;
  let includeEpoch = 0;

  for (const line of logicalLines) {
    if (line.startsWith("[")) {
      const header = SECTION_HEADER.exec(line);
      const rawSection = header?.[1];
      if (!header || !rawSection) {
        return null;
      }
      const section = rawSection.toLowerCase();
      const rawSubsection = header[2] ?? null;
      const subsection = rawSubsection === null ? null : rawSubsection.replace(/\\(.)/g, "$1");
      const entries: string[] = [];
      const trailing = (header[3] ?? "").trim();
      if (trailing && !trailing.startsWith("#") && !trailing.startsWith(";")) {
        entries.push(trailing);
      }

      if (section === "branch" && subsection !== null && subsection.length > 0) {
        let blocks = branchBlocks.get(subsection);
        if (!blocks) {
          blocks = [];
          branchBlocks.set(subsection, blocks);
        }
        blocks.push({ includeEpoch, entries });
      } else {
        if (section === "include" || section === "includeif") {
          includeEpoch += 1;
        }
        nonBranchBlocks.push({ section, subsection, entries });
      }
      currentEntries = entries;
      continue;
    }

    if (currentEntries === null) {
      return null;
    }
    currentEntries.push(line);
  }

  return { nonBranchBlocks, branchBlocks };
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

function nonBranchBlocksEqual(
  previous: readonly NonBranchSectionBlock[],
  next: readonly NonBranchSectionBlock[],
): boolean {
  if (previous.length !== next.length) {
    return false;
  }
  for (let i = 0; i < previous.length; i += 1) {
    const left = previous[i];
    const right = next[i];
    if (
      !left ||
      !right ||
      left.section !== right.section ||
      left.subsection !== right.subsection ||
      !stringArraysEqual(left.entries, right.entries)
    ) {
      return false;
    }
  }
  return true;
}

function branchBlocksEqual(
  previous: readonly BranchSectionBlock[] | undefined,
  next: readonly BranchSectionBlock[] | undefined,
): boolean {
  if (previous === undefined || next === undefined) {
    return previous === next;
  }
  if (previous.length !== next.length) {
    return false;
  }
  for (let i = 0; i < previous.length; i += 1) {
    const left = previous[i];
    const right = next[i];
    if (
      !left ||
      !right ||
      left.includeEpoch !== right.includeEpoch ||
      !stringArraysEqual(left.entries, right.entries)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The branch names whose `[branch "<name>"]` sections differ between two parses while
 * preserving Git config section order and `[include]` / `[includeIf]` precedence, or null
 * when anything else changed (or was reordered relative to an include), which callers must
 * treat as a repository-wide change.
 */
export function changedBranchSections(
  previous: GitConfigSections,
  next: GitConfigSections,
): Set<string> | null {
  if (!nonBranchBlocksEqual(previous.nonBranchBlocks, next.nonBranchBlocks)) {
    return null;
  }
  const branches = new Set<string>();
  const allBranchNames = new Set([...previous.branchBlocks.keys(), ...next.branchBlocks.keys()]);
  for (const branch of allBranchNames) {
    if (!branchBlocksEqual(previous.branchBlocks.get(branch), next.branchBlocks.get(branch))) {
      branches.add(branch);
    }
  }
  return branches;
}

/**
 * Reads and parses `<repoGitRoot>/config` asynchronously with a size cap. Returns null on
 * I/O errors, oversized files, or uncertain syntax so callers fall back conservatively.
 */
export async function readSharedGitConfig(
  repoGitRoot: string,
  options?: { maxBytes?: number },
): Promise<GitConfigSections | null> {
  const configPath = join(repoGitRoot, "config");
  const maxBytes = options?.maxBytes ?? MAX_SHARED_GIT_CONFIG_BYTES;
  try {
    const fileStat = await stat(configPath);
    if (!fileStat.isFile() || fileStat.size > maxBytes) {
      return null;
    }
    const text = await readFile(configPath, "utf8");
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return null;
    }
    return parseGitConfigSections(text);
  } catch {
    return null;
  }
}
