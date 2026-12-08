import { mkdtempSync, mkdirSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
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
          "--allow-file-access-from-files",
          "--no-sandbox",
          projectPath,
        ],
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
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    onTestFinished(() => rmdirSync(projectPath));
    const argv = ["Paseo", ...buildArgs(projectPath)];

    expect(parseOpenProjectPathFromArgv({ argv, isDefaultApp: false })).toBeNull();
  });

  it("does not treat flags as project paths", () => {
    const projectPath = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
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
    const firstFolder = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    onTestFinished(() => rmdirSync(firstFolder));
    const secondFolder = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    onTestFinished(() => rmdirSync(secondFolder));

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", firstFolder, secondFolder],
        isDefaultApp: false,
      }),
    ).toBe(firstFolder);
  });

  it("keeps CLI help with repeated directory-valued --home options in CLI mode", () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-open-project-"));
    onTestFinished(() => rmdirSync(home));

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", "--home", home, "--home", home, "--help"],
        isDefaultApp: false,
      }),
    ).toBeNull();
  });
});
