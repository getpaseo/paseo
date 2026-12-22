import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

const SRC = path.resolve(import.meta.dirname, "..");

function resolveAppImport(from: string, specifier: string): string {
  const base = specifier.startsWith("@/")
    ? path.join(SRC, specifier.slice(2))
    : path.resolve(path.dirname(from), specifier);
  const file = [".ts", ".tsx", "/index.ts", "/index.tsx"]
    .map((suffix) => `${base}${suffix}`)
    .find((candidate) => existsSync(candidate));
  if (!file) throw new Error(`Cannot resolve "${specifier}" from ${from}`);
  return file;
}

// Follows type imports too: a type borrowed from an emulator library couples every target to it.
function walkImports(entry: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8")).importedFiles) {
      if (fileName.startsWith(".") || fileName.startsWith("@/")) {
        if (!fileName.endsWith(".json")) pending.push(resolveAppImport(file, fileName));
      } else {
        packages.add(fileName);
      }
    }
  }
  return { files: [...files], packages: [...packages] };
}

test("the terminal emulator contract never reaches xterm or the xterm runtime", () => {
  const graph = walkImports(path.join(SRC, "components/terminal-emulator-contract.ts"));

  expect(graph.packages.filter((name) => name.startsWith("@xterm/"))).toEqual([]);
  expect(graph.files.filter((file) => file.includes("terminal-emulator-runtime"))).toEqual([]);
});
