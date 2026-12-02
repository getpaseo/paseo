import { describe, expect, it } from "vitest";
import {
  isUncPathWithinRoot,
  parseLocalImagePath,
  parseUncPath,
  relativeUncPath,
  stripLocalImageQueryAndFragment,
} from "./path-utils.js";

describe("parseLocalImagePath", () => {
  it("normalizes local drive paths and local drive file URIs", () => {
    expect(parseLocalImagePath("C:\\foo\\bar.png")).toEqual({
      kind: "drive",
      path: "C:/foo/bar.png",
    });
    expect(parseLocalImagePath("\\\\?\\C:\\foo\\bar.png")).toEqual({
      kind: "drive",
      path: "C:/foo/bar.png",
    });
    expect(parseLocalImagePath("file:///C:/foo/bar.png")).toEqual({
      kind: "drive",
      path: "C:/foo/bar.png",
    });
    expect(parseLocalImagePath("file:///tmp/chart.png?v=1#preview")).toEqual({
      kind: "posix",
      path: "/tmp/chart.png",
    });
    expect(parseLocalImagePath("file:///tmp/screenshot%231%3Fdraft.png?v=2#preview")).toEqual({
      kind: "posix",
      path: "/tmp/screenshot#1?draft.png",
    });
  });

  it("normalizes UNC paths and host-based file URIs", () => {
    const expected = {
      kind: "unc",
      host: "wsl.localhost",
      share: "Ubuntu",
      segments: ["home", "me", "proj", "shot.png"],
      canonical: "\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png",
    };

    expect(parseLocalImagePath("\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png")).toEqual(
      expected,
    );
    expect(parseLocalImagePath("//wsl.localhost/Ubuntu/home/me/proj/shot.png")).toEqual(expected);
    expect(
      parseLocalImagePath("\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png"),
    ).toEqual(expected);
    expect(parseLocalImagePath("file://wsl.localhost/Ubuntu/home/me/proj/shot.png")).toEqual(
      expected,
    );
    expect(parseLocalImagePath("file:////wsl.localhost/Ubuntu/home/me/proj/shot.png")).toEqual(
      expected,
    );
    expect(
      parseLocalImagePath("file:///\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\shot.png"),
    ).toEqual(expected);
  });

  it.each([
    "\\\\.\\pipe\\foo",
    "//./pipe/foo",
    "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\x.png",
    "\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}",
    "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\x.png",
    "file://./pipe/foo",
    "file:///\\\\.\\pipe\\foo",
    "file:///\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\x.png",
    "file://host",
    "file:/tmp/x.png",
    "\\\\host\\share\\..\\outside.png",
  ])("rejects Win32 device paths, malformed file URIs, and share-escaping UNC (%s)", (source) => {
    expect(parseLocalImagePath(source)).toBeNull();
  });
});

describe("isUncPathWithinRoot", () => {
  const uncRoot = "\\\\wsl.localhost\\Ubuntu\\home\\me\\proj";

  it("matches UNC paths inside the workspace root across slash and prefix forms", () => {
    const inside = parseUncPath("//WSL.LOCALHOST/ubuntu/home/me/proj/sub/../shot.png");
    expect(inside).not.toBeNull();
    expect(isUncPathWithinRoot(inside!, uncRoot)).toBe(true);
    expect(isUncPathWithinRoot(inside!, "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\proj")).toBe(
      true,
    );
    expect(relativeUncPath(inside!, "\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\proj")).toBe(
      "shot.png",
    );
  });

  it("rejects UNC paths outside the workspace root or on non-UNC roots", () => {
    const sibling = parseUncPath("\\\\wsl.localhost\\Ubuntu\\home\\me\\proj2\\shot.png")!;
    const escaped = parseUncPath("\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\..\\other\\shot.png")!;
    const otherShare = parseUncPath("\\\\other\\share\\shot.png")!;

    expect(isUncPathWithinRoot(sibling, uncRoot)).toBe(false);
    expect(isUncPathWithinRoot(escaped, uncRoot)).toBe(false);
    expect(isUncPathWithinRoot(otherShare, uncRoot)).toBe(false);
    expect(isUncPathWithinRoot(sibling, "C:/repo")).toBe(false);
    expect(isUncPathWithinRoot(sibling, "/repo")).toBe(false);
    expect(isUncPathWithinRoot(sibling, undefined)).toBe(false);
  });
});

describe("stripLocalImageQueryAndFragment", () => {
  it("preserves extended-length Win32 prefixes while stripping URL suffixes", () => {
    expect(stripLocalImageQueryAndFragment("\\\\?\\C:\\foo\\bar.png?v=2#top")).toBe(
      "\\\\?\\C:\\foo\\bar.png",
    );
    expect(stripLocalImageQueryAndFragment("\\\\?\\UNC\\host\\share\\bar.png?v=2#top")).toBe(
      "\\\\?\\UNC\\host\\share\\bar.png",
    );
    expect(stripLocalImageQueryAndFragment("./hero%23draft%3Fv.png?v=2#preview")).toBe(
      "./hero%23draft%3Fv.png",
    );
  });
});
