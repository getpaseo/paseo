import { describe, expect, it } from "vitest";

import { resolveAssistantImageSource } from "./assistant-image-source";

describe("resolveAssistantImageSource", () => {
  it("passes through direct image URIs", () => {
    expect(resolveAssistantImageSource({ source: "https://example.com/image.png" })).toEqual({
      kind: "direct",
      uri: "https://example.com/image.png",
    });
    expect(resolveAssistantImageSource({ source: "http://example.com/image.png" })).toEqual({
      kind: "direct",
      uri: "http://example.com/image.png",
    });
    expect(resolveAssistantImageSource({ source: "data:image/png;base64,abc" })).toEqual({
      kind: "direct",
      uri: "data:image/png;base64,abc",
    });
    expect(resolveAssistantImageSource({ source: "blob:https://example.com/123" })).toEqual({
      kind: "direct",
      uri: "blob:https://example.com/123",
    });
  });

  it("uses the workspace root for relative paths", () => {
    expect(
      resolveAssistantImageSource({
        source: "screenshots/output.png",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "file_rpc",
      cwd: "/Users/test/project",
      path: "screenshots/output.png",
    });
  });

  it("uses the workspace root for absolute paths inside the workspace", () => {
    expect(
      resolveAssistantImageSource({
        source: "/Users/test/project/screenshots/output.png",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "file_rpc",
      cwd: "/Users/test/project",
      path: "/Users/test/project/screenshots/output.png",
    });
  });

  it("falls back to filesystem root for absolute paths outside the workspace", () => {
    expect(
      resolveAssistantImageSource({
        source: "/tmp/paseo-codex-screenshot.png",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "file_rpc",
      cwd: "/",
      path: "/tmp/paseo-codex-screenshot.png",
    });
  });

  it("uses the same home-root target as file previews for tilde paths", () => {
    expect(
      resolveAssistantImageSource({
        source: "~/.paseo/screenshots/output.png",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "file_rpc",
      cwd: "~",
      path: "~/.paseo/screenshots/output.png",
    });
  });

  it("normalizes file URIs into file RPC requests", () => {
    expect(
      resolveAssistantImageSource({
        source: "file:///tmp/paseo-codex-screenshot.png",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      kind: "file_rpc",
      cwd: "/",
      path: "/tmp/paseo-codex-screenshot.png",
    });
  });

  it("normalizes markdown-encoded Windows paths into file RPC requests", () => {
    expect(
      resolveAssistantImageSource({
        source: "C:%5CUsers%5Chanse%5CAppData%5CLocal%5CTemp%5Cpaseo-attachments%5Cimage.png",
        workspaceRoot: "C:/Users/hanse/eatingkat",
      }),
    ).toEqual({
      kind: "file_rpc",
      cwd: "C:/",
      path: "C:/Users/hanse/AppData/Local/Temp/paseo-attachments/image.png",
    });
  });

  it("falls back to the drive root for Windows absolute paths", () => {
    expect(
      resolveAssistantImageSource({
        source: "C:/Users/test/Desktop/screenshot.png",
        workspaceRoot: "D:/repo",
      }),
    ).toEqual({
      kind: "file_rpc",
      cwd: "C:/",
      path: "C:/Users/test/Desktop/screenshot.png",
    });
  });

  it.each([
    ["backslash drive path", "C:\\foo\\bar.png"],
    ["extended-length local drive path", "\\\\?\\C:\\foo\\bar.png"],
    ["local Windows drive file URI", "file:///C:/foo/bar.png"],
  ])("resolves %s to a local drive read target", (_label, source) => {
    expect(resolveAssistantImageSource({ source, workspaceRoot: "D:/repo" })).toEqual({
      kind: "file_rpc",
      cwd: "C:/",
      path: "C:/foo/bar.png",
    });
  });

  it.each([
    ["UNC backslash path", "\\\\host\\share\\x.png"],
    ["UNC forward-slash path", "//host/share/x.png"],
    ["UNC mixed-slash path", "/\\host\\share\\x.png"],
    ["UNC reversed mixed-slash path", "\\/host/share/x.png"],
    ["extended UNC path", "\\\\?\\UNC\\host\\share\\x.png"],
    ["remote file URI", "file://host/share/x.png"],
    ["uppercase remote file URI", "FILE://host/share/x.png"],
    ["quad-slash file URI", "file:////host/share/x.png"],
    ["backslash UNC in file URI", "file:///\\\\host\\share\\x.png"],
    ["percent-encoded UNC in file URI", "file:///%5C%5Chost%5Cshare%5Cx.png"],
    ["Win32 device pipe path", "\\\\.\\pipe\\foo"],
    ["Win32 forward-slash device pipe path", "//./pipe/foo"],
    ["Win32 volume device path", "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\x.png"],
    ["Win32 bare volume device path", "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}"],
    ["Win32 globalroot device path", "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x.png"],
  ])("rejects %s (%s)", (_label, source) => {
    expect(resolveAssistantImageSource({ source, workspaceRoot: "C:/repo" })).toBeNull();
    expect(resolveAssistantImageSource({ source, workspaceRoot: "/repo" })).toBeNull();
    expect(resolveAssistantImageSource({ source })).toBeNull();
  });
});
