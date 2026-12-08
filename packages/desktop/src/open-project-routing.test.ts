import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { parseOpenProjectPathFromArgv } from "./open-project-routing";

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("open-project-routing", () => {
  it("returns a bare absolute path argument", () => {
    const projectPath = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", projectPath],
        isDefaultApp: false,
      }),
    ).toBe(projectPath);
  });

  it("finds a bare absolute path even when Chromium noise args appear first", () => {
    const projectPath = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: [
          "/Applications/Paseo.app/Contents/MacOS/Paseo",
          "--allow-file-access-from-files",
          "--no-sandbox",
          projectPath,
        ],
        isDefaultApp: false,
      }),
    ).toBe(projectPath);
  });

  it("returns the path from an explicit --open-project flag for backward compatibility", () => {
    const projectPath = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", "--open-project", projectPath],
        isDefaultApp: false,
      }),
    ).toBe(projectPath);
  });

  const createArgs = ["workspace", "create", "--isolation", "local", "--path"];
  it.each([
    { order: "command first", buildArgs: (directory: string) => [...createArgs, directory] },
    {
      order: "home first",
      buildArgs: (directory: string) => ["--home", directory, ...createArgs, directory],
    },
  ])("keeps workspace create with an existing --path in CLI mode ($order)", ({ buildArgs }) => {
    const projectPath = createTempDir();
    const argv = ["Paseo", ...buildArgs(projectPath)];

    expect(parseOpenProjectPathFromArgv({ argv, isDefaultApp: false })).toBeNull();
  });

  it("does not treat flags as project paths", () => {
    const projectPath = createTempDir();
    const flagLikeDirectory = path.join(projectPath, "--version");
    mkdirSync(flagLikeDirectory);

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", "--version", flagLikeDirectory],
        isDefaultApp: false,
      }),
    ).toBe(flagLikeDirectory);

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", "--version"],
        isDefaultApp: false,
      }),
    ).toBeNull();
  });

  it("opens the first folder when multiple folders are dropped onto the executable", () => {
    const firstFolder = createTempDir();
    const secondFolder = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", firstFolder, secondFolder],
        isDefaultApp: false,
      }),
    ).toBe(firstFolder);
  });

  it("keeps CLI help with repeated directory-valued --home options in CLI mode", () => {
    const home = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", "--home", home, "--home", home, "--help"],
        isDefaultApp: false,
      }),
    ).toBeNull();
  });
});
