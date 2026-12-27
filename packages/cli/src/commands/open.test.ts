import { describe, expect, it } from "vitest";
import { findDesktopApp, getWindowsDesktopAppCandidates } from "./open.js";

describe("getWindowsDesktopAppCandidates", () => {
  it("checks per-user and all-users install locations without duplicates", () => {
    const candidates = getWindowsDesktopAppCandidates({
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      ProgramFiles: "C:\\Program Files",
      ProgramW6432: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
    });

    expect(candidates).toEqual([
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Paseo\\Paseo.exe",
      "C:\\Program Files\\Paseo\\Paseo.exe",
      "C:\\Program Files (x86)\\Paseo\\Paseo.exe",
    ]);
  });

  it("still returns Program Files candidates when LOCALAPPDATA is unset", () => {
    const candidates = getWindowsDesktopAppCandidates({
      ProgramFiles: "C:\\Program Files",
    });

    expect(candidates).toEqual(["C:\\Program Files\\Paseo\\Paseo.exe"]);
  });
});

describe("findDesktopApp", () => {
  it("finds Paseo installed in Program Files on Windows", () => {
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

  it("prefers per-user install when both exist on Windows", () => {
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
