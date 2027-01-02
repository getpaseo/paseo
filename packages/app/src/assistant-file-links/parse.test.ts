import { describe, expect, it } from "vitest";
import { resolveFilePreviewReadTarget } from "@/file-explorer/preview-target";
import { resolveWorkspaceFilePaths } from "@/workspace/file-open";
import {
  classifyAssistantFileLink,
  normalizeInlinePathTarget,
  parseAssistantFileLink,
  parseFileProtocolUrl,
  parseInlinePathToken,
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
    expect(parseFileProtocolUrl("file:///C:/src/Test.java#L11")).toEqual({
      raw: "file:///C:/src/Test.java#L11",
      path: "C:/src/Test.java",
      lineStart: 11,
      lineEnd: undefined,
    });
  });

  it("parses colon line and line-column suffixes on Windows, POSIX, and UNC file URLs", () => {
    expect(parseFileProtocolUrl("file:///C:/src/Test.java:11")).toEqual({
      raw: "file:///C:/src/Test.java:11",
      path: "C:/src/Test.java",
      lineStart: 11,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///C:/src/Test.java:11:5")).toEqual({
      raw: "file:///C:/src/Test.java:11:5",
      path: "C:/src/Test.java",
      lineStart: 11,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///C:/src/Test.java:11-20")).toEqual({
      raw: "file:///C:/src/Test.java:11-20",
      path: "C:/src/Test.java",
      lineStart: 11,
      lineEnd: 20,
    });
    expect(parseFileProtocolUrl("file:///C:/src/Test.java:11:5-20:8")).toEqual({
      raw: "file:///C:/src/Test.java:11:5-20:8",
      path: "C:/src/Test.java",
      lineStart: 11,
      lineEnd: 20,
    });
    expect(parseFileProtocolUrl("file:///C:/path/to/my%20file.java:11:5")).toEqual({
      raw: "file:///C:/path/to/my%20file.java:11:5",
      path: "C:/path/to/my file.java",
      lineStart: 11,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///C%3A/src/Test.java:11")).toEqual({
      raw: "file:///C%3A/src/Test.java:11",
      path: "C:/src/Test.java",
      lineStart: 11,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/file.ts:10:2")).toEqual({
      raw: "file:///Users/a/file.ts:10:2",
      path: "/Users/a/file.ts",
      lineStart: 10,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file://server/share/file.ts:10")).toEqual({
      raw: "file://server/share/file.ts:10",
      path: "/share/file.ts",
      lineStart: 10,
      lineEnd: undefined,
    });
  });

  it("preserves Windows drive colons and literal colons in POSIX filenames", () => {
    expect(parseFileProtocolUrl("file:///C:/11")).toEqual({
      raw: "file:///C:/11",
      path: "C:/11",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///C:/")).toEqual({
      raw: "file:///C:/",
      path: "C:/",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///C:/:11")).toEqual({
      raw: "file:///C:/:11",
      path: "C:/:11",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/foo:bar.ts")).toEqual({
      raw: "file:///Users/a/foo:bar.ts",
      path: "/Users/a/foo:bar.ts",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/2026-01-01T12:30:00.log")).toEqual({
      raw: "file:///Users/a/2026-01-01T12:30:00.log",
      path: "/Users/a/2026-01-01T12:30:00.log",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/dir:12/file.ts")).toEqual({
      raw: "file:///Users/a/dir:12/file.ts",
      path: "/Users/a/dir:12/file.ts",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/foo%3A12")).toEqual({
      raw: "file:///Users/a/foo%3A12",
      path: "/Users/a/foo:12",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/foo%3A12:5")).toEqual({
      raw: "file:///Users/a/foo%3A12:5",
      path: "/Users/a/foo:12",
      lineStart: 5,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/foo:12#L5")).toEqual({
      raw: "file:///Users/a/foo:12#L5",
      path: "/Users/a/foo:12",
      lineStart: 5,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/:10")).toEqual({
      raw: "file:///Users/a/:10",
      path: "/Users/a/:10",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/foo:12#section")).toEqual({
      raw: "file:///Users/a/foo:12#section",
      path: "/Users/a/foo:12",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/foo:0")).toEqual({
      raw: "file:///Users/a/foo:0",
      path: "/Users/a/foo:0",
      lineStart: undefined,
      lineEnd: undefined,
    });
    expect(parseFileProtocolUrl("file:///Users/a/foo:20-10")).toEqual({
      raw: "file:///Users/a/foo:20-10",
      path: "/Users/a/foo:20-10",
      lineStart: undefined,
      lineEnd: undefined,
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
    ["file:///E:/demo/repo/src/Test.java:11", "E:/demo/repo/src/Test.java", 11],
    ["file:///E:/demo/repo/src/Test.java:11:5", "E:/demo/repo/src/Test.java", 11],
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
