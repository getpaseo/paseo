import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPlatform } from "../test-utils/platform.js";
import { resolveNodePtyRuntimePackage } from "./pty/runtime-package/index.js";
import {
  prepareTerminalWorkerRuntime,
  pruneTerminalWorkerRuntimes,
  resolveTerminalWorkerEntry,
  TerminalWorkerRuntimeError,
} from "./terminal-worker-runtime.js";
import {
  terminalWorkerDirectory,
  writeTerminalWorkerRecord,
  type TerminalWorkerRecord,
} from "./terminal-worker-record.js";
import { makeTerminalWorkerSources } from "./test-utils/terminal-worker-sources.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

function makeSources(bundleSource?: string, ghosttyVtWasm?: string, nodePtyPackageJson?: string) {
  return makeTerminalWorkerSources({ makeDir, bundleSource, ghosttyVtWasm, nodePtyPackageJson });
}

function recordNaming(runtime: string | null, pid = 4242): TerminalWorkerRecord {
  return {
    recordId: `record-${pid}`,
    pid,
    bootId: null,
    createdAt: new Date().toISOString(),
    identity: { startedAt: "Thu Jan  1 00:00:00 1970", commandLine: "worker" },
    protocolVersion: 1,
    paseoVersion: "1.0.0",
    socketPath: "/tmp/does-not-exist.sock",
    secret: "secret",
    runtime,
    terminals: [],
  };
}

// Gives back the write access a test took from a copy. Prune can have renamed the copy, so this
// walks every directory under the terminal-worker root.
function restoreWriteAccess(directory: string): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(directory, entry.name);
    chmodSync(child, 0o755);
    restoreWriteAccess(child);
  }
}

// Inside the 3 s delete retry window, and well past one delete attempt on a small copy.
const DELETABLE_AGAIN_AFTER_MS = 300;

describe("terminal worker runtime copy", () => {
  it("copies the bundle, its shell integration and this platform's node-pty into the home", () => {
    const home = makeDir("tw-runtime-home-");
    const entry = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0-beta.1",
      ...makeSources(),
    });

    const directory = path.join(terminalWorkerDirectory(home), entry.runtime!);
    expect(entry.runtime).toMatch(/^1\.0\.0-beta\.1-[0-9a-f]{12}$/);
    expect(entry.scriptPath).toBe(path.join(directory, "terminal-worker.mjs"));
    expect(entry.execArgv).toEqual([]);
    expect(existsSync(path.join(directory, "shell-integration", "zsh", ".zshenv"))).toBe(true);
    expect(readFileSync(path.join(directory, "wasm", "ghostty-vt.wasm"), "utf8")).toBe("vt wasm");
    expect(readFileSync(path.join(directory, "wasm", "ghostty-callbacks.wasm"), "utf8")).toBe(
      "callbacks wasm",
    );
    const nodePty = path.join(directory, "node_modules", "node-pty");
    expect(existsSync(path.join(nodePty, "lib", "index.js"))).toBe(true);
    expect(readdirSync(path.join(nodePty, "prebuilds"))).toEqual([
      `${process.platform}-${process.arch}`,
    ]);
    if (!isPlatform("win32")) {
      const helper = path.join(nodePty, "prebuilds", `${process.platform}-${process.arch}`);
      expect(statSync(path.join(helper, "spawn-helper")).mode & 0o111).toBe(0o111);
    }
  });

  it("copies nested native subdirectories such as Windows conpty/ into the runtime copy", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    const conptyDir = path.join(
      sources.nodePtyDirectory,
      "prebuilds",
      `${process.platform}-${process.arch}`,
      "conpty",
    );
    mkdirSync(conptyDir, { recursive: true });
    writeFileSync(path.join(conptyDir, "conpty.dll"), "dll");
    writeFileSync(path.join(conptyDir, "OpenConsole.exe"), "exe");

    const entry = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...sources,
    });

    const copiedConptyDir = path.join(
      path.dirname(entry.scriptPath),
      "node_modules",
      "node-pty",
      "prebuilds",
      `${process.platform}-${process.arch}`,
      "conpty",
    );
    expect(readFileSync(path.join(copiedConptyDir, "conpty.dll"), "utf8")).toBe("dll");
    expect(readFileSync(path.join(copiedConptyDir, "OpenConsole.exe"), "utf8")).toBe("exe");
  });

  it("reuses a finished copy of the same content and makes a new one for a different build", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    const first = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...sources,
    });
    const marker = path.join(terminalWorkerDirectory(home), first.runtime!, "terminal-worker.mjs");
    writeFileSync(marker, "// the running copy\n");

    const again = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...sources,
    });
    const rebuilt = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources("export const rebuilt = true;\n"),
    });

    expect(again.runtime).toBe(first.runtime);
    expect(statSync(marker).size).toBe("// the running copy\n".length);
    expect(rebuilt.runtime).not.toBe(first.runtime);
  });

  it("makes a new copy when a libghostty-vt binary changes", () => {
    const home = makeDir("tw-runtime-home-");
    const first = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources("export {};\n", "vt wasm 1.1.0"),
    });
    const upgraded = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources("export {};\n", "vt wasm 1.2.0"),
    });

    expect(upgraded.runtime).not.toBe(first.runtime);
    expect(existsSync(first.scriptPath)).toBe(true);
  });

  it("replaces a copy an earlier run left unfinished", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    const first = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...sources,
    });
    const directory = path.join(terminalWorkerDirectory(home), first.runtime!);
    rmSync(directory, { recursive: true });
    mkdirSync(directory);

    prepareTerminalWorkerRuntime({ paseoHome: home, paseoVersion: "1.0.0", ...sources });

    expect(existsSync(path.join(directory, "terminal-worker.mjs"))).toBe(true);
  });

  it("hashes bundle, wasm, each package.json, and platform identically to the legacy node-pty hash", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources("export const v = 1;\n", "vt wasm 1", '{"version":"1.2.3"}\n');
    const entry = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      bundleDirectory: sources.bundleDirectory,
      packages: sources.packages,
    });

    const expectedHash = createHash("sha256");
    expectedHash.update(readFileSync(path.join(sources.bundleDirectory, "terminal-worker.mjs")));
    for (const file of ["ghostty-callbacks.wasm", "ghostty-vt.wasm"]) {
      expectedHash.update(file);
      expectedHash.update(readFileSync(path.join(sources.bundleDirectory, "wasm", file)));
    }
    expectedHash.update(readFileSync(path.join(sources.nodePtyDirectory, "package.json")));
    expectedHash.update(`${process.platform}-${process.arch}`);
    expect(entry.runtime).toBe(`1.0.0-${expectedHash.digest("hex").slice(0, 12)}`);

    const bumped = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources("export const v = 1;\n", "vt wasm 1", '{"version":"1.2.4"}\n'),
    });
    expect(bumped.runtime).not.toBe(entry.runtime);
  });

  it("returns the source entry in dev without resolving staged runtime packages", () => {
    const home = makeDir("tw-runtime-home-");
    let resolved = false;
    const entry = resolveTerminalWorkerEntry({
      paseoHome: home,
      paseoVersion: "1.0.0",
      packages: () => {
        resolved = true;
        return [];
      },
    });

    expect(entry.runtime).toBeNull();
    expect(entry.execArgv).toEqual([]);
    expect(entry.scriptPath.endsWith("terminal-worker-process.ts")).toBe(true);
    expect(resolved).toBe(false);
  });

  it("stages a complete runtime with no node_modules when packages is empty", () => {
    const home = makeDir("tw-runtime-home-");
    const bundleDirectory = makeDir("tw-bundle-only-");
    writeFileSync(path.join(bundleDirectory, "terminal-worker.mjs"), "export const bare = true;\n");
    mkdirSync(path.join(bundleDirectory, "shell-integration", "zsh"), { recursive: true });
    writeFileSync(path.join(bundleDirectory, "shell-integration", "zsh", ".zshenv"), "# zsh\n");
    mkdirSync(path.join(bundleDirectory, "wasm"));
    writeFileSync(path.join(bundleDirectory, "wasm", "ghostty-vt.wasm"), "vt wasm");
    writeFileSync(path.join(bundleDirectory, "wasm", "ghostty-callbacks.wasm"), "callbacks wasm");

    const first = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "2.0.0",
      bundleDirectory,
      packages: [],
    });

    const directory = path.join(terminalWorkerDirectory(home), first.runtime!);
    expect(first.runtime).toMatch(/^2\.0\.0-[0-9a-f]{12}$/);
    expect(first.scriptPath).toBe(path.join(directory, "terminal-worker.mjs"));
    expect(readFileSync(first.scriptPath, "utf8")).toBe("export const bare = true;\n");
    expect(existsSync(path.join(directory, "shell-integration", "zsh", ".zshenv"))).toBe(true);
    expect(readFileSync(path.join(directory, "wasm", "ghostty-vt.wasm"), "utf8")).toBe("vt wasm");
    expect(existsSync(path.join(directory, "paseo-terminal-worker-runtime.json"))).toBe(true);
    expect(existsSync(path.join(directory, "node_modules"))).toBe(false);

    // Second call reuses the staged copy.
    writeFileSync(first.scriptPath, "// running bare copy\n");
    const second = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "2.0.0",
      bundleDirectory,
      packages: [],
    });
    expect(second.runtime).toBe(first.runtime);
    expect(readFileSync(second.scriptPath, "utf8")).toBe("// running bare copy\n");
  });

  it("copies scoped packages and nested file paths while preserving executable modes", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    const scopedDir = makeDir("tw-scoped-pkg-");
    writeFileSync(
      path.join(scopedDir, "package.json"),
      '{"name":"@scope/helper","version":"1.0.0"}\n',
    );
    mkdirSync(path.join(scopedDir, "bin"), { recursive: true });
    writeFileSync(path.join(scopedDir, "bin", "tool"), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(path.join(scopedDir, "bin", "tool"), 0o755);

    const entry = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      bundleDirectory: sources.bundleDirectory,
      packages: [
        ...sources.packages,
        {
          name: "@scope/helper",
          directory: scopedDir,
          paths: ["package.json", path.join("bin", "tool")],
        },
      ],
    });

    const stagedTool = path.join(
      path.dirname(entry.scriptPath),
      "node_modules",
      "@scope",
      "helper",
      "bin",
      "tool",
    );
    expect(readFileSync(stagedTool, "utf8")).toBe("#!/bin/sh\n");
    if (!isPlatform("win32")) {
      expect(statSync(stagedTool).mode & 0o111).toBe(0o111);
    }
  });

  it("fails before copying anything when node-pty has no native build for this platform", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    rmSync(path.join(sources.nodePtyDirectory, "prebuilds"), { recursive: true });

    expect(() =>
      prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        bundleDirectory: sources.bundleDirectory,
        packages: [resolveNodePtyRuntimePackage({ directory: sources.nodePtyDirectory })],
      }),
    ).toThrow(TerminalWorkerRuntimeError);
    expect(existsSync(terminalWorkerDirectory(home))).toBe(false);
  });

  it("cleans up its temporary directory when a declared package path is missing", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();

    expect(() =>
      prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        bundleDirectory: sources.bundleDirectory,
        packages: [
          {
            name: "broken-pkg",
            directory: sources.nodePtyDirectory,
            paths: ["package.json", "does-not-exist"],
          },
        ],
      }),
    ).toThrow(TerminalWorkerRuntimeError);
    expect(readdirSync(terminalWorkerDirectory(home))).toEqual([]);
  });

  it("removes only copies no worker record names", async () => {
    const home = makeDir("tw-runtime-home-");
    const used = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources(),
    });
    const unused = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "0.9.0",
      ...makeSources(),
    });
    writeTerminalWorkerRecord(home, recordNaming(used.runtime));
    const socketDirectory = path.join(terminalWorkerDirectory(home), "sock");
    mkdirSync(socketDirectory);

    const result = await pruneTerminalWorkerRuntimes(home);

    expect(result.removed).toEqual([path.join(terminalWorkerDirectory(home), unused.runtime!)]);
    expect(existsSync(path.dirname(used.scriptPath))).toBe(true);
    expect(existsSync(socketDirectory)).toBe(true);
  });

  it("removes nothing while a record cannot be read", async () => {
    const home = makeDir("tw-runtime-home-");
    const copy = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources(),
    });
    writeFileSync(path.join(terminalWorkerDirectory(home), "4242.json"), "{ not json");

    expect((await pruneTerminalWorkerRuntimes(home)).removed).toEqual([]);
    expect(existsSync(copy.scriptPath)).toBe(true);
  });

  it("allows overlapping prunes of the same unused copy", async () => {
    const home = makeDir("tw-runtime-home-");
    const copy = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources(),
    });

    const results = await Promise.all([
      pruneTerminalWorkerRuntimes(home),
      pruneTerminalWorkerRuntimes(home),
    ]);

    expect(results.flatMap((result) => result.failed)).toEqual([]);
    expect(readdirSync(terminalWorkerDirectory(home))).toEqual([]);
    expect(existsSync(copy.scriptPath)).toBe(false);
  });

  // A delete can fail partway: rm removes the marker in the copy root, then stops at a file it
  // cannot delete deeper down (node-pty's .node held open on Windows). A read-only directory
  // stands in for that file here. chmod cannot stop root, and Windows has no read-only directories.
  it.skipIf(isPlatform("win32") || process.getuid?.() === 0)(
    "removes a copy on the next prune after its delete failed partway",
    async () => {
      const home = makeDir("tw-runtime-home-");
      const used = prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        ...makeSources(),
      });
      const unused = prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "0.9.0",
        ...makeSources(),
      });
      writeTerminalWorkerRecord(home, recordNaming(used.runtime));
      const root = terminalWorkerDirectory(home);
      const locked = path.join(
        path.dirname(unused.scriptPath),
        "node_modules",
        "node-pty",
        "prebuilds",
        `${process.platform}-${process.arch}`,
      );
      chmodSync(locked, 0o555);
      let first: Awaited<ReturnType<typeof pruneTerminalWorkerRuntimes>>;
      try {
        first = await pruneTerminalWorkerRuntimes(home);
      } finally {
        restoreWriteAccess(root);
      }

      expect(first.removed).toEqual([]);
      expect(first.failed).toHaveLength(1);
      expect(first.failed[0]?.error).toMatch(/EACCES/);

      const second = await pruneTerminalWorkerRuntimes(home);

      expect(second.failed).toEqual([]);
      expect(second.removed).toHaveLength(1);
      expect(readdirSync(root).sort()).toEqual([used.runtime!, "4242.json"].sort());
      expect(existsSync(used.scriptPath)).toBe(true);
    },
  );

  // On Linux and macOS, EACCES on a copy means the daemon user cannot delete it (a copy left by a
  // daemon that ran under sudo, say), so the delete fails at once. This copy turns deletable again
  // after a moment: a delete that waited for it would remove it. chmod cannot stop root from
  // deleting, and Windows has no read-only directories.
  it.skipIf(isPlatform("win32") || process.getuid?.() === 0)(
    "fails at once on a copy the daemon cannot delete",
    async () => {
      const home = makeDir("tw-runtime-home-");
      const copy = prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        ...makeSources(),
      });
      const root = terminalWorkerDirectory(home);
      const directory = path.dirname(copy.scriptPath);
      chmodSync(directory, 0o555);
      const restore = setTimeout(() => restoreWriteAccess(root), DELETABLE_AGAIN_AFTER_MS);
      try {
        const result = await pruneTerminalWorkerRuntimes(home);

        expect(result.removed).toEqual([]);
        expect(result.failed.map((entry) => entry.directory)).toEqual([directory]);
        expect(result.failed[0]?.error).toMatch(/EACCES/);
      } finally {
        clearTimeout(restore);
        restoreWriteAccess(root);
      }
    },
  );
});

describe("terminal worker bundle", () => {
  // The copy holds the bundle and node-pty only. A package the bundle loads at run time
  // (a require hidden from esbuild behind createRequire) would be missing from it.
  it("loads nothing at run time but Node built-ins and node-pty, and ships its assets", async () => {
    const outDir = makeDir("tw-bundle-build-");
    const script = fileURLToPath(
      new URL("../../scripts/build-terminal-worker.mjs", import.meta.url),
    );
    const { buildTerminalWorkerBundle } = (await import(script)) as {
      buildTerminalWorkerBundle(input: { outDir: string }): Promise<void>;
    };
    await buildTerminalWorkerBundle({ outDir });

    const bundle = readFileSync(path.join(outDir, "terminal-worker.mjs"), "utf8");
    const loaded = new Set<string>();
    for (const match of bundle.matchAll(
      /(?:\brequire\w*(?:\.resolve)?\(|\bfrom\s+|\bimport\s*\()\s*"([^"]+)"/g,
    )) {
      loaded.add(match[1]!);
    }
    const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
    const packages = [...loaded].filter((specifier) => !builtins.has(specifier));
    expect(packages.map((specifier) => specifier.split("/")[0])).toEqual(
      packages.map(() => "node-pty"),
    );
    expect(existsSync(path.join(outDir, "shell-integration", "zsh"))).toBe(true);
    for (const name of ["ghostty-vt.wasm", "ghostty-callbacks.wasm"]) {
      const source = readFileSync(new URL(`./ghostty-vt/wasm/${name}`, import.meta.url));
      expect(readFileSync(path.join(outDir, "wasm", name)).equals(source)).toBe(true);
    }
  });
});
