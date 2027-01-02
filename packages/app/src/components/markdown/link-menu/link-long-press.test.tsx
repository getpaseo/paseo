// @vitest-environment jsdom
import { useMemo, type ReactNode } from "react";
import { cleanup, renderHook } from "@testing-library/react";
import { LinkMenu, useLinkMenuLongPress } from "./index";
import { classifyForResolution } from "@/assistant-file-links/resolver";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/constants/platform", () => ({
  isWeb: false,
  isNative: true,
  getIsElectron: () => false,
  getIsElectronMac: () => false,
  isDev: false,
  supportsMaskedEffects: false,
}));

interface Source {
  href: string;
  text: string;
  markup?: "linkify";
}
const URL = "/Users/me/notes/Phone%20download%20test.docx";
const DECODED = "/Users/me/notes/Phone download test.docx";
const CTX = { workspaceRoot: "/Users/me" } as const;
function sourceFor(markdown: string, url: string): Source {
  const state = { captured: "" };
  const Wrapper = ({ children }: { children: ReactNode }) => {
    const describeLink = useMemo(
      () => (link: { sourceType?: string }) => {
        state.captured = link.sourceType ?? "";
        return null;
      },
      [],
    );
    return <LinkMenu describeLink={describeLink}>{children}</LinkMenu>;
  };
  const rendered = renderHook(() => useLinkMenuLongPress(markdown), { wrapper: Wrapper });
  rendered.result.current?.onLinkLongPress({ url });
  cleanup();
  return state.captured === "text"
    ? { href: url, text: url, markup: "linkify" }
    : { href: url, text: url };
}
function resolvedPath(markdown: string, url: string) {
  const result = classifyForResolution(sourceFor(markdown, url), CTX);
  return result.kind === "resolved" && result.value.kind === "file"
    ? result.value.target.path
    : JSON.stringify(result);
}

describe("long-press file link decoding", () => {
  it.each([
    ["plain", `[x](${URL})`, URL, DECODED],
    ["angle brackets", `[x](<${URL}>)`, URL, DECODED],
    ["space after paren", `[x]( ${URL})`, URL, DECODED],
    ["reference", `[x][1]\n\n[1]: ${URL}`, URL, DECODED],
    ["literal percent text", URL, URL, URL],
    ["reference in paragraph continuation", `Some prose\n[local]: ${URL}`, URL, URL],
    ["reference in fenced code", "```\n[local]: " + URL + "\n```", URL, URL],
    ["reference after blockquote fence", "> ```\n> code\n> ```\n\n[local]: " + URL, URL, DECODED],
    ["reference in list item", "- [local]: " + URL, URL, DECODED],
    ["already decoded", `[x](<${DECODED}>)`, DECODED, DECODED],
    [
      "invalid escape",
      `[x](</Users/me/notes/%E0%A4%A.docx>)`,
      "/Users/me/notes/%E0%A4%A.docx",
      "/Users/me/notes/%E0%A4%A.docx",
    ],
    [
      "plain text path",
      "/Users/me/notes/plain.txt",
      "/Users/me/notes/plain.txt",
      "/Users/me/notes/plain.txt",
    ],
  ])("resolves %s long press", (_label, markdown, url, expected) => {
    expect(resolvedPath(markdown, url)).toBe(expected);
  });
  it("leaves non-file links external", () => {
    const web = "https://example.com/Phone%20test";
    expect(classifyForResolution(sourceFor(`[x](<${web}>)`, web), CTX)).toMatchObject({
      kind: "resolved",
      value: { kind: "external", url: web },
    });
  });
});
