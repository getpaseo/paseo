import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { i18n as testI18n } from "@/i18n/i18next";
import { findLeafTokenElements, toCssColor } from "@/test/highlight-dom";
import { MAX_HIGHLIGHT_CHARS } from "@/utils/highlight-cache";
import type { ToolCallDetail } from "@getpaseo/protocol/agent-types";

void testI18n;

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

function renderEditDetail(detail: Extract<ToolCallDetail, { type: "edit" }>) {
  act(() => root.render(<ToolCallDetailsContent detail={detail} />));
}

function expectKeywordTokens(text: string, minCount: number, keywordColor: string) {
  const tokens = findLeafTokenElements(host, text);
  expect(tokens.length).toBeGreaterThanOrEqual(minCount);
  for (const token of tokens) {
    expect(getComputedStyle(token).color).toBe(keywordColor);
  }
}

function hasOpaqueBackground(el: Element): boolean {
  const bg = getComputedStyle(el).backgroundColor;
  return bg !== "" && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
}

describe("ToolCallDetailsContent diff highlighting", () => {
  it("renders plain edit diffs while loading, highlights once ready, and handles warm/edge diffs", async () => {
    // 1. Cold first load renders context/diff lines plainly without keyword token spans.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/src/index.ts",
      oldString: "const a = 1;\nconst b = 2;",
      newString: "const a = 1;\nconst b = 3;",
    });

    expect(findLeafTokenElements(host, "const")).toHaveLength(0);
    expect(host.textContent).toContain(" const a = 1;");
    expect(host.textContent).toContain("-const b = 2;");
    expect(host.textContent).toContain("+const b = 3;");

    const keywordColor = toCssColor(host, UnistylesRuntime.getTheme().colors.syntax.keyword);

    await vi.waitFor(
      () => {
        expectKeywordTokens("const", 3, keywordColor);
      },
      { timeout: 10_000 },
    );
    expect(host.textContent).toContain(" const a = 1;");
    expect(host.textContent).toContain("-const b = 2;");
    expect(host.textContent).toContain("+const b = 3;");

    // 2. Warm Dockerfile edit resolves synchronously using basename grammar lookup.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/docker/Dockerfile",
      oldString: "FROM alpine:3.21",
      newString: "FROM alpine:3.22",
    });
    expectKeywordTokens("FROM", 2, keywordColor);
    expect(host.textContent).toContain("-FROM alpine:3.21");
    expect(host.textContent).toContain("+FROM alpine:3.22");

    // 3. Codex-style unified diff with bare @@ headers highlights code tokens and preserves rows.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/a.ts",
      unifiedDiff: ["@@", "-const x = 1;", "+const x = 2;", " const y = 3;"].join("\n"),
    });
    expectKeywordTokens("const", 3, keywordColor);
    expect(findLeafTokenElements(host, "@@")).toHaveLength(1);
    expect(host.textContent).toContain("-const x = 1;");
    expect(host.textContent).toContain("+const x = 2;");
    expect(host.textContent).toContain(" const y = 3;");

    // 4. Unsupported extension stays unhighlighted and preserves word-level diff highlights.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/notes.unknownext",
      oldString: "const keep = 1;\nconst foo = 2;",
      newString: "const keep = 1;\nconst bar = 3;",
    });
    expect(findLeafTokenElements(host, "const")).toHaveLength(0);
    expect(host.textContent).toContain(" const keep = 1;");
    expect(host.textContent).toContain("-const foo = 2;");
    expect(host.textContent).toContain("+const bar = 3;");
    const removedWord = findLeafTokenElements(host, "foo");
    const addedWord = findLeafTokenElements(host, "bar");
    expect(removedWord).toHaveLength(1);
    expect(addedWord).toHaveLength(1);
    expect(hasOpaqueBackground(removedWord[0])).toBe(true);
    expect(hasOpaqueBackground(addedWord[0])).toBe(true);

    // 5. Empty filePath stays plain while showing all rows.
    renderEditDetail({
      type: "edit",
      filePath: "",
      oldString: "const keep = 1;\nconst foo = 2;",
      newString: "const keep = 1;\nconst bar = 3;",
    });
    expect(findLeafTokenElements(host, "const")).toHaveLength(0);
    expect(host.textContent).toContain("-const foo = 2;");
    expect(host.textContent).toContain("+const bar = 3;");

    // 6. Both sides exceeding MAX_HIGHLIGHT_CHARS stay plain while preserving visible lines.
    const hugeLine = "x".repeat(MAX_HIGHLIGHT_CHARS + 1);
    renderEditDetail({
      type: "edit",
      filePath: "/repo/huge.ts",
      oldString: `const shared = 1;\n${hugeLine}`,
      newString: `const shared = 1;\n${hugeLine}y`,
    });
    expect(findLeafTokenElements(host, "const")).toHaveLength(0);
    expect(host.textContent).toContain(" const shared = 1;");
    expect(host.textContent).toContain(`-${hugeLine}`);
    expect(host.textContent).toContain(`+${hugeLine}y`);

    // 7. One oversized old side must not prevent the qualifying new side from highlighting.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/partial.ts",
      oldString: `const removed = 1;\n${hugeLine}`,
      newString: "const ok = true;",
    });
    expect(host.textContent).toContain("-const removed = 1;");
    expect(host.textContent).toContain("+const ok = true;");
    expect(findLeafTokenElements(host, "const")).toHaveLength(1);
    expectKeywordTokens("const", 1, keywordColor);
    expect(findLeafTokenElements(host, "true")).toHaveLength(1);
  });
  it("keeps string colors and inline change backgrounds on both sides of an Edit", async () => {
    renderEditDetail({
      type: "edit",
      filePath: "settings.ts",
      oldString: 'const route = "PBH (M_i=352)";',
      newString: 'const route = "PBH (M_i=353)";',
    });
    const color = toCssColor(host, UnistylesRuntime.getTheme().colors.syntax.string);
    await vi.waitFor(
      () => {
        expectKeywordTokens(
          "const",
          2,
          toCssColor(host, UnistylesRuntime.getTheme().colors.syntax.keyword),
        );
      },
      { timeout: 10_000 },
    );
    const [removed] = findLeafTokenElements(host, "352");
    const [added] = findLeafTokenElements(host, "353");
    expect(getComputedStyle(removed).color).toBe(color);
    expect(getComputedStyle(added).color).toBe(color);
    expect(getComputedStyle(removed).backgroundColor).toBe("rgba(248, 81, 73, 0.35)");
    expect(getComputedStyle(added).backgroundColor).toBe("rgba(46, 160, 67, 0.4)");
  });

  it("shows changed rows that look like unified diff headers", () => {
    renderEditDetail({
      type: "edit",
      filePath: "/repo/notes.txt",
      unifiedDiff: ["--- a/notes.txt", "+++ b/notes.txt", "@@ -1 +1 @@", "--- old", "+++ new"].join(
        "\n",
      ),
    });
    expect(host.textContent).toContain("--- old");
    expect(host.textContent).toContain("+++ new");
    expect(host.textContent).not.toContain("a/notes.txt");
    expect(host.textContent).not.toContain("b/notes.txt");
  });
});
