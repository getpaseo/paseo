import { describe, expect, it } from "vitest";
import { findDesktopApp } from "./open.js";

describe("findDesktopApp (Windows)", () => {
  it("finds Paseo installed in Program Files", () => {
    const programFilesExe = "C:\\Program Files\\Paseo\\Paseo.exe";
    const found = findDesktopApp({
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        ProgramFiles: "C:\\Program Files",
      },
      exists: (candidate) => candidate === programFilesExe,
    });

    expect(found).toBe(programFilesExe);
  });

  it("checks per-user, ProgramFiles, a distinct ProgramW6432, and ProgramFiles(x86) in order", () => {
    const probed: string[] = [];
    const found = findDesktopApp({
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        ProgramFiles: "C:\\Program Files",
        ProgramW6432: "D:\\Program Files",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
      },
      exists: (candidate) => {
        probed.push(candidate);
        return false;
      },
    });

    expect(found).toBeNull();
    expect(probed).toEqual([
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Paseo\\Paseo.exe",
      "C:\\Program Files\\Paseo\\Paseo.exe",
      "D:\\Program Files\\Paseo\\Paseo.exe",
      "C:\\Program Files (x86)\\Paseo\\Paseo.exe",
    ]);
  });

  it("deduplicates case-only duplicate Windows roots", () => {
    const probed: string[] = [];
    findDesktopApp({
      platform: "win32",
      env: {
        ProgramFiles: "C:\\Program Files",
        ProgramW6432: "c:\\program files",
      },
      exists: (candidate) => {
        probed.push(candidate);
        return false;
      },
    });

    expect(probed).toEqual(["C:\\Program Files\\Paseo\\Paseo.exe"]);
  });

  it("still checks Program Files when LOCALAPPDATA is unset", () => {
    const programFilesExe = "C:\\Program Files\\Paseo\\Paseo.exe";
    const found = findDesktopApp({
      platform: "win32",
      env: {
        ProgramFiles: "C:\\Program Files",
      },
      exists: (candidate) => candidate === programFilesExe,
    });

    expect(found).toBe(programFilesExe);
  });

  it("prefers per-user install when both per-user and Program Files exist", () => {
    const perUserExe = "C:\\Users\\alice\\AppData\\Local\\Programs\\Paseo\\Paseo.exe";
    const programFilesExe = "C:\\Program Files\\Paseo\\Paseo.exe";
    const found = findDesktopApp({
      platform: "win32",
      env: {
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        ProgramFiles: "C:\\Program Files",
      },
      exists: (candidate) => candidate === perUserExe || candidate === programFilesExe,
    });

    expect(found).toBe(perUserExe);
  });
});
