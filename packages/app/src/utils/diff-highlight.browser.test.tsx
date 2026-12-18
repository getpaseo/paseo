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

describe("ToolCallDetailsContent diff highlighting", () => {
  it("renders plain edit diffs while loading, highlights once ready, and handles warm/edge diffs", async () => {
    // 1. Cold first load renders context lines as a single text node without keyword token spans.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/src/index.ts",
      oldString: "const a = 1;\nconst b = 2;",
      newString: "const a = 1;\nconst b = 3;",
    });

    expect(findLeafTokenElements("const")).toHaveLength(0);
    expect(host.textContent).toContain("const a = 1;");

    const keywordColor = toCssColor(UnistylesRuntime.getTheme().colors.syntax.keyword);

    await vi.waitFor(
      () => {
        const tokens = findLeafTokenElements("const");
        expect(tokens.length).toBeGreaterThanOrEqual(3);
        expect(getComputedStyle(tokens[0]).color).toBe(keywordColor);
      },
      { timeout: 10_000 },
    );

    // 2. Warm Dockerfile edit resolves synchronously using basename grammar lookup.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/docker/Dockerfile",
      oldString: "FROM alpine:3.21",
      newString: "FROM alpine:3.22",
    });
    expect(findLeafTokenElements("FROM").length).toBeGreaterThanOrEqual(2);

    // 3. Codex-style unified diff with bare @@ headers highlights code tokens and skips headers.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/a.ts",
      unifiedDiff: ["@@", "-const x = 1;", "+const x = 2;", " const y = 3;"].join("\n"),
    });
    expect(findLeafTokenElements("const").length).toBeGreaterThanOrEqual(3);
    expect(findLeafTokenElements("@@")).toHaveLength(1);

    // 4. Unsupported extension keeps context line unsplit even with the engine warm.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/notes.unknownext",
      oldString: "const keep = 1;\nconst oldVal = 2;",
      newString: "const keep = 1;\nconst newVal = 3;",
    });
    expect(findLeafTokenElements("const")).toHaveLength(0);

    // 5. Empty filePath stays plain.
    renderEditDetail({
      type: "edit",
      filePath: "",
      oldString: "const keep = 1;\nconst oldVal = 2;",
      newString: "const keep = 1;\nconst newVal = 3;",
    });
    expect(findLeafTokenElements("const")).toHaveLength(0);

    // 6. Both sides exceeding MAX_HIGHLIGHT_CHARS stay plain.
    const hugeLine = "x".repeat(MAX_HIGHLIGHT_CHARS + 1);
    renderEditDetail({
      type: "edit",
      filePath: "/repo/huge.ts",
      oldString: `const shared = 1;\n${hugeLine}`,
      newString: `const shared = 1;\n${hugeLine}y`,
    });
    expect(findLeafTokenElements("const")).toHaveLength(0);

    // 7. One oversized old side must not prevent the qualifying new side from highlighting.
    renderEditDetail({
      type: "edit",
      filePath: "/repo/partial.ts",
      oldString: `const removed = 1;\n${hugeLine}`,
      newString: "const ok = true;",
    });
    expect(findLeafTokenElements("const")).toHaveLength(1);
    expect(findLeafTokenElements("true")).toHaveLength(1);
  });
});
