import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["/Applications/Paseo.app/Contents/MacOS/Paseo", projectPath, "--no-sandbox"],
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
    {
      order: "leading --no-sandbox",
      buildArgs: (directory: string) => ["--no-sandbox", ...createArgs, directory],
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

  it("opens the first folder on cold multi-folder drops with leading switches", () => {
    const firstFolder = createTempDir();
    const secondFolder = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", "--no-sandbox", firstFolder, secondFolder],
        isDefaultApp: false,
      }),
    ).toBe(firstFolder);
  });

  it("opens the first folder on warm second-instance multi-folder drops with Chromium switches", () => {
    const firstFolder = createTempDir();
    const secondFolder = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: [
          "C:\\Program Files\\Paseo\\Paseo.exe",
          "--allow-file-access-from-files",
          "--secure-schemes=paseo",
          "--fetch-schemes=paseo",
          "--standard-schemes=paseo",
          firstFolder,
          secondFolder,
        ],
        isDefaultApp: false,
      }),
    ).toBe(firstFolder);
  });

  it.each([
    { order: "file before folder", build: (file: string, folder: string) => [file, folder] },
    { order: "folder before file", build: (file: string, folder: string) => [folder, file] },
  ])("opens the folder on mixed folder and file drops ($order)", ({ build }) => {
    const parent = createTempDir();
    const filePath = path.join(parent, "readme.txt");
    writeFileSync(filePath, "probe");
    const folderPath = createTempDir();

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", ...build(filePath, folderPath)],
        isDefaultApp: false,
      }),
    ).toBe(folderPath);

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", "--no-sandbox", ...build(filePath, folderPath)],
        isDefaultApp: false,
      }),
    ).toBe(folderPath);

    expect(
      parseOpenProjectPathFromArgv({
        argv: [
          "Paseo.exe",
          "--allow-file-access-from-files",
          "--secure-schemes=paseo",
          "--fetch-schemes=paseo",
          "--standard-schemes=paseo",
          ...build(filePath, folderPath),
        ],
        isDefaultApp: false,
      }),
    ).toBe(folderPath);
  });

  it("returns null when only a file is dropped", () => {
    const parent = createTempDir();
    const filePath = path.join(parent, "readme.txt");
    writeFileSync(filePath, "probe");

    expect(
      parseOpenProjectPathFromArgv({
        argv: ["Paseo.exe", filePath],
        isDefaultApp: false,
      }),
    ).toBeNull();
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
