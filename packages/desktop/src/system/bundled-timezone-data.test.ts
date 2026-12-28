import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

// The desktop app formats times with the timezone data inside its bundled Electron,
// not the data on the user's machine. Electron 44.2.0 shipped tzdata 2025c, which
// still puts America/Vancouver on UTC-8 in winter and shows every time one hour early.
describe("Electron bundled timezone data", () => {
  it("puts America/Vancouver on UTC-7 in December 2026", () => {
    const electronBinary: unknown = require("electron");
    if (typeof electronBinary !== "string") {
      throw new Error("Expected require('electron') to return the Electron binary path");
    }

    const result = spawnSync(
      electronBinary,
      [
        "-e",
        "process.stdout.write(new Date('2026-12-08T19:00:00Z').toLocaleTimeString('en-US', { timeZone: 'America/Vancouver' }))",
      ],
      { encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
    );

    expect(result.stderr).toBe("");
    expect(result.stdout).toBe("12:00:00 PM");
  });
});
