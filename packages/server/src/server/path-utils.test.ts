import { homedir } from "node:os";
import { resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { expandUserPath, isSameOrDescendantFilterPath, resolvePathFromBase } from "./path-utils.js";

test("expandUserPath and resolvePathFromBase expand ~/ everywhere and ~\\ only on win32", () => {
  expect(expandUserPath("~/dev/paseo")).toBe(resolve(homedir(), "dev/paseo"));
  expect(expandUserPath("~\\dev\\paseo", { platform: "win32" })).toBe(
    resolve(homedir(), "dev/paseo"),
  );

  const workspaceRoot = resolve("/tmp/posix-workspace");
  expect(resolvePathFromBase(workspaceRoot, "~\\notes.txt", { platform: "linux" })).toBe(
    resolve(workspaceRoot, "~\\notes.txt"),
  );
  expect(resolvePathFromBase(workspaceRoot, "\\notes.txt", { platform: "linux" })).toBe(
    resolve(workspaceRoot, "\\notes.txt"),
  );
  expect(resolvePathFromBase(workspaceRoot, "~\\notes.txt", { platform: "win32" })).toBe(
    resolve(homedir(), "notes.txt"),
  );
});

test("isSameOrDescendantFilterPath matches Windows drive and UNC paths case-insensitively on POSIX hosts", () => {
  expect(isSameOrDescendantFilterPath("C:\\Dev", "c:\\dev\\repo")).toBe(true);
  expect(isSameOrDescendantFilterPath("C:\\Dev", "D:\\dev\\repo")).toBe(false);
  expect(isSameOrDescendantFilterPath("\\\\Server\\Share", "\\\\server\\share\\sub")).toBe(true);
  if (process.platform !== "win32") {
    expect(isSameOrDescendantFilterPath("/projects/repo", "/projects/repo\\archive")).toBe(false);
    expect(isSameOrDescendantFilterPath("/projects/repo", "/projects/repo/archive")).toBe(true);
  }
});

test("isSameOrDescendantFilterPath preserves POSIX case and separators on Windows hosts", () => {
  const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  try {
    expect(isSameOrDescendantFilterPath("/home/Alice/repo", "/home/alice/repo")).toBe(false);
    expect(isSameOrDescendantFilterPath("/home/Alice/repo", "/home/Alice/repo/sub")).toBe(true);
    expect(isSameOrDescendantFilterPath("/projects/repo", "/projects/repo\\archive")).toBe(false);
  } finally {
    platformSpy.mockRestore();
  }
});
