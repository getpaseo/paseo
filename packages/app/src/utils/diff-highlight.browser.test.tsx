import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_HIGHLIGHT_CHARS } from "@/utils/highlight-cache";
import { useHighlightedDiffLines } from "./diff-highlight";
import { buildLineDiff, parseUnifiedDiff, type DiffLine } from "./tool-call-parsers";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function joinTokens(line: DiffLine): string {
  return (line.tokens ?? []).map((token) => token.text).join("");
}

function findLine(lines: DiffLine[], type: DiffLine["type"]): DiffLine | undefined {
  return lines.find((line) => line.type === type);
}

function hasKeywordToken(line: DiffLine | undefined): boolean {
  return Boolean(line?.tokens?.some((token) => token.style === "keyword"));
}

function renderDiffHook(diff: DiffLine[], filePath: string | null | undefined): () => DiffLine[] {
  let latest: DiffLine[] = diff;
  function Probe() {
    latest = useHighlightedDiffLines(diff, filePath);
    return (
      <pre data-highlighted={latest.some((line) => line.tokens !== undefined) ? "true" : "false"} />
    );
  }
  act(() => root.render(<Probe />));
  return () => latest;
}

describe("useHighlightedDiffLines", () => {
  it("starts plain while the shared engine loads, transitions to highlighted, and handles subsequent warm cases", async () => {
    // 1. Cold first load renders plain diffs synchronously, then resolves highlighted tokens.
    const tsDiff = buildLineDiff("const a = 1;\nconst b = 2;", "const a = 1;\nconst b = 3;");
    const getTsResult = renderDiffHook(tsDiff, "/repo/src/index.ts");

    expect(host.querySelector("[data-highlighted]")?.getAttribute("data-highlighted")).toBe(
      "false",
    );

    await vi.waitFor(() => {
      expect(host.querySelector("[data-highlighted]")?.getAttribute("data-highlighted")).toBe(
        "true",
      );
    });

    const tsResult = getTsResult();
    expect(joinTokens(findLine(tsResult, "context") as DiffLine)).toBe("const a = 1;");
    expect(joinTokens(findLine(tsResult, "remove") as DiffLine)).toBe("const b = 2;");
    expect(joinTokens(findLine(tsResult, "add") as DiffLine)).toBe("const b = 3;");
    expect(hasKeywordToken(findLine(tsResult, "add"))).toBe(true);

    // 2. Warm Dockerfile diff resolves synchronously using basename grammar lookup.
    const dockerResult = renderDiffHook(
      buildLineDiff("FROM alpine:3.21", "FROM alpine:3.22"),
      "/repo/docker/Dockerfile",
    )();
    expect(findLine(dockerResult, "add")?.tokens).toContainEqual({
      text: "FROM",
      style: "keyword",
    });

    // 3. Codex-style unified diff with bare @@ headers highlights code and skips headers.
    const unified = ["@@", "-const x = 1;", "+const x = 2;", " const y = 3;"].join("\n");
    const codexResult = renderDiffHook(parseUnifiedDiff(unified), "/repo/a.ts")();
    expect(joinTokens(findLine(codexResult, "remove") as DiffLine)).toBe("const x = 1;");
    expect(joinTokens(findLine(codexResult, "add") as DiffLine)).toBe("const x = 2;");
    expect(joinTokens(findLine(codexResult, "context") as DiffLine)).toBe("const y = 3;");
    expect(findLine(codexResult, "header")?.tokens).toBeUndefined();

    // 4. Unsupported extensions, missing paths, and fully oversized diffs stay untouched (engine is warm).
    const unsupported = buildLineDiff("a", "b");
    expect(renderDiffHook(unsupported, "/repo/notes.unknownext")()).toBe(unsupported);

    const missingPath = buildLineDiff("a", "b");
    expect(renderDiffHook(missingPath, undefined)()).toBe(missingPath);

    const hugeLine = "x".repeat(MAX_HIGHLIGHT_CHARS + 1);
    const oversized = buildLineDiff(hugeLine, `${hugeLine}y`);
    expect(renderDiffHook(oversized, "/repo/huge.ts")()).toBe(oversized);

    // 5. One oversized old side must not prevent the smaller new side from highlighting.
    const partial = renderDiffHook(
      buildLineDiff(hugeLine, "const ok = true;"),
      "/repo/partial.ts",
    )();
    expect(findLine(partial, "remove")?.tokens).toBeUndefined();
    expect(hasKeywordToken(findLine(partial, "add"))).toBe(true);
  });
});
