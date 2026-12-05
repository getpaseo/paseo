import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  app: {
    isPackaged: true,
    getPath: vi.fn(),
  },
  log: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: mocks.app,
}));

vi.mock("electron-log/main", () => ({
  default: mocks.log,
}));

import { migrateLegacyWindowsCliIfNeeded } from "./install";
import { legacyWindowsCmdTrampoline } from "./windows-cli-install";

describe("legacy windows cli migration", () => {
  let root: string;
  let localBin: string;
  let bundledExe: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "paseo cli migrate-"));
    const appExe = join(root, "app", "Paseo.exe");
    bundledExe = join(root, "app", "resources", "bin", "paseo.exe");
    localBin = join(root, "home", ".local", "bin");
    mkdirSync(dirname(bundledExe), { recursive: true });
    mkdirSync(localBin, { recursive: true });
    writeFileSync(bundledExe, "stub-exe-bytes");
    vi.stubEnv("USERPROFILE", join(root, "home"));
    expect(homedir()).toBe(join(root, "home"));
    mocks.app.getPath.mockReturnValue(appExe);
    mocks.log.info.mockClear();
    mocks.log.warn.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== "win32")(
    "migrates a matching legacy cmd to the exe launcher",
    async () => {
      const legacyCmd = join(localBin, "paseo.cmd");
      writeFileSync(
        legacyCmd,
        legacyWindowsCmdTrampoline(join(dirname(bundledExe), "paseo.cmd")),
        "utf8",
      );

      await migrateLegacyWindowsCliIfNeeded();

      expect(readdirSync(localBin).sort()).toEqual(["paseo.exe", "paseo.target"]);
      expect(readFileSync(join(localBin, "paseo.exe"), "utf8")).toBe("stub-exe-bytes");
      expect(readFileSync(join(localBin, "paseo.target"), "utf8")).toBe(`${bundledExe}\r\n`);
      expect(mocks.log.warn).not.toHaveBeenCalled();
    },
  );

  it.skipIf(process.platform !== "win32")("leaves a third-party cmd untouched", async () => {
    const foreignCmd = join(localBin, "paseo.cmd");
    writeFileSync(foreignCmd, "@echo off\r\necho custom tool\r\n", "utf8");

    await migrateLegacyWindowsCliIfNeeded();

    expect(readdirSync(localBin)).toEqual(["paseo.cmd"]);
    expect(readFileSync(foreignCmd, "utf8")).toBe("@echo off\r\necho custom tool\r\n");
    expect(mocks.log.warn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")("leaves an existing exe untouched", async () => {
    const existingExe = join(localBin, "paseo.exe");
    writeFileSync(existingExe, "foreign-exe-bytes");

    await migrateLegacyWindowsCliIfNeeded();

    expect(readdirSync(localBin)).toEqual(["paseo.exe"]);
    expect(readFileSync(existingExe, "utf8")).toBe("foreign-exe-bytes");
    expect(mocks.log.warn).not.toHaveBeenCalled();
  });
});
