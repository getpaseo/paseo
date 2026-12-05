import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseOpenProjectPathFromArgv } from "./open-project-routing";

describe("open-project-routing", () => {
  it("returns a bare absolute path argument", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", projectPath],
        isDefaultApp: false,
      }),
    ).toBe(projectPath);
  });

  it("finds a bare absolute path even when Chromium noise args appear first", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));

    expect(
      parseOpenProjectPathFromArgv({
        argv: [
          "/Applications/Paseo.app/Contents/MacOS/Paseo",
          "--disable-gpu",
          "--ozone-platform=x11",
          "--allow-file-access-from-files",
          "--no-sandbox",
          projectPath,
        ],
        isDefaultApp: false,
      }),
    ).toBe(projectPath);
  });

  it("leaves an existing daemon home directory in the CLI arguments", () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-daemon-home-"));
    try {
      expect(
        parseOpenProjectPathFromArgv({
          argv: ["/usr/bin/Paseo", "--no-sandbox", "daemon", "start", "--home", home],
          isDefaultApp: false,
        }),
      ).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves a path after a CLI flag in the CLI arguments", () => {
    expect(
      parseOpenProjectPathFromArgv({
        argv: ["/usr/bin/Paseo", "--version", tmpdir()],
        isDefaultApp: false,
      }),
    ).toBeNull();
  });

  it.each([{ selector: [] }, { selector: ["--open-project"] }])(
    "opens a project after the Electron display scale switch with selector $selector",
    ({ selector }) => {
      const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
      try {
        expect(
          parseOpenProjectPathFromArgv({
            argv: ["/usr/bin/Paseo", "--force-device-scale-factor=1.5", ...selector, projectPath],
            isDefaultApp: false,
          }),
        ).toBe(projectPath);
      } finally {
        rmSync(projectPath, { recursive: true, force: true });
      }
    },
  );

  it("returns the path from an explicit --open-project flag for backward compatibility", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));

    expect(
      parseOpenProjectPathFromArgv({
        argv: [
          "/Applications/Paseo.app/Contents/MacOS/Paseo",
          "--disable-gpu",
          "--open-project",
          projectPath,
        ],
        isDefaultApp: false,
      }),
    ).toBe(projectPath);
  });
});
