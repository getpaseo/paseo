import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const serverSrcRoot = fileURLToPath(new URL("../..", import.meta.url));
const allowedNodePtyPrefix = "terminal/pty/internal/node-pty/";
const ptyModulePrefix = "terminal/pty/";

function isProductionSourceFile(relativePath: string): boolean {
  if (!/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/.test(relativePath)) {
    return false;
  }
  if (/\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/.test(relativePath)) {
    return false;
  }
  if (
    relativePath.includes("/test-utils/") ||
    relativePath.startsWith("test-utils/") ||
    relativePath.includes("/testing/") ||
    relativePath.endsWith("/testing.ts") ||
    relativePath.includes("/test-fixtures/")
  ) {
    return false;
  }
  return true;
}

function listProductionSourceFiles(): string[] {
  const entries = readdirSync(serverSrcRoot, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(serverSrcRoot, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    )
    .filter(isProductionSourceFile)
    .sort();
}

function findProductionImportViolations(input: {
  allowedPrefix: string;
  pattern: RegExp;
}): string[] {
  return listProductionSourceFiles().filter((file) => {
    if (file.startsWith(input.allowedPrefix)) {
      return false;
    }
    const source = readFileSync(path.join(serverSrcRoot, file), "utf8");
    return input.pattern.test(source);
  });
}

const NODE_PTY_IMPORT_PATTERN =
  /(?:import\s+(?:type\s+)?[\s\S]*?\s+from\s+["']node-pty(?:\/[^"']*)?["']|export\s+(?:type\s+)?[\s\S]*?\s+from\s+["']node-pty(?:\/[^"']*)?["']|import\(\s*["']node-pty(?:\/[^"']*)?["']\s*\)|require\(\s*["']node-pty(?:\/[^"']*)?["']\s*\))/;

const NODE_PTY_SPECIFIER_PATTERN = /["']node-pty(?:\/[^"']*)?["']/;

const PTY_MODULE_REFERENCE_PATTERN =
  /(?:from\s+|import\(\s*|require(?:\.resolve)?\(\s*)["'][^"']*\/pty(?:\/[^"']*)?["']/;

const PTY_INTERNAL_IMPORT_PATTERN =
  /from\s+["'][^"']*\/pty\/internal\/|import\(\s*["'][^"']*\/pty\/internal\//;

describe("terminal/pty module boundary", () => {
  it("restricts production node-pty imports to terminal/pty/internal/node-pty/", () => {
    expect(
      findProductionImportViolations({
        allowedPrefix: allowedNodePtyPrefix,
        pattern: NODE_PTY_IMPORT_PATTERN,
      }),
    ).toEqual([]);
  });

  it("restricts production node-pty package references and resolution to terminal/pty/", () => {
    expect(
      findProductionImportViolations({
        allowedPrefix: ptyModulePrefix,
        pattern: NODE_PTY_SPECIFIER_PATTERN,
      }),
    ).toEqual([]);
  });

  it("forbids production imports into terminal/pty/internal/ from outside terminal/pty/", () => {
    expect(
      findProductionImportViolations({
        allowedPrefix: ptyModulePrefix,
        pattern: PTY_INTERNAL_IMPORT_PATTERN,
      }),
    ).toEqual([]);
  });

  it("keeps terminal-worker-runtime.ts free of node-pty and terminal/pty module references", () => {
    const source = readFileSync(
      path.join(serverSrcRoot, "terminal", "terminal-worker-runtime.ts"),
      "utf8",
    );
    expect(source).not.toMatch(NODE_PTY_SPECIFIER_PATTERN);
    expect(source).not.toMatch(PTY_MODULE_REFERENCE_PATTERN);
  });
});
