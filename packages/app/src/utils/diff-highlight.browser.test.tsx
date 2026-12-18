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
  it("renders plain diffs before the real engine resolves, then highlights add/remove/context lines", async () => {
    const diff = buildLineDiff("const a = 1;\nconst b = 2;", "const a = 1;\nconst b = 3;");
    const getResult = renderDiffHook(diff, "/repo/src/index.ts");

    expect(host.querySelector("[data-highlighted]")?.getAttribute("data-highlighted")).toBe(
      "false",
    );

    await vi.waitFor(() => {
      expect(host.querySelector("[data-highlighted]")?.getAttribute("data-highlighted")).toBe(
        "true",
      );
    });

    const result = getResult();
    const context = result.find((line) => line.type === "context");
    const remove = result.find((line) => line.type === "remove");
    const add = result.find((line) => line.type === "add");

    expect(context?.tokens).toBeDefined();
    expect(remove?.tokens).toBeDefined();
    expect(add?.tokens).toBeDefined();
    expect(joinTokens(context as DiffLine)).toBe("const a = 1;");
    expect(joinTokens(remove as DiffLine)).toBe("const b = 2;");
    expect(joinTokens(add as DiffLine)).toBe("const b = 3;");
    expect(add?.tokens?.some((token) => token.style === "keyword")).toBe(true);
  });

  it("highlights a Dockerfile diff using the filename", async () => {
    const diff = buildLineDiff("FROM alpine:3.21", "FROM alpine:3.22");
    const getResult = renderDiffHook(diff, "/repo/docker/Dockerfile");

    await vi.waitFor(() => {
      expect(findLine(getResult(), "add")?.tokens).toBeDefined();
    });

    expect(findLine(getResult(), "add")?.tokens).toContainEqual({
      text: "FROM",
      style: "keyword",
    });
  });

  it("highlights a Codex-style unified diff with bare @@ headers", async () => {
    const unified = ["@@", "-const x = 1;", "+const x = 2;", " const y = 3;"].join("\n");
    const getResult = renderDiffHook(parseUnifiedDiff(unified), "/repo/a.ts");

    await vi.waitFor(() => {
      expect(findLine(getResult(), "add")?.tokens).toBeDefined();
    });

    const result = getResult();
    expect(joinTokens(findLine(result, "remove") as DiffLine)).toBe("const x = 1;");
    expect(joinTokens(findLine(result, "add") as DiffLine)).toBe("const x = 2;");
    expect(joinTokens(findLine(result, "context") as DiffLine)).toBe("const y = 3;");
    expect(findLine(result, "header")?.tokens).toBeUndefined();
  });

  it("returns lines unchanged for unsupported, missing-path, and oversized diffs, while highlighting a qualifying side", async () => {
    // Wait until the real engine is loaded so unsupported checks actually run `isLanguageSupported`.
    const warmDiff = buildLineDiff("const ready = 1;", "const ready = 2;");
    const getWarm = renderDiffHook(warmDiff, "/repo/warm.ts");
    await vi.waitFor(() => {
      expect(findLine(getWarm(), "add")?.tokens).toBeDefined();
    });

    const unsupported = buildLineDiff("a", "b");
    const getUnsupported = renderDiffHook(unsupported, "/repo/notes.unknownext");
    await act(async () => {});
    expect(getUnsupported()).toBe(unsupported);

    const missingPath = buildLineDiff("a", "b");
    const getMissing = renderDiffHook(missingPath, undefined);
    expect(getMissing()).toBe(missingPath);

    const hugeLine = "x".repeat(MAX_HIGHLIGHT_CHARS + 1);
    const oversized = buildLineDiff(hugeLine, `${hugeLine}y`);
    const getOversized = renderDiffHook(oversized, "/repo/huge.ts");
    expect(getOversized()).toBe(oversized);

    // One oversized old side must not prevent the smaller new side from highlighting.
    const partial = buildLineDiff(hugeLine, "const ok = true;");
    const getPartial = renderDiffHook(partial, "/repo/partial.ts");
    expect(findLine(getPartial(), "remove")?.tokens).toBeUndefined();
    expect(hasKeywordToken(findLine(getPartial(), "add"))).toBe(true);
  });
});
