import { createElement, type ReactElement } from "react";
import { describe, expect, it } from "vitest";
import { createCodeFenceRegistry, type CodeFence, type CodeFenceRenderer } from "./registry";

const fence: CodeFence = {
  code: "a,b",
  language: "csv",
  phase: "complete",
  closed: true,
  messagePhase: "complete",
};

function element(name: string): ReactElement {
  return createElement(name);
}

function renderer(
  result: ReactElement | null | undefined,
  overrides: Partial<CodeFenceRenderer> = {},
): CodeFenceRenderer {
  return { languages: ["csv"], priority: "builtin", render: () => result, ...overrides };
}

describe("code fence registry", () => {
  it("renders nothing for a language nobody registered", () => {
    const registry = createCodeFenceRegistry([renderer(element("table"))]);

    expect(registry.render({ ...fence, language: "ts" })).toBeNull();
    expect(registry.render({ ...fence, language: "" })).toBeNull();
  });

  it("matches fence languages regardless of case and hands renderers the lowercase name", () => {
    const seen: CodeFence[] = [];
    const registry = createCodeFenceRegistry([
      {
        languages: [" CSV "],
        priority: "builtin",
        render: (input) => {
          seen.push(input);
          return element("table");
        },
      },
    ]);

    expect(registry.render({ ...fence, language: "Csv" })?.type).toBe("table");
    expect(seen).toEqual([fence]);
    expect(registry.languages()).toEqual(["csv"]);
  });

  it("asks plugin renderers before built-in ones, wherever they are listed", () => {
    const registry = createCodeFenceRegistry([
      renderer(element("builtin")),
      renderer(element("first-plugin"), { priority: "plugin" }),
      renderer(element("second-plugin"), { priority: "plugin" }),
    ]);

    expect(registry.render(fence)?.type).toBe("first-plugin");
  });

  it.each([
    ["returns null", () => null],
    ["returns undefined", () => undefined],
    [
      "throws",
      (): never => {
        throw new Error("broken renderer");
      },
    ],
  ])("falls through to the next renderer when one %s", (_name, render) => {
    const registry = createCodeFenceRegistry([
      { languages: ["csv"], priority: "plugin", render },
      renderer(element("builtin")),
    ]);

    expect(registry.render(fence)?.type).toBe("builtin");
  });

  it("renders nothing when every renderer declines", () => {
    const registry = createCodeFenceRegistry([
      renderer(null, { priority: "plugin" }),
      renderer(undefined),
    ]);

    expect(registry.render(fence)).toBeNull();
  });
});
