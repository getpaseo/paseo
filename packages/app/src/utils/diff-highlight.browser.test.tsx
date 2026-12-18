import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { i18n as testI18n } from "@/i18n/i18next";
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

function toCssColor(color: string): string {
  const probe = document.createElement("span");
  probe.style.color = color;
  host.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  return resolved;
}

function findLeafTokenElements(text: string): Element[] {
  const matches: Element[] = [];
  for (const el of host.querySelectorAll("*")) {
    if (el.childElementCount === 0 && el.textContent === text) {
      matches.push(el);
    }
  }
  return matches;
}

function expectKeywordTokens(text: string, minCount: number, keywordColor: string) {
  const tokens = findLeafTokenElements(text);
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

    expect(findLeafTokenElements("const")).toHaveLength(0);
    expect(host.textContent).toContain(" const a = 1;");
    expect(host.textContent).toContain("-const b = 2;");
    expect(host.textContent).toContain("+const b = 3;");

    const keywordColor = toCssColor(UnistylesRuntime.getTheme().colors.syntax.keyword);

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
    expect(findLeafTokenElements("@@")).toHaveLength(1);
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
    expect(findLeafTokenElements("const")).toHaveLength(0);
    expect(host.textContent).toContain(" const keep = 1;");
    expect(host.textContent).toContain("-const foo = 2;");
    expect(host.textContent).toContain("+const bar = 3;");
    const removedWord = findLeafTokenElements("foo");
    const addedWord = findLeafTokenElements("bar");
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
    expect(findLeafTokenElements("const")).toHaveLength(0);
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
    expect(findLeafTokenElements("const")).toHaveLength(0);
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
    expect(findLeafTokenElements("const")).toHaveLength(1);
    expectKeywordTokens("const", 1, keywordColor);
    expect(findLeafTokenElements("true")).toHaveLength(1);
  });
});
