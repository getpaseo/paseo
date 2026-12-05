import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

import { paseoCliShimNames, resolvePaseoCliShim } from "./paseo-cli-path.js";

describe("paseo cli shim resolution", () => {
  test.skipIf(process.platform !== "win32")(
    "prefers paseo.exe over the legacy paseo.cmd on windows",
    () => {
      withBinDir(["paseo.exe", "paseo.cmd"], (binDir) => {
        expect(resolvePaseoCliShim(binDir)).toBe(join(binDir, "paseo.exe"));
      });
    },
  );

  test.skipIf(process.platform !== "win32")(
    "falls back to the legacy paseo.cmd when the exe is absent",
    () => {
      withBinDir(["paseo.cmd"], (binDir) => {
        expect(resolvePaseoCliShim(binDir)).toBe(join(binDir, "paseo.cmd"));
      });
    },
  );

  test.skipIf(process.platform !== "win32")("returns null when no shim exists", () => {
    withBinDir([], (binDir) => {
      expect(resolvePaseoCliShim(binDir)).toBeNull();
    });
  });

  test("considers only paseo outside windows", () => {
    expect(paseoCliShimNames("linux")).toEqual(["paseo"]);
    expect(paseoCliShimNames("darwin")).toEqual(["paseo"]);
    expect(paseoCliShimNames("win32")).toEqual(["paseo.exe", "paseo.cmd", "paseo"]);
  });
});

function withBinDir(files: string[], run: (binDir: string) => void): void {
  const binDir = mkdtempSync(join(tmpdir(), "paseo cli shim-"));
  try {
    for (const file of files) {
      writeFileSync(join(binDir, file), "x");
    }
    run(binDir);
  } finally {
    rmSync(binDir, { recursive: true, force: true });
  }
}
