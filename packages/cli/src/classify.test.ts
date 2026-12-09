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

  it("takes the folder named by --open-project, ignoring launch switches and trailing args", () => {
    const project = createTempDir();

    expect(classify(["--disable-gpu", "--open-project", project, "extra"])).toEqual(
      openProject(project),
    );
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

  it("ignores launch switches added by Electron and the OS", () => {
    const project = createTempDir();
    const argv = [
      "-psn_0_12345",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-gpu-sandbox",
      "--disable-software-rasterizer",
      "--ignore-gpu-blocklist",
      "--class=Paseo",
      "--remote-debugging-port=9233",
      "--ozone-platform=wayland",
      "--use-gl=angle",
      "--enable-features=UseOzonePlatform",
      "--disable-features=HardwareMediaKeyHandling",
      project,
    ];

    expect(classify(argv)).toEqual(openProject(project));
  });
});

describe("paseo:// links", () => {
  const link = "paseo://h/server-1/agent/agent-2";

  it("navigates to a link passed on its own", () => {
    expect(classify(["--no-sandbox", link])).toEqual({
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
  it("strips launch switches from the arguments handed to the CLI", () => {
    expect(classify(["--no-sandbox", "--class=Paseo", "daemon", "status"])).toEqual({
      kind: "cli",
      argv: ["daemon", "status"],
    });
    expect(classify(["--no-sandbox"])).toEqual({ kind: "cli", argv: [] });
  });

  it("preserves launcher-switch-shaped literals after --, commands, or value options", () => {
    expect(classify(["run", "--", "--disable-gpu"])).toEqual({
      kind: "cli",
      argv: ["run", "--", "--disable-gpu"],
    });
    expect(classify(["--no-sandbox", "run", "--", "--disable-gpu"])).toEqual({
      kind: "cli",
      argv: ["run", "--", "--disable-gpu"],
    });
    expect(classify(["run", "--", "--no-sandbox"])).toEqual({
      kind: "cli",
      argv: ["run", "--", "--no-sandbox"],
    });
    expect(classify(["--", "--disable-gpu"])).toEqual({
      kind: "cli",
      argv: ["--", "--disable-gpu"],
    });
    expect(classify(["--host", "--disable-gpu"])).toEqual({
      kind: "cli",
      argv: ["--host", "--disable-gpu"],
    });
    expect(classify(["--open-project", "--disable-gpu"])).toEqual({
      kind: "cli",
      argv: ["--open-project", "--disable-gpu"],
    });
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

  it("prefers a command over a folder with the same name", () => {
    const root = createTempDir();
    createChildDir(root, "status");

    expect(classify(["status"], root)).toEqual({ kind: "cli", argv: ["status"] });
  });

  it("does not open a file", () => {
    const argv = [createFile(createTempDir())];

    expect(classify(argv)).toEqual({ kind: "cli", argv });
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
