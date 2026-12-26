import { describe, expect, it } from "vitest";
import { isHardBlockedExternalProtocol } from "@getpaseo/protocol/link-classification";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { isAbsolutePath } from "@/utils/path";
import { resolveWorkspaceFilePaths } from "@/workspace/file-open";
import { ASSISTANT_FILE_EXTENSIONS } from "./extensions";
import {
  classifyAssistantFileLink,
  isFileLookingAssistantToken,
  normalizeInlinePathTarget,
  parseAssistantFileLink,
  parseFileProtocolUrl,
  parseInlinePathToken,
  type AssistantFileLinkClassification,
  type AssistantHrefParseOptions,
  type InlinePathTarget,
} from "./parse";

describe("parseInlinePathToken", () => {
  it("returns null for plain paths without a line number", () => {
    expect(parseInlinePathToken("src/app.ts")).toBeNull();
    expect(parseInlinePathToken("README.md")).toBeNull();
  });

  it("parses filename:line", () => {
    expect(parseInlinePathToken("src/app.ts:12")).toEqual({
      raw: "src/app.ts:12",
      path: "src/app.ts",
      lineStart: 12,
      lineEnd: undefined,
    });
  });

  it("parses filename:lineStart-lineEnd", () => {
    expect(parseInlinePathToken("src/app.ts:12-20")).toEqual({
      raw: "src/app.ts:12-20",
      path: "src/app.ts",
      lineStart: 12,
      lineEnd: 20,
    });
  });

  it("parses filename:line:column as a line target", () => {
    expect(parseInlinePathToken("src/app.ts:12:4")).toEqual({
      raw: "src/app.ts:12:4",
      path: "src/app.ts",
      lineStart: 12,
      lineEnd: undefined,
    });
  });

  it("parses filename(line,column) as a line target", () => {
    expect(parseInlinePathToken("src/app.ts(12,4)")).toEqual({
      raw: "src/app.ts(12,4)",
      path: "src/app.ts",
      lineStart: 12,
      lineEnd: undefined,
    });
  });

  it("parses filename lines lineStart-lineEnd", () => {
    expect(parseInlinePathToken("src/app.ts lines 12-20")).toEqual({
      raw: "src/app.ts lines 12-20",
      path: "src/app.ts",
      lineStart: 12,
      lineEnd: 20,
    });
  });

  it("rejects range-only :line tokens", () => {
    expect(parseInlinePathToken(":12")).toBeNull();
    expect(parseInlinePathToken(":12-20")).toBeNull();
  });
});

describe("parseFileProtocolUrl", () => {
  it("parses file URLs with line fragments", () => {
    expect(parseFileProtocolUrl("file:///Users/test/project/src/app.tsx#L81")).toEqual({
      raw: "file:///Users/test/project/src/app.tsx#L81",
      path: "/Users/test/project/src/app.tsx",
      lineStart: 81,
      lineEnd: undefined,
    });
  });

  it("parses file URLs with line-column fragments", () => {
    expect(parseFileProtocolUrl("file:///Users/test/project/src/app.tsx#L81C5-L83C2")).toEqual({
      raw: "file:///Users/test/project/src/app.tsx#L81C5-L83C2",
      path: "/Users/test/project/src/app.tsx",
      lineStart: 81,
      lineEnd: 83,
    });
  });

  it("parses file URLs without line fragments", () => {
    expect(parseFileProtocolUrl("file:///Users/test/project/src/app.tsx")).toEqual({
      raw: "file:///Users/test/project/src/app.tsx",
      path: "/Users/test/project/src/app.tsx",
      lineStart: undefined,
      lineEnd: undefined,
    });
  });

  it("parses windows file URLs and line ranges", () => {
    expect(parseFileProtocolUrl("file:///C:/Users/test/project/src/app.tsx#L12-L20")).toEqual({
      raw: "file:///C:/Users/test/project/src/app.tsx#L12-L20",
      path: "C:/Users/test/project/src/app.tsx",
      lineStart: 12,
      lineEnd: 20,
    });
  });

  it("rejects non-file URLs and invalid ranges", () => {
    expect(parseFileProtocolUrl("https://example.com/test.ts#L10")).toBeNull();
    expect(parseFileProtocolUrl("file:///Users/test/project/src/app.tsx#L20-L12")).toBeNull();
  });
});

describe("classifyAssistantFileLink", () => {
  it("keeps explicit external URLs out of file parsing", () => {
    expect(
      classifyAssistantFileLink("http://dumm.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "external",
      raw: "http://dumm.md",
    });
    expect(classifyAssistantFileLink("mailto:test@example.com")).toEqual({
      kind: "external",
      raw: "mailto:test@example.com",
    });
  });

  it("classifies bare workspace candidates separately from direct relative files", () => {
    expect(
      classifyAssistantFileLink("dumm.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "ambiguousFileCandidate",
      target: {
        raw: "dumm.md",
        path: "/Users/test/project/dumm.md",
        lineStart: undefined,
        lineEnd: undefined,
      },
    });

    expect(
      classifyAssistantFileLink("message-renderer.tsx", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "ambiguousFileCandidate",
      target: {
        raw: "message-renderer.tsx",
        path: "/Users/test/project/message-renderer.tsx",
        lineStart: undefined,
        lineEnd: undefined,
      },
    });

    expect(
      classifyAssistantFileLink("src/components/message.tsx#L33", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "directFile",
      target: {
        raw: "src/components/message.tsx#L33",
        path: "/Users/test/project/src/components/message.tsx",
        lineStart: 33,
        lineEnd: undefined,
      },
    });
  });

  it("classifies a bare CSV filename as a workspace candidate", () => {
    expect(
      classifyAssistantFileLink("report.csv", { workspaceRoot: "/Users/test/project" }),
    ).toMatchObject({
      kind: "ambiguousFileCandidate",
      target: { path: "/Users/test/project/report.csv" },
    });
  });

  it("does not classify normal bare domains as file candidates", () => {
    expect(
      classifyAssistantFileLink("google.com", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
    expect(
      classifyAssistantFileLink("example.com", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
    expect(
      classifyAssistantFileLink("openai.com/path", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
  });

  it("does not classify plain inline code words or identifiers as file candidates", () => {
    for (const value of [
      "main",
      "origin/main",
      "1f7fc232b",
      "25994904967",
      "babysit main 1f7fc232b",
    ]) {
      expect(
        classifyAssistantFileLink(value, {
          workspaceRoot: "/Users/test/project",
        }),
      ).toBeNull();
    }
  });

  it("does not classify shell commands containing path arguments as file candidates", () => {
    expect(
      classifyAssistantFileLink(
        "npm run lint -- packages/app/src/stores/workspace-layout-actions.ts packages/app/src/stores/workspace-layout-store.ts packages/app/src/screens/workspace/workspace-screen.tsx",
        {
          workspaceRoot: "/Users/test/project",
        },
      ),
    ).toBeNull();
  });
});

describe("parseAssistantFileLink", () => {
  it("resolves bare markdown filenames against the active workspace", () => {
    expect(
      parseAssistantFileLink("dumm.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "dumm.md",
      path: "/Users/test/project/dumm.md",
      lineStart: undefined,
      lineEnd: undefined,
    });
  });

  it("resolves bare source filenames with line suffixes against the active workspace", () => {
    expect(
      parseAssistantFileLink("file.ts:12", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "file.ts:12",
      path: "/Users/test/project/file.ts",
      lineStart: 12,
      lineEnd: undefined,
    });
  });

  it("rejects bare domains and domain-like paths", () => {
    expect(
      parseAssistantFileLink("google.com", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
    expect(
      parseAssistantFileLink("google.com:80", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
    expect(
      parseAssistantFileLink("openai.com/path", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
  });

  it("resolves relative paths against the active workspace", () => {
    expect(
      parseAssistantFileLink("src/components/message.tsx#L33", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "src/components/message.tsx#L33",
      path: "/Users/test/project/src/components/message.tsx",
      lineStart: 33,
      lineEnd: undefined,
    });
  });

  it("parses absolute POSIX hrefs inside the active workspace", () => {
    expect(
      parseAssistantFileLink("/Users/test/project/src/app.tsx#L33", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "/Users/test/project/src/app.tsx#L33",
      path: "/Users/test/project/src/app.tsx",
      lineStart: 33,
      lineEnd: undefined,
    });
  });

  it("parses absolute POSIX hrefs with VS Code-style line suffixes inside the active workspace", () => {
    expect(
      parseAssistantFileLink("/Users/test/project/src/app.tsx:33", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "/Users/test/project/src/app.tsx:33",
      path: "/Users/test/project/src/app.tsx",
      lineStart: 33,
      lineEnd: undefined,
    });
  });

  it.each(["C:/repo", "\\\\host\\share\\repo"])(
    "leaves Windows variable paths in inline code unlinked in %s",
    (workspaceRoot) => {
      expect(classifyAssistantFileLink("%TEMP%\\debug.md", { workspaceRoot })).toBeNull();
      expect(classifyAssistantFileLink("%LOCALAPPDATA%/debug.md:3", { workspaceRoot })).toBeNull();
      expect(classifyAssistantFileLink("C:\\Temp\\debug.md", { workspaceRoot })?.kind).toBe(
        "directFile",
      );
    },
  );

  it("allows a literal percent-delimited directory in an authored file link", () => {
    expect(
      parseAssistantFileLink("%TEMP%/notes.md", { workspaceRoot: "C:/repo", explicitLink: true })
        ?.path,
    ).toBe("C:/repo/%TEMP%/notes.md");
  });

  it("parses absolute Windows hrefs inside the active workspace", () => {
    expect(
      parseAssistantFileLink("C:/repo/src/app.tsx#L12-L20", {
        workspaceRoot: "C:/repo",
      }),
    ).toEqual({
      raw: "C:/repo/src/app.tsx#L12-L20",
      path: "C:/repo/src/app.tsx",
      lineStart: 12,
      lineEnd: 20,
    });
  });

  it("parses absolute Windows hrefs with VS Code-style line suffixes inside the active workspace", () => {
    expect(
      parseAssistantFileLink("C:/repo/src/app.tsx:12-20", {
        workspaceRoot: "C:/repo",
      }),
    ).toEqual({
      raw: "C:/repo/src/app.tsx:12-20",
      path: "C:/repo/src/app.tsx",
      lineStart: 12,
      lineEnd: 20,
    });
  });

  it("allows file URLs even when they are outside the workspace root", () => {
    expect(
      parseAssistantFileLink("file:///tmp/outside.txt", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "file:///tmp/outside.txt",
      path: "/tmp/outside.txt",
      lineStart: undefined,
      lineEnd: undefined,
    });
  });

  it("allows absolute hrefs outside the workspace root", () => {
    expect(
      parseAssistantFileLink("/tmp/outside.txt", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "/tmp/outside.txt",
      path: "/tmp/outside.txt",
      lineStart: undefined,
      lineEnd: undefined,
    });
  });

  it("keeps tilde hrefs as direct home-relative file targets", () => {
    expect(
      parseAssistantFileLink("~/.paseo/plans/file-preview.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "~/.paseo/plans/file-preview.md",
      path: "~/.paseo/plans/file-preview.md",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(
      parseAssistantFileLink("~/.paseo/plans/file-preview.md:12", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "~/.paseo/plans/file-preview.md:12",
      path: "~/.paseo/plans/file-preview.md",
      lineStart: 12,
      lineEnd: undefined,
    });
    expect(
      parseAssistantFileLink("~\\.paseo\\plans\\file-preview.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "~\\.paseo\\plans\\file-preview.md",
      path: "~/.paseo/plans/file-preview.md",
      lineStart: undefined,
      lineEnd: undefined,
    });
  });

  it("rejects external URLs", () => {
    expect(parseAssistantFileLink("https://example.com/Users/test/project/src/app.tsx")).toBeNull();
    expect(
      parseAssistantFileLink("http://dumm.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
  });

  it("rejects invalid line fragments", () => {
    expect(
      parseAssistantFileLink("/Users/test/project/src/app.tsx#L20-L12", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toBeNull();
  });

  it("does not throw when the input contains a literal '%' that is not a valid percent-escape", () => {
    // Regressions for tool output strings like ping's "100% packet loss",
    // Windows "%PATH%" references, and percentages such as "0% off".
    // decodeURIComponent throws URIError on these; the parser must swallow
    // it and return null rather than crash the renderer.
    const cases = [
      "/tmp/100% packet loss",
      "/Users/test/project/0% off",
      "/var/log/%PATH%/x.log",
      "file:///tmp/100% packet loss",
    ];
    for (const value of cases) {
      expect(() =>
        parseAssistantFileLink(value, { workspaceRoot: "/Users/test/project" }),
      ).not.toThrow();
    }
    expect(() => parseFileProtocolUrl("file:///tmp/100% packet loss")).not.toThrow();
  });

  it("decodes percent-encoded relative markdown hrefs", () => {
    // markdown-it percent-encodes non-ASCII characters in hrefs, so a link
    // written as [x](docs/reports/开户赠金.md) arrives here percent-encoded.
    expect(
      parseAssistantFileLink("docs/reports/%E5%BC%80%E6%88%B7%E8%B5%A0%E9%87%91.md", {
        workspaceRoot: "/Users/test/project",
        decodeHref: true,
      }),
    ).toEqual({
      raw: "docs/reports/%E5%BC%80%E6%88%B7%E8%B5%A0%E9%87%91.md",
      path: "/Users/test/project/docs/reports/开户赠金.md",
      lineStart: undefined,
      lineEnd: undefined,
    });
  });

  it("decodes percent-encoded spaces in relative markdown hrefs", () => {
    expect(
      parseAssistantFileLink("docs/my%20file.md#L5", {
        workspaceRoot: "/Users/test/project",
        decodeHref: true,
      }),
    ).toEqual({
      raw: "docs/my%20file.md#L5",
      path: "/Users/test/project/docs/my file.md",
      lineStart: 5,
      lineEnd: undefined,
    });
  });

  it("decodes percent-encoded absolute hrefs with line suffixes", () => {
    expect(
      parseAssistantFileLink("/tmp/%E5%BC%80%E6%88%B7.md:3", {
        workspaceRoot: "/Users/test/project",
        decodeHref: true,
      }),
    ).toEqual({
      raw: "/tmp/%E5%BC%80%E6%88%B7.md:3",
      path: "/tmp/开户.md",
      lineStart: 3,
      lineEnd: undefined,
    });
  });

  it("decodes percent-encoded home-relative hrefs", () => {
    expect(
      parseAssistantFileLink("~/notes/%E5%BC%80%E6%88%B7.md", {
        workspaceRoot: "/Users/test/project",
        decodeHref: true,
      }),
    ).toEqual({
      raw: "~/notes/%E5%BC%80%E6%88%B7.md",
      path: "~/notes/开户.md",
      lineStart: undefined,
      lineEnd: undefined,
    });
  });

  it("decodes percent-encoded Windows hrefs", () => {
    expect(
      parseAssistantFileLink("C:/repo/my%20dir/app.tsx#L8", {
        workspaceRoot: "C:/repo",
        decodeHref: true,
      }),
    ).toEqual({
      raw: "C:/repo/my%20dir/app.tsx#L8",
      path: "C:/repo/my dir/app.tsx",
      lineStart: 8,
      lineEnd: undefined,
    });
  });

  it("keeps literal percent signs in raw paths that are not hrefs", () => {
    // Inline-code and linkified tokens are raw file paths: a real file named
    // "my%20file.md" must not be decoded into "my file.md".
    expect(
      parseAssistantFileLink("docs/my%20file.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "docs/my%20file.md",
      path: "/Users/test/project/docs/my%20file.md",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(
      parseAssistantFileLink("/tmp/my%20file.md:3", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "/tmp/my%20file.md:3",
      path: "/tmp/my%20file.md",
      lineStart: 3,
      lineEnd: undefined,
    });
  });

  it("keeps non-ASCII characters in raw absolute paths", () => {
    // `new URL` percent-encodes non-ASCII, so raw paths must not be routed
    // through URL parsing — `/tmp/开户.md` must round-trip unchanged.
    expect(
      parseAssistantFileLink("/tmp/开户.md", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "/tmp/开户.md",
      path: "/tmp/开户.md",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(
      parseAssistantFileLink("/tmp/开户.md#L4", {
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      raw: "/tmp/开户.md#L4",
      path: "/tmp/开户.md",
      lineStart: 4,
      lineEnd: undefined,
    });
  });
});

describe("normalizeInlinePathTarget", () => {
  it("keeps relative file paths as file targets", () => {
    expect(normalizeInlinePathTarget("packages/app/src/components/message.tsx")).toEqual({
      directory: "packages/app/src/components",
      file: "packages/app/src/components/message.tsx",
    });
  });

  it("resolves absolute paths under cwd back to workspace-relative paths", () => {
    expect(
      normalizeInlinePathTarget(
        "/Users/test/project/packages/app/src/components/message.tsx",
        "/Users/test/project",
      ),
    ).toEqual({
      directory: "packages/app/src/components",
      file: "packages/app/src/components/message.tsx",
    });
  });

  it("keeps absolute paths outside cwd as absolute file targets", () => {
    expect(normalizeInlinePathTarget("/tmp/message.tsx", "/Users/test/project")).toEqual({
      directory: "/tmp",
      file: "/tmp/message.tsx",
    });
  });

  it("keeps tilde paths as home-relative file targets", () => {
    expect(
      normalizeInlinePathTarget("~/.paseo/plans/file-preview.md", "/Users/test/project"),
    ).toEqual({
      directory: "~/.paseo/plans",
      file: "~/.paseo/plans/file-preview.md",
    });
  });

  it("treats cwd itself as the workspace root directory", () => {
    expect(normalizeInlinePathTarget("/Users/test/project", "/Users/test/project")).toEqual({
      directory: ".",
    });
  });

  it("keeps trailing-slash paths as directories", () => {
    expect(
      normalizeInlinePathTarget("/Users/test/project/packages/app/", "/Users/test/project"),
    ).toEqual({
      directory: "packages/app",
    });
  });
});

describe("encoded filename line markers", () => {
  it.each(["docs/report.md%3A12", "docs/report.md%2812%2C4%29"])(
    "keeps encoded line syntax in the filename %s",
    (href) => {
      expect(
        parseAssistantFileLink(href, {
          workspaceRoot: "/workspace",
          decodeHref: true,
        }),
      ).toMatchObject({ path: `/workspace/${decodeURIComponent(href)}` });
      expect(
        parseAssistantFileLink(href, {
          workspaceRoot: "/workspace",
          decodeHref: true,
        })?.lineStart,
      ).toBeUndefined();
    },
  );
});

describe("slash-prefixed drive links in Windows workspaces", () => {
  it.each([
    ["/E:/demo/repo/tools/tool.vbs", "E:/demo/repo/tools/tool.vbs", undefined],
    ["/E:/demo/repo/docs/my%20file.md#L12", "E:/demo/repo/docs/my file.md", 12],
    ["/E:/demo/repo/docs/guide.md:12", "E:/demo/repo/docs/guide.md", 12],
    ["E:/demo/repo/tools/tool.vbs", "E:/demo/repo/tools/tool.vbs", undefined],
    ["file:///E:/demo/repo/tools/tool.vbs", "E:/demo/repo/tools/tool.vbs", undefined],
  ])("resolves %s to the workspace read target", (href, path, lineStart) => {
    const workspaceRoot = "E:\\demo\\repo";
    const target = parseAssistantFileLink(href, {
      workspaceRoot,
      decodeHref: true,
      explicitLink: true,
    });
    expect(target).toMatchObject({ raw: href, path });
    expect(target?.lineStart).toBe(lineStart);
    expect(resolveFilePreviewReadTarget({ path: target!.path, workspaceRoot })).toEqual({
      cwd: workspaceRoot,
      path,
    });
    expect(resolveWorkspaceFilePaths({ path: target!.path, workspaceRoot })).toEqual({
      absolutePath: path,
      relativePath: path.slice("E:/demo/repo/".length),
    });
  });

  it.each(["/home/demo/repo", undefined])(
    "preserves POSIX paths with workspace %s",
    (workspaceRoot) => {
      expect(
        parseAssistantFileLink("/E:/demo/repo/tools/tool.vbs", {
          workspaceRoot,
          decodeHref: true,
          explicitLink: true,
        })?.path,
      ).toBe("/E:/demo/repo/tools/tool.vbs");
    },
  );
});

describe("opaque external URI schemes vs file:line references", () => {
  it.each(["tel:5550100", "sms:5550100", "TEL:5550100", "mailto:support@example.com"])(
    "classifies %s as an external URL instead of a file:line reference",
    (href) => {
      expect(
        classifyAssistantFileLink(href, {
          workspaceRoot: "/Users/test/project",
          explicitLink: true,
        }),
      ).toEqual({ kind: "external", raw: href });
    },
  );

  it("keeps extensionless workspace file:line references such as Makefile:12 as direct file targets", () => {
    expect(
      classifyAssistantFileLink("Makefile:12", {
        workspaceRoot: "/Users/test/project",
        explicitLink: true,
      }),
    ).toEqual({
      kind: "directFile",
      target: {
        raw: "Makefile:12",
        path: "/Users/test/project/Makefile",
        lineStart: 12,
        lineEnd: undefined,
      },
    });
  });
});

describe("fast-path equivalence across 2,000 mixed tokens and edge cases", () => {
  const FILE_PROTOCOL = "file:";
  const INLINE_LINE_FRAGMENT = /^L([0-9]+)(?:C[0-9]+)?(?:-L?([0-9]+)(?:C[0-9]+)?)?$/i;
  const INLINE_COLON_LINE_SUFFIX = /^(.+?):([0-9]+)(?::[0-9]+)?(?:-([0-9]+)(?::[0-9]+)?)?$/;
  const INLINE_PAREN_LINE_SUFFIX = /^(.+?)\(([0-9]+)(?:,[0-9]+)?(?:-([0-9]+)(?:,[0-9]+)?)?\)$/;
  const INLINE_WORD_LINE_SUFFIX = /^(.+?)\s+lines?\s+([0-9]+)(?:-([0-9]+))?$/i;
  const OPAQUE_SCHEMES = new Set([
    "tel:",
    "sms:",
    "mailto:",
    "callto:",
    "facetime:",
    "facetime-audio:",
    "geo:",
    "urn:",
  ]);

  function refSafeDecode(value: string): string {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  function refNormalizePathToken(value: string): string | null {
    const trimmed = value
      .trim()
      .replace(/^['"`]/, "")
      .replace(/['"`]$/, "");
    if (!trimmed) return null;
    return trimmed.replace(/\\/g, "/");
  }

  function refParseLineFragment(
    value: string,
  ): Pick<InlinePathTarget, "lineStart" | "lineEnd"> | null {
    const rawFragment = value.startsWith("#") ? value.slice(1) : value;
    if (!rawFragment) return { lineStart: undefined, lineEnd: undefined };
    const lineMatch = rawFragment.match(INLINE_LINE_FRAGMENT);
    const lineStart = lineMatch?.[1] ? parseInt(lineMatch[1], 10) : undefined;
    const lineEnd = lineMatch?.[2] ? parseInt(lineMatch[2], 10) : undefined;
    if (
      (lineStart !== undefined && (!Number.isFinite(lineStart) || lineStart <= 0)) ||
      (lineEnd !== undefined && (!Number.isFinite(lineEnd) || lineEnd <= 0)) ||
      (lineStart !== undefined && lineEnd !== undefined && lineEnd < lineStart)
    ) {
      return null;
    }
    return { lineStart, lineEnd };
  }

  function refParseInlinePathToken(value: string): InlinePathTarget | null {
    const rawValue = value ?? "";
    const trimmed = rawValue.trim();
    if (!trimmed) return null;
    const match =
      trimmed.match(INLINE_COLON_LINE_SUFFIX) ??
      trimmed.match(INLINE_PAREN_LINE_SUFFIX) ??
      trimmed.match(INLINE_WORD_LINE_SUFFIX);
    if (!match) return null;
    const basePathRaw = match[1]?.trim();
    if (!basePathRaw || basePathRaw.includes("://")) return null;
    const normalizedPath = refNormalizePathToken(basePathRaw);
    if (!normalizedPath) return null;
    const lineStart = parseInt(match[2], 10);
    if (!Number.isFinite(lineStart) || lineStart <= 0) return null;
    const lineEnd = match[3] ? parseInt(match[3], 10) : undefined;
    if (
      lineEnd !== undefined &&
      (!Number.isFinite(lineEnd) || lineEnd <= 0 || lineEnd < lineStart)
    ) {
      return null;
    }
    return { raw: rawValue, path: normalizedPath, lineStart, lineEnd };
  }

  function refParseFileProtocolUrl(value: string): InlinePathTarget | null {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsedUrl.protocol !== FILE_PROTOCOL) return null;
    const decoded = refSafeDecode(parsedUrl.pathname).replace(/\\/g, "/");
    if (!decoded) return null;
    const normalizedPath = /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
    const lines = refParseLineFragment(parsedUrl.hash);
    if (!lines) return null;
    return { raw: value, path: normalizedPath, ...lines };
  }

  function refNormalizePathInput(value: string | undefined): string | null {
    if (!value) return null;
    const trimmed = value
      .trim()
      .replace(/^['"`]/, "")
      .replace(/['"`]$/, "");
    if (!trimmed) return null;
    return trimmed.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  }

  function refNormalizeForCompare(value: string): string {
    return /^[A-Za-z]:/.test(value) ? value.toLowerCase() : value;
  }

  function refIsPlausibleFileName(fileName: string | undefined): boolean {
    if (!fileName) return false;
    if (fileName.startsWith(".") && fileName.length > 1) return true;
    const lastDot = fileName.lastIndexOf(".");
    if (lastDot < 0) return false;
    return ASSISTANT_FILE_EXTENSIONS.has(fileName.slice(lastDot + 1).toLowerCase());
  }

  function refIsPlausibleLocalPath(pathValue: string): boolean {
    const normalized = refNormalizePathToken(pathValue);
    if (!normalized) return false;
    if (isAbsolutePath(normalized)) return true;
    if (
      normalized.startsWith("./") ||
      normalized.startsWith("../") ||
      normalized.startsWith("~/")
    ) {
      return true;
    }
    const segments = normalized.split("/").filter(Boolean);
    const first = segments[0];
    if (!first) return false;
    if (segments.length > 1) {
      return (
        !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(first) &&
        refIsPlausibleFileName(segments[segments.length - 1])
      );
    }
    return refIsPlausibleFileName(first);
  }

  function refParseLocalPathParts(
    value: string,
    options: Pick<AssistantHrefParseOptions, "decodeHref" | "explicitLink"> = {},
  ): { path: string; lines: Pick<InlinePathTarget, "lineStart" | "lineEnd"> } | null {
    const normalized = refNormalizePathToken(value);
    if (!normalized || normalized.includes("?")) return null;
    const hashIndex = normalized.indexOf("#");
    const beforeHash = hashIndex >= 0 ? normalized.slice(0, hashIndex) : normalized;
    const hash = hashIndex >= 0 ? normalized.slice(hashIndex) : "";
    const fragmentLines = refParseLineFragment(hash);
    if (!fragmentLines) return null;
    const inlineTarget = refParseInlinePathToken(beforeHash);
    if (inlineTarget) {
      const pathPart = options.decodeHref ? refSafeDecode(inlineTarget.path) : inlineTarget.path;
      if (!options.explicitLink && !refIsPlausibleLocalPath(pathPart)) return null;
      return {
        path: pathPart,
        lines: { lineStart: inlineTarget.lineStart, lineEnd: inlineTarget.lineEnd },
      };
    }
    if (!beforeHash || beforeHash.includes(":")) return null;
    const decodedBeforeHash = options.decodeHref ? refSafeDecode(beforeHash) : beforeHash;
    const plausiblePath = refParseInlinePathToken(decodedBeforeHash)?.path ?? decodedBeforeHash;
    if (!options.explicitLink && !refIsPlausibleLocalPath(plausiblePath)) return null;
    return { path: decodedBeforeHash, lines: fragmentLines };
  }

  function refIsExternalHref(value: string): boolean {
    if (value.includes("://")) {
      return !value.toLowerCase().startsWith(`${FILE_PROTOCOL}//`);
    }
    const schemeMatch = value.match(/^([A-Za-z][A-Za-z0-9+.-]*:)/);
    if (schemeMatch) {
      const scheme = schemeMatch[1].toLowerCase();
      if (isHardBlockedExternalProtocol(scheme) || OPAQUE_SCHEMES.has(scheme)) return true;
    }
    if (refParseInlinePathToken(value)) return false;
    return /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value);
  }

  function refResolveRelativeUnderRoot(pathValue: string, workspaceRoot: string): string | null {
    const normalizedPath = refNormalizePathToken(pathValue);
    if (!normalizedPath || isAbsolutePath(normalizedPath)) return null;
    const root = workspaceRoot.replace(/\/+$/, "") || "/";
    const resolved: string[] = [];
    for (const seg of normalizedPath.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (resolved.length === 0) return null;
        resolved.pop();
        continue;
      }
      resolved.push(seg);
    }
    if (resolved.length === 0) return root;
    return root === "/" ? `/${resolved.join("/")}` : `${root}/${resolved.join("/")}`;
  }

  function refParseWindowsLink(
    trimmed: string,
    raw: string,
    options: AssistantHrefParseOptions,
  ): InlinePathTarget | null {
    const winMatch = trimmed.match(/^([A-Za-z]:[\\/][^?#]*)(#[^?]+)?$/);
    if (!winMatch) return null;
    const pathPart = options.decodeHref ? refSafeDecode(winMatch[1] ?? "") : (winMatch[1] ?? "");
    const normalizedPath = refNormalizePathToken(pathPart);
    const lines = refParseLineFragment(winMatch[2] ?? "");
    return normalizedPath && lines ? { raw, path: normalizedPath, ...lines } : null;
  }

  function refParseRelativeLink(
    trimmed: string,
    options: AssistantHrefParseOptions,
  ): InlinePathTarget | null {
    const skipCmdVar =
      !options.explicitLink &&
      /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(options.workspaceRoot ?? "") &&
      /^%[^%\\/]+%[\\/]/.test(trimmed);
    if (skipCmdVar) return null;
    const parsed = refParseLocalPathParts(trimmed, options);
    if (!parsed || isAbsolutePath(parsed.path)) return null;
    if (parsed.path === "~" || parsed.path.startsWith("~/") || parsed.path.startsWith("~\\")) {
      return { raw: trimmed, path: parsed.path, ...parsed.lines };
    }
    const root = refNormalizePathInput(options.workspaceRoot);
    if (!root) return null;
    const resolved = refResolveRelativeUnderRoot(parsed.path, root);
    return resolved ? { raw: trimmed, path: resolved, ...parsed.lines } : null;
  }

  function refParseAbsoluteLink(
    trimmed: string,
    raw: string,
    options: AssistantHrefParseOptions,
  ): InlinePathTarget | null {
    if (!isAbsolutePath(trimmed)) return null;
    let pathPart: string;
    let hashPart: string;
    if (options.decodeHref) {
      try {
        const parsedUrl = new URL(trimmed, "http://paseo.invalid");
        pathPart = refSafeDecode(parsedUrl.pathname);
        hashPart = parsedUrl.hash;
      } catch {
        return null;
      }
    } else {
      const hashIndex = trimmed.indexOf("#");
      pathPart = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
      hashPart = hashIndex >= 0 ? trimmed.slice(hashIndex) : "";
    }
    const normalizedPath = refNormalizePathToken(pathPart);
    if (!normalizedPath || !isAbsolutePath(normalizedPath)) return null;
    const lines = refParseLineFragment(hashPart);
    return lines ? { raw, path: normalizedPath, ...lines } : null;
  }

  function refParseAssistantFileLink(
    value: string,
    options: AssistantHrefParseOptions = {},
  ): InlinePathTarget | null {
    const fileUrl = refParseFileProtocolUrl(value);
    if (fileUrl) return fileUrl;
    const rawTrimmed = value?.trim();
    const trimmed =
      /^[A-Za-z]:[\\/]/.test(options.workspaceRoot?.trim() ?? "") &&
      /^\/[A-Za-z]:[\\/]/.test(rawTrimmed)
        ? rawTrimmed.slice(1)
        : rawTrimmed;
    if (!trimmed || refIsExternalHref(trimmed)) return null;

    const inlineTarget = refParseInlinePathToken(trimmed);
    if (inlineTarget) {
      const pathPart = options.decodeHref ? refSafeDecode(inlineTarget.path) : inlineTarget.path;
      const normalizedPath = refNormalizePathToken(pathPart);
      if (normalizedPath && isAbsolutePath(normalizedPath)) {
        return { ...inlineTarget, path: normalizedPath, raw: value };
      }
    }

    return (
      refParseWindowsLink(trimmed, value, options) ??
      refParseRelativeLink(trimmed, options) ??
      refParseAbsoluteLink(trimmed, value, options)
    );
  }

  function refClassifyAssistantFileLink(
    value: string,
    options: AssistantHrefParseOptions = {},
  ): AssistantFileLinkClassification | null {
    const raw = value ?? "";
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (refIsExternalHref(trimmed)) return { kind: "external", raw };
    if (!options.explicitLink && /\s/.test(trimmed)) return null;
    const target = refParseAssistantFileLink(trimmed, options);
    if (!target) return null;
    if (!options.explicitLink) {
      const normRoot = refNormalizePathInput(options.workspaceRoot);
      if (normRoot) {
        const comparePath = refNormalizeForCompare(target.path);
        const compareRoot = refNormalizeForCompare(normRoot.replace(/\/+$/, "") || "/");
        const prefix = compareRoot === "/" ? "/" : `${compareRoot}/`;
        if (comparePath === compareRoot || comparePath.startsWith(prefix)) {
          const parsed = refParseLocalPathParts(trimmed, options);
          if (parsed && !isAbsolutePath(parsed.path) && !parsed.path.includes("/")) {
            return { kind: "ambiguousFileCandidate", target };
          }
        }
      }
    }
    return { kind: "directFile", target };
  }

  function buildMixedTokens(count: number): string[] {
    let state = 0x12345678;
    const rand = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const dirs = ["src", "packages/app/src", "docs", "scripts", "tests/unit"];
    const names = ["parse", "index", "message-renderer", "README", "Makefile", "notes", "config"];
    const exts = ["ts", "tsx", "md", "json", "csv", "py", "rs", "css"];
    const prose = [
      "main",
      "origin/main",
      "1f7fc232b",
      "25994904967",
      "example.com",
      "openai.com/path",
      "openai.com/path.ts",
      "npm run test -- src/parse.ts",
      "status=200",
      "v1.2.3",
    ];
    const tokens: string[] = [
      "",
      "   ",
      "'",
      "''",
      '""dumm.md""',
      "'src/app.ts:12'",
      "FILE:///Users/test/project/src/app.tsx#L10-L20",
      "f\tile:///Users/test/project/src/app.tsx#L5",
      "file:12",
      "file:foo.ts",
      "C:/repo/src/app.tsx:12-20",
      "C:\\repo\\src\\app.tsx#L4",
      "/E:/demo/repo/docs/my%20file.md#L12",
      "%TEMP%\\debug.md",
      "tel:5550100",
      "mailto:test@example.com",
      "javascript:alert(1)",
      "https://example.com/src/app.ts#L42",
      "src/app.ts(12,4-20,8)",
      "src/app.ts lines 12-20",
      "src/app.ts#section-heading",
      "src//nested///file.ts",
      "src/app.ts/",
      "foo/",
      ".env",
      "~",
      "~/.paseo/plans/file-preview.md:12",
      "docs/report.md%3A12",
    ];
    while (tokens.length < count) {
      const b = rand();
      const dir = dirs[Math.floor(rand() * dirs.length)]!;
      const name = names[Math.floor(rand() * names.length)]!;
      const ext = exts[Math.floor(rand() * exts.length)]!;
      const line = 1 + Math.floor(rand() * 300);
      const lineEnd = line + 1 + Math.floor(rand() * 20);
      if (b < 0.3) {
        tokens.push(prose[Math.floor(rand() * prose.length)]!);
      } else if (b < 0.55) {
        const s = rand();
        if (s < 0.4) {
          tokens.push(`${dir}/${name}.${ext}`);
        } else if (s < 0.7) {
          tokens.push(`${dir}/${name}.${ext}:${line}`);
        } else if (s < 0.85) {
          tokens.push(`${dir}/${name}.${ext}#L${line}`);
        } else {
          tokens.push(`${dir}/${name}.${ext}(${line},2)`);
        }
      } else if (b < 0.7) {
        tokens.push(rand() < 0.6 ? `${name}.${ext}` : `${name}.${ext}:${line}`);
      } else if (b < 0.82) {
        tokens.push(`/Users/test/project/${dir}/${name}.${ext}${rand() < 0.5 ? `:${line}` : ""}`);
      } else if (b < 0.9) {
        tokens.push(`C:/repo/${dir}/${name}.${ext}${rand() < 0.5 ? `#L${line}-L${lineEnd}` : ""}`);
      } else if (b < 0.95) {
        tokens.push(`https://example.com/${dir}/${name}.${ext}#L${line}`);
      } else {
        tokens.push(`file:///Users/test/project/${dir}/${name}.${ext}#L${line}`);
      }
    }
    return tokens;
  }

  it("matches baseline across 2,000 mixed tokens and all parser option modes", () => {
    const tokens = buildMixedTokens(2_000);
    const optionModes: AssistantHrefParseOptions[] = [
      { workspaceRoot: "/Users/test/project" },
      { workspaceRoot: "/Users/test/project", explicitLink: true, decodeHref: true },
      { workspaceRoot: "E:\\demo\\repo", decodeHref: true },
      {},
    ];

    for (const token of tokens) {
      expect(parseFileProtocolUrl(token)).toEqual(refParseFileProtocolUrl(token));
      expect(parseInlinePathToken(token)).toEqual(refParseInlinePathToken(token));
    }

    for (const options of optionModes) {
      for (const token of tokens) {
        expect(classifyAssistantFileLink(token, options)).toEqual(
          refClassifyAssistantFileLink(token, options),
        );
        expect(parseAssistantFileLink(token, options)).toEqual(
          refParseAssistantFileLink(token, options),
        );
      }
    }
  });

  it("handles uppercase/mixed-case file: URLs and non-file protocols without throwing", () => {
    expect(parseFileProtocolUrl("FILE:///Users/test/project/src/app.tsx#L10")).toEqual({
      raw: "FILE:///Users/test/project/src/app.tsx#L10",
      path: "/Users/test/project/src/app.tsx",
      lineStart: 10,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("File:///C:/repo/src/app.ts#L2-L5")).toEqual({
      raw: "File:///C:/repo/src/app.ts#L2-L5",
      path: "C:/repo/src/app.ts",
      lineStart: 2,
      lineEnd: 5,
    });
    expect(parseFileProtocolUrl("file.ts:12")).toBeNull();
    expect(parseFileProtocolUrl("ftp://example.com/a.ts")).toBeNull();
    expect(isFileLookingAssistantToken("src/app.ts:12")).toBe(true);
    expect(isFileLookingAssistantToken("https://example.com/a.ts")).toBe(false);
  });
});
