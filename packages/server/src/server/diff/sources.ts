import { HIGHLIGHT_MAX_SOURCE_BYTES } from "@getpaseo/highlight";
import { lstat, readlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
  readGitFileContents,
  readGitFileContentsWithinBudget,
  readGitFileContentAtRef,
} from "../../utils/git-file-contents.js";
import type { ListedFile } from "./git.js";

interface SourceOptions {
  cwd: string;
  baseSha: string;
  headSha: string | null;
  files: ListedFile[];
}
interface HighlightContext {
  oldFileContent: string | null;
  newFileContent: string | null | undefined;
}

const comparisonPathCollator = new Intl.Collator();
const resolvedComparisonCollation = comparisonPathCollator.resolvedOptions();
const canUseSimpleAsciiPathCompare =
  (resolvedComparisonCollation.locale === "en" ||
    resolvedComparisonCollation.locale.startsWith("en-") ||
    resolvedComparisonCollation.locale === "und") &&
  resolvedComparisonCollation.usage === "sort" &&
  resolvedComparisonCollation.sensitivity === "variant" &&
  !resolvedComparisonCollation.ignorePunctuation &&
  !resolvedComparisonCollation.numeric &&
  resolvedComparisonCollation.collation === "default";
// After this many non-sequential lookups, materialize a path->index map for O(1) lookups
// so one-off reads on large diffs stay O(log N) with zero allocation while multi-file reads stay O(1).
const BUILD_INDEX_MAP_THRESHOLD = 16;

function isSimpleAsciiPath(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if ((code < 45 || code > 57) && (code < 97 || code > 122)) return false;
  }
  return true;
}

function compareComparisonPaths(a: string, b: string): number {
  if (a === b) return 0;
  if (canUseSimpleAsciiPathCompare && isSimpleAsciiPath(a) && isSimpleAsciiPath(b)) {
    return a < b ? -1 : 1;
  }
  return comparisonPathCollator.compare(a, b);
}

// Keep one bounded page of source text; bodies are still highlighted only when requested.
export class HighlightSources {
  private page = -1;
  private pending: Promise<Map<string, string | null> | null> | null = null;
  private lastIndex = -1;
  private lastPathSimpleAscii = false;
  private indexByPath: Map<string, number> | null = null;
  private fallbackLookups = 0;
  constructor(private options: SourceOptions) {}

  async read(file: ListedFile, checkSizes = false): Promise<HighlightContext> {
    const index = this.findIndex(file);
    if (index < 0) throw new Error("Unknown comparison file");
    const page = Math.floor(index / 64) * 64;
    if (this.pending === null || this.page !== page) {
      this.page = page;
      this.pending = this.load(page, checkSizes);
    }
    const contents = await this.pending;
    const oldFileContent =
      file.entry.change === "added"
        ? null
        : await this.content(contents, this.options.baseSha, file.entry.oldPath ?? file.entry.path);
    let newFileContent: string | null | undefined;
    if (this.options.headSha !== null) {
      newFileContent = await this.content(contents, this.options.headSha, file.entry.path);
    } else if (file.entry.change !== "deleted") {
      const path = resolve(this.options.cwd, file.entry.path);
      newFileContent = await readWorktreeLink(path);
    }
    return { oldFileContent, newFileContent };
  }

  findIndex(file: ListedFile): number {
    const { files } = this.options;
    const len = files.length;
    if (len === 0) return -1;
    const targetPath = file.entry.path;

    if (this.indexByPath !== null) {
      return this.indexByPath.get(targetPath) ?? -1;
    }

    if (this.lastIndex >= 0 && files[this.lastIndex]!.entry.path === targetPath) {
      return this.lastIndex;
    }
    const next = this.lastIndex + 1;
    if (next < len && files[next]!.entry.path === targetPath) {
      const targetSimpleAscii = canUseSimpleAsciiPathCompare && isSimpleAsciiPath(targetPath);
      if (
        next === 0 ||
        this.isStrictlyAfterLast(files[next - 1]!.entry.path, targetPath, targetSimpleAscii)
      ) {
        this.lastIndex = next;
        this.lastPathSimpleAscii = targetSimpleAscii;
        return next;
      }
    }

    if (++this.fallbackLookups >= BUILD_INDEX_MAP_THRESHOLD) {
      return this.buildIndexByPath().get(targetPath) ?? -1;
    }

    return this.binarySearchIndex(targetPath);
  }

  private isStrictlyAfterLast(
    prevPath: string,
    targetPath: string,
    targetSimpleAscii: boolean,
  ): boolean {
    if (this.lastPathSimpleAscii && targetSimpleAscii) return prevPath < targetPath;
    return prevPath !== targetPath && comparisonPathCollator.compare(prevPath, targetPath) < 0;
  }

  private buildIndexByPath(): Map<string, number> {
    const { files } = this.options;
    const indexByPath = new Map<string, number>();
    // Iterate backwards so duplicate exact paths map to their first index, matching binary search.
    for (let i = files.length - 1; i >= 0; i--) {
      indexByPath.set(files[i]!.entry.path, i);
    }
    this.indexByPath = indexByPath;
    return indexByPath;
  }

  private binarySearchIndex(targetPath: string): number {
    const { files } = this.options;
    const len = files.length;
    let low = 0;
    let high = len;
    while (low < high) {
      const middle = low + ((high - low) >>> 1);
      if (compareComparisonPaths(files[middle]!.entry.path, targetPath) < 0) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < len; index++) {
      const path = files[index]!.entry.path;
      if (path === targetPath) {
        this.lastIndex = index;
        this.lastPathSimpleAscii = canUseSimpleAsciiPathCompare && isSimpleAsciiPath(targetPath);
        return index;
      }
      if (compareComparisonPaths(path, targetPath) !== 0) break;
    }
    return -1;
  }

  private async load(
    start: number,
    checkSizes: boolean,
  ): Promise<Map<string, string | null> | null> {
    const { files, baseSha, headSha } = this.options;
    const end = Math.min(start + 64, files.length);
    const specs: string[] = [];
    for (let i = start; i < end; i++) {
      const file = files[i]!;
      if (file.entry.content === "binary") continue;
      if (file.entry.change !== "added")
        specs.push(`${baseSha}:${file.entry.oldPath ?? file.entry.path}`);
      if (headSha !== null) specs.push(`${headSha}:${file.entry.path}`);
    }
    return checkSizes
      ? readGitFileContentsWithinBudget(this.options.cwd, specs, HIGHLIGHT_MAX_SOURCE_BYTES)
      : readGitFileContents(this.options.cwd, specs);
  }
  private async content(
    contents: Map<string, string | null> | null,
    ref: string,
    path: string,
  ): Promise<string | null> {
    if (contents === null) return readGitFileContentAtRef(this.options.cwd, ref, path);
    const content = contents.get(`${ref}:${path}`);
    if (content === undefined) throw new Error("Missing comparison source");
    return content;
  }
}

async function readWorktreeLink(path: string): Promise<string | undefined> {
  try {
    if ((await lstat(path)).isSymbolicLink()) return await readlink(path);
  } catch {
    // Source context is optional; files can disappear after Git reads the patch.
  }
  return undefined;
}
