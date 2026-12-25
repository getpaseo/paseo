import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { classifyInvocation, isExistingDirectory, isPathLikeArg } from "./classify.js";

function createTempDir(parent = tmpdir()): string {
  const dir = mkdtempSync(path.join(parent, "paseo-classify-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createChildDir(parent: string, name: string): string {
  const dir = path.join(parent, name);
  mkdirSync(dir);
  return dir;
}

function createFile(parent: string): string {
  const file = path.join(parent, "readme.txt");
  writeFileSync(file, "probe");
  return file;
}

function classify(argv: string[], cwd = process.cwd()) {
  return classifyInvocation({ argv, cwd });
}

function classifyFromLauncher(argv: string[], cwd = process.cwd()) {
  return classifyInvocation({ argv, cwd, allowUnknownSwitches: true });
}

function openProject(resolvedPath: string) {
  return { kind: "open-project", resolvedPath };
}

describe("opening a project", () => {
  it.each([".", "..", "./child", "child"])("resolves %s against the working directory", (arg) => {
    const root = createTempDir();
    const child = createChildDir(root, "child");
    const cwd = arg === ".." ? child : root;

    expect(classify([arg], cwd)).toEqual(openProject(path.resolve(cwd, arg)));
  });

  it("expands a home-relative path", () => {
    const project = createTempDir(homedir());

    expect(classify([`~/${path.basename(project)}`])).toEqual(openProject(project));
  });

  it.each(["--open-project", "bare"])("accepts an absolute folder (%s)", (form) => {
    const project = createTempDir();
    const argv = form === "bare" ? [project] : [form, project];

    expect(classify(argv)).toEqual(openProject(project));
  });

  it("takes the folder named by --open-project, ignoring trailing args", () => {
    const project = createTempDir();

    expect(classify(["--open-project", project, "extra"])).toEqual(openProject(project));
  });

  it("opens the first of several dropped folders", () => {
    const first = createTempDir();

    expect(classify([first, createTempDir()])).toEqual(openProject(first));
  });

  it("opens the folder when a file is dropped along with it", () => {
    const folder = createTempDir();
    const file = createFile(createTempDir());

    expect(classify([file, folder])).toEqual(openProject(folder));
    expect(classify([folder, file])).toEqual(openProject(folder));
  });
});

describe("paseo:// links", () => {
  const link = "paseo://h/server-1/agent/agent-2";

  it("navigates to a link passed on its own", () => {
    expect(classify([link])).toEqual({
      kind: "internal-link",
      target: { kind: "agent", serverId: "server-1", agentId: "agent-2" },
    });
  });

  it("leaves a link that is a CLI argument to the CLI", () => {
    const argv = ["send", "agent-1", link];

    expect(classify(argv)).toEqual({ kind: "cli", argv });
  });

  it("leaves a link embedded in a flag value to the CLI", () => {
    const project = createTempDir();

    expect(classify([`--title=${link}`, project])).toEqual({
      kind: "cli",
      argv: [`--title=${link}`, project],
    });
    expect(classify(["workspace", "create", `--title=${link}`, "--path", project])).toEqual({
      kind: "cli",
      argv: ["workspace", "create", `--title=${link}`, "--path", project],
    });
  });

  it("leaves a link that is not navigable to the CLI", () => {
    const argv = ["paseo://pair#offer=secret"];

    expect(classify(argv)).toEqual({ kind: "cli", argv });
  });
});

describe("CLI invocations", () => {
  it.each([
    [["run", "--", "--disable-gpu"]],
    [["--", "--disable-gpu"]],
    [["--host", "--disable-gpu"]],
    [["--open-project", "--disable-gpu"]],
  ])("hands %j to the CLI unchanged", (argv) => {
    expect(classify(argv)).toEqual({ kind: "cli", argv });
    expect(classifyFromLauncher(argv)).toEqual({ kind: "cli", argv });
  });

  it.each([
    ["workspace create", (dir: string) => ["workspace", "create", "--path", dir]],
    ["root options first", (dir: string) => ["--home", dir, "--json", "workspace", "create", dir]],
    ["--home with --help", (dir: string) => ["--home", dir, "--help"]],
    ["--home alone", (dir: string) => ["--home", dir]],
    ["combined short flags before a folder", (dir: string) => ["-qh", dir]],
    ["combined short flags before dot", () => ["-qh", "."]],
    ["an unknown flag before a folder", (dir: string) => ["--typo", dir]],
    ["an unknown flag before dot", () => ["--typo", "."]],
    ["a flag sharing the --no-sandbox prefix before dot", () => ["--no-sandbox-typo", "."]],
    ["a flag sharing the --disable-gpu prefix before dot", () => ["--disable-gpu-typo", "."]],
    ["an empty argument", () => [""]],
    ["an empty argument before a folder", (dir: string) => ["", dir]],
    ["--version before a folder", (dir: string) => ["--version", dir]],
    ["--help after a folder", (dir: string) => [dir, "--help"]],
    ["help", (dir: string) => ["help", dir]],
    ["a mistyped command", (dir: string) => ["worksapce", "create", "--path", dir]],
    ["--open-project without a folder", () => ["--open-project"]],
  ])("keeps %s in CLI mode", (_label, buildArgv) => {
    const argv = buildArgv(createTempDir());

    expect(classify(argv)).toEqual({ kind: "cli", argv });
  });

  it.each(["status", "help"])("prefers %s over a folder with the same name", (command) => {
    const root = createTempDir();
    createChildDir(root, command);

    expect(classify([command], root)).toEqual({ kind: "cli", argv: [command] });
  });

  it("does not open a file", () => {
    const argv = [createFile(createTempDir())];

    expect(classify(argv)).toEqual({ kind: "cli", argv });
  });
});

describe("launchers that add switches Paseo does not know", () => {
  it.each([
    ["before a folder", (dir: string) => ["--disable-dev-shm-usage", dir]],
    ["after a folder", (dir: string) => [dir, "--disable-dev-shm-usage"]],
    ["before --open-project", (dir: string) => ["--foo=1", "--open-project", dir]],
    ["before a terminated folder", (dir: string) => ["--foo", "--", dir]],
  ])("opens the project %s", (_label, buildArgv) => {
    const project = createTempDir();

    expect(classifyFromLauncher(buildArgv(project))).toEqual(openProject(project));
  });

  it("navigates to a link", () => {
    expect(classifyFromLauncher(["--foo", "paseo://settings/general"])).toEqual({
      kind: "internal-link",
      target: { kind: "route", route: "/settings/general" },
    });
  });

  it.each([
    ["a relative folder", () => ["--typo", "."]],
    ["no target", () => ["--typo"]],
    ["several folders", (dir: string) => ["--typo", dir, dir]],
    ["a command", (dir: string) => ["--typo", "workspace", "create", "--path", dir]],
    ["the value of --home", (dir: string) => ["--home", dir]],
    ["a folder after --help", (dir: string) => ["--help", dir]],
    ["a folder after a CLI root flag", (dir: string) => ["--json", dir]],
    ["a folder after --format=json", (dir: string) => ["--format=json", dir]],
    ["a folder after combined short flags", (dir: string) => ["-qh", dir]],
  ])("keeps %s in CLI mode", (_label, buildArgv) => {
    const argv = buildArgv(createTempDir());

    expect(classifyFromLauncher(argv)).toEqual({ kind: "cli", argv });
  });
});

describe("path helpers", () => {
  it("detects path-like prefixes", () => {
    expect(isPathLikeArg(".")).toBe(true);
    expect(isPathLikeArg("..")).toBe(true);
    expect(isPathLikeArg("./project")).toBe(true);
    expect(isPathLikeArg("../project")).toBe(true);
    expect(isPathLikeArg("/tmp/project")).toBe(true);
    expect(isPathLikeArg("~")).toBe(true);
    expect(isPathLikeArg("~/project")).toBe(true);
    expect(isPathLikeArg("C:\\project")).toBe(true);
    expect(isPathLikeArg("status")).toBe(false);
  });

  it("detects existing directories relative to cwd", () => {
    const root = createTempDir();
    createChildDir(root, "project");

    expect(isExistingDirectory({ pathArg: "project", cwd: root })).toBe(true);
    expect(isExistingDirectory({ pathArg: "missing", cwd: root })).toBe(false);
    expect(isExistingDirectory({ pathArg: "", cwd: root })).toBe(false);
  });
});
