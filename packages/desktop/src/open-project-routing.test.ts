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

  it("opens a project after a switch the launcher does not know about", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    try {
      for (const selector of [[], ["--open-project"]]) {
        expect(
          parseOpenProjectPathFromArgv({
            argv: ["/usr/bin/Paseo", "--disable-dev-shm-usage", ...selector, projectPath],
            isDefaultApp: false,
          }),
        ).toBe(projectPath);
      }
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  it("leaves a directory followed by more arguments or placed after a command in the CLI", () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-daemon-home-"));
    try {
      expect(
        parseOpenProjectPathFromArgv({
          argv: ["/usr/bin/Paseo", "--home", home, "daemon", "start"],
          isDefaultApp: false,
        }),
      ).toBeNull();
      expect(
        parseOpenProjectPathFromArgv({
          argv: ["/usr/bin/Paseo", home, "daemon"],
          isDefaultApp: false,
        }),
      ).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("opens a project from the development app after switches around its entrypoint", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    try {
      expect(
        parseOpenProjectPathFromArgv({
          argv: [
            "/usr/bin/electron",
            "--inspect=0",
            "/checkout/packages/desktop",
            "--foo",
            projectPath,
          ],
          isDefaultApp: true,
        }),
      ).toBe(projectPath);
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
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

  it("opens a project when launch-only switches follow the selector", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    try {
      for (const selector of [[], ["--open-project"]]) {
        expect(
          parseOpenProjectPathFromArgv({
            argv: ["/usr/bin/Paseo", ...selector, projectPath, "--no-sandbox"],
            isDefaultApp: false,
          }),
        ).toBe(projectPath);
      }
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  it("ignores the NSIS --updated flag during GUI relaunch", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    try {
      expect(
        parseOpenProjectPathFromArgv({
          argv: ["C:\\Users\\user\\AppData\\Local\\Programs\\Paseo\\Paseo.exe", "--updated"],
          isDefaultApp: false,
        }),
      ).toBeNull();
      expect(
        parseOpenProjectPathFromArgv({
          argv: ["/usr/bin/Paseo", "--updated", projectPath],
          isDefaultApp: false,
        }),
      ).toBe(projectPath);
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });
});
