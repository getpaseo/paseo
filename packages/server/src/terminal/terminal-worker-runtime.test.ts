import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPlatform } from "../test-utils/platform.js";
import {
  prepareTerminalWorkerRuntime,
  pruneTerminalWorkerRuntimes,
  TerminalWorkerRuntimeError,
} from "./terminal-worker-runtime.js";
import {
  terminalWorkerDirectory,
  writeTerminalWorkerRecord,
  type TerminalWorkerRecord,
} from "./terminal-worker-record.js";
import { makeTerminalWorkerSources } from "./test-utils/terminal-worker-sources.js";

const temporaryDirs: string[] = [];

const heldFiles: number[] = [];
// libuv's UV_FS_O_EXLOCK: a Windows handle that does not let anyone else delete the file.
const WINDOWS_EXCLUSIVE_OPEN = 0x10000000;

// Antivirus opens each file as soon as it is written. Wrapping writeFile opens a real OS handle
// right after each real write without mocking node:fs.
function writeAndHold(flags: string | number): (filePath: string, data: string | Buffer) => void {
  return (filePath, data) => {
    writeFileSync(filePath, data);
    heldFiles.push(openSync(filePath, flags));
  };
}

function ageDirectory(directory: string, ageMs: number): void {
  const past = new Date(Date.now() - ageMs);
  utimesSync(directory, past, past);
}

afterEach(() => {
  for (const file of heldFiles.splice(0)) closeSync(file);
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temporaryDirs.push(dir);
  return dir;
}

function makeSources(bundleSource?: string, ghosttyVtWasm?: string) {
  return makeTerminalWorkerSources({ makeDir, bundleSource, ghosttyVtWasm });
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
    expect(entry.runtime).toMatch(/^runtime-1\.0\.0-beta\.1-[0-9a-f]{12}-[0-9a-f]{8}$/);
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

  it("removes abandoned attempts for the same build before creating a fresh copy", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    const first = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...sources,
    });
    const abandonedDirectory = path.join(terminalWorkerDirectory(home), first.runtime!);
    rmSync(abandonedDirectory, { recursive: true });
    mkdirSync(abandonedDirectory);
    const otherBuildUnfinished = path.join(
      terminalWorkerDirectory(home),
      "runtime-0.9.0-0123456789ab-a1b2c3d4",
    );
    mkdirSync(otherBuildUnfinished);

    const second = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...sources,
    });

    expect(second.runtime).not.toBe(first.runtime);
    expect(existsSync(second.scriptPath)).toBe(true);
    expect(existsSync(abandonedDirectory)).toBe(false);
    expect(existsSync(otherBuildUnfinished)).toBe(true);
  });

  it.runIf(isPlatform("win32"))(
    "ignores a locked abandoned attempt and removes it once unlocked on a later prepare",
    () => {
      const home = makeDir("tw-runtime-home-");
      const brokenSources = makeSources();
      rmSync(path.join(brokenSources.nodePtyDirectory, "prebuilds"), { recursive: true });

      expect(() =>
        prepareTerminalWorkerRuntime({
          paseoHome: home,
          paseoVersion: "1.0.0",
          ...brokenSources,
          writeFile: writeAndHold(WINDOWS_EXCLUSIVE_OPEN),
        }),
      ).toThrow(/has no native build/);

      const abandoned = readdirSync(terminalWorkerDirectory(home));
      expect(abandoned).toHaveLength(1);

      // Still locked: another prepare still succeeds with a fresh attempt (same version/hash).
      const validSources = makeSources();
      const entryWhileLocked = prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        ...validSources,
      });
      expect(existsSync(entryWhileLocked.scriptPath)).toBe(true);
      expect(existsSync(path.join(terminalWorkerDirectory(home), abandoned[0]!))).toBe(true);

      // Release locks and remove the finished copy so the next prepare retries abandoned cleanup.
      for (const file of heldFiles.splice(0)) closeSync(file);
      rmSync(path.dirname(entryWhileLocked.scriptPath), { recursive: true, force: true });

      const afterUnlock = prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        ...validSources,
      });
      expect(readdirSync(terminalWorkerDirectory(home))).toEqual([afterUnlock.runtime]);
    },
  );

  // Windows will not rename a directory while any file inside it is open.
  it("finishes while a virus scanner holds every file it has written", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();

    const entry = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...sources,
      writeFile: writeAndHold("r"),
    });

    expect(heldFiles.length).toBeGreaterThan(0);
    expect(existsSync(entry.scriptPath)).toBe(true);
    expect(readdirSync(terminalWorkerDirectory(home))).toEqual([entry.runtime]);
  });

  it.runIf(isPlatform("win32"))(
    "reports why the copy failed when the unfinished copy is locked too",
    () => {
      const home = makeDir("tw-runtime-home-");
      const sources = makeSources();
      rmSync(path.join(sources.nodePtyDirectory, "prebuilds"), { recursive: true });

      expect(() =>
        prepareTerminalWorkerRuntime({
          paseoHome: home,
          paseoVersion: "1.0.0",
          ...sources,
          writeFile: writeAndHold(WINDOWS_EXCLUSIVE_OPEN),
        }),
      ).toThrow(/has no native build/);
    },
  );

  it("never deletes or overwrites a finished copy when another preparer races with it", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    let winnerEntry: ReturnType<typeof prepareTerminalWorkerRuntime> | null = null;
    const writesAfterWinner: string[] = [];

    expect(() =>
      prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        ...sources,
        writeFile: (filePath, data) => {
          if (!winnerEntry) {
            writeFileSync(filePath, data);
            winnerEntry = prepareTerminalWorkerRuntime({
              paseoHome: home,
              paseoVersion: "1.0.0",
              ...sources,
            });
            return;
          }
          writesAfterWinner.push(filePath);
          writeFileSync(filePath, data);
        },
      }),
    ).toThrow(TerminalWorkerRuntimeError);

    expect(winnerEntry).not.toBeNull();
    const winnerDirectory = path.dirname(winnerEntry!.scriptPath);
    expect(writesAfterWinner.some((file) => file.startsWith(winnerDirectory))).toBe(false);
    expect(existsSync(winnerEntry!.scriptPath)).toBe(true);
    expect(readFileSync(winnerEntry!.scriptPath, "utf8")).toBe("export {};\n");
  });

  it("keeps a concurrent winner's finished copy intact when the losing preparer fails", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    let winnerEntry: ReturnType<typeof prepareTerminalWorkerRuntime> | null = null;

    expect(() =>
      prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        ...sources,
        writeFile: (filePath, data) => {
          writeFileSync(filePath, data);
          winnerEntry = prepareTerminalWorkerRuntime({
            paseoHome: home,
            paseoVersion: "1.0.0",
            ...sources,
          });
          throw new Error("simulated disk full");
        },
      }),
    ).toThrow(/simulated disk full/);

    expect(winnerEntry).not.toBeNull();
    expect(existsSync(winnerEntry!.scriptPath)).toBe(true);
    expect(readFileSync(winnerEntry!.scriptPath, "utf8")).toBe("export {};\n");
  });

  it("fails before copying anything when node-pty has no native build for this platform", () => {
    const home = makeDir("tw-runtime-home-");
    const sources = makeSources();
    rmSync(path.join(sources.nodePtyDirectory, "prebuilds"), { recursive: true });

    expect(() =>
      prepareTerminalWorkerRuntime({ paseoHome: home, paseoVersion: "1.0.0", ...sources }),
    ).toThrow(TerminalWorkerRuntimeError);
    expect(readdirSync(terminalWorkerDirectory(home))).toEqual([]);
  });

  it("removes only copies no worker record names once past the grace window", async () => {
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
    const staleAgeMs = 15 * 60 * 1000;
    ageDirectory(path.dirname(used.scriptPath), staleAgeMs);
    ageDirectory(path.dirname(unused.scriptPath), staleAgeMs);
    writeTerminalWorkerRecord(home, recordNaming(used.runtime));
    const socketDirectory = path.join(terminalWorkerDirectory(home), "sock");
    mkdirSync(socketDirectory);

    const result = await pruneTerminalWorkerRuntimes(home);

    expect(result.removed).toEqual([path.join(terminalWorkerDirectory(home), unused.runtime!)]);
    expect(existsSync(path.dirname(used.scriptPath))).toBe(true);
    expect(existsSync(socketDirectory)).toBe(true);
  });

  it("keeps recently published copies during the grace window and removes them once past it", async () => {
    const home = makeDir("tw-runtime-home-");
    const freshFinished = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources(),
    });
    const freshDirectory = path.dirname(freshFinished.scriptPath);

    const duringGrace = await pruneTerminalWorkerRuntimes(home);

    expect(duringGrace.removed).toEqual([]);
    expect(existsSync(freshFinished.scriptPath)).toBe(true);

    ageDirectory(freshDirectory, 15 * 60 * 1000);
    const afterGrace = await pruneTerminalWorkerRuntimes(home);

    expect(afterGrace.removed).toEqual([freshDirectory]);
    expect(existsSync(freshDirectory)).toBe(false);
  });

  it("keeps in-progress copies and removes abandoned ones only once stale", async () => {
    const home = makeDir("tw-runtime-home-");
    const root = terminalWorkerDirectory(home);
    const legacyTemp = path.join(
      root,
      ".tmp-0.18.2-1895aba18b2b-6f1c2d9e-0b7a-4c1d-9f3e-2a8b5c4d7e10",
    );
    const currentUnfinished = path.join(root, "runtime-1.0.0-0123456789ab-a1b2c3d4");
    mkdirSync(legacyTemp, { recursive: true });
    // Older daemons wrote the marker right before renameSync; keep fresh legacy .tmp dirs too.
    writeFileSync(path.join(legacyTemp, "paseo-terminal-worker-runtime.json"), "{}\n");
    mkdirSync(currentUnfinished, { recursive: true });

    const freshResult = await pruneTerminalWorkerRuntimes(home);

    expect(freshResult.removed).toEqual([]);
    expect(existsSync(legacyTemp)).toBe(true);
    expect(existsSync(currentUnfinished)).toBe(true);

    const staleAgeMs = 15 * 60 * 1000;
    ageDirectory(legacyTemp, staleAgeMs);
    ageDirectory(currentUnfinished, staleAgeMs);

    const staleResult = await pruneTerminalWorkerRuntimes(home);

    expect(staleResult.removed.sort()).toEqual([legacyTemp, currentUnfinished].sort());
  });

  it("never deletes unrelated files or directories that share a hex suffix", async () => {
    const home = makeDir("tw-runtime-home-");
    const root = terminalWorkerDirectory(home);
    mkdirSync(root, { recursive: true });
    const atomicRecordTemp = path.join(
      root,
      ".4242.json.4242.6f1c2d9e-0b7a-4c1d-9f3e-2a8b5c4d7e10",
    );
    const unrelatedDir = path.join(root, "notes-0123456789ab");
    const unrelatedTempDir = path.join(root, ".tmp-other-0123456789ab");
    const regularFileWithRuntimeName = path.join(root, "runtime-1.0.0-0123456789ab-a1b2c3d4");
    writeFileSync(atomicRecordTemp, "{}");
    mkdirSync(unrelatedDir);
    mkdirSync(unrelatedTempDir);
    writeFileSync(regularFileWithRuntimeName, "not a directory");
    const staleAgeMs = 15 * 60 * 1000;
    ageDirectory(unrelatedDir, staleAgeMs);
    ageDirectory(unrelatedTempDir, staleAgeMs);

    const result = await pruneTerminalWorkerRuntimes(home);

    expect(result.removed).toEqual([]);
    expect(existsSync(atomicRecordTemp)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
    expect(existsSync(unrelatedTempDir)).toBe(true);
    expect(existsSync(regularFileWithRuntimeName)).toBe(true);
  });

  it("removes finished legacy runtime copies once past the grace window", async () => {
    const home = makeDir("tw-runtime-home-");
    const root = terminalWorkerDirectory(home);
    const legacyFinished = path.join(root, "0.20.1-1895aba18b2b");
    mkdirSync(legacyFinished, { recursive: true });
    writeFileSync(path.join(legacyFinished, "paseo-terminal-worker-runtime.json"), "{}\n");

    expect((await pruneTerminalWorkerRuntimes(home)).removed).toEqual([]);
    ageDirectory(legacyFinished, 15 * 60 * 1000);

    const result = await pruneTerminalWorkerRuntimes(home);

    expect(result.removed).toEqual([legacyFinished]);
  });

  it("removes nothing while a record cannot be read", async () => {
    const home = makeDir("tw-runtime-home-");
    const copy = prepareTerminalWorkerRuntime({
      paseoHome: home,
      paseoVersion: "1.0.0",
      ...makeSources(),
    });
    ageDirectory(path.dirname(copy.scriptPath), 15 * 60 * 1000);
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
    ageDirectory(path.dirname(copy.scriptPath), 15 * 60 * 1000);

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
      ageDirectory(path.dirname(unused.scriptPath), 15 * 60 * 1000);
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

  it.runIf(isPlatform("win32"))(
    "leaves a finished copy intact when its marker cannot be deleted",
    async () => {
      const home = makeDir("tw-runtime-home-");
      const copy = prepareTerminalWorkerRuntime({
        paseoHome: home,
        paseoVersion: "1.0.0",
        ...makeSources(),
      });
      const directory = path.dirname(copy.scriptPath);
      const marker = path.join(directory, "paseo-terminal-worker-runtime.json");
      ageDirectory(directory, 15 * 60 * 1000);
      heldFiles.push(openSync(marker, WINDOWS_EXCLUSIVE_OPEN));

      const result = await pruneTerminalWorkerRuntimes(home);

      expect(result.removed).toEqual([]);
      expect(result.failed.map((entry) => entry.directory)).toEqual([directory]);
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(copy.scriptPath)).toBe(true);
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
      ageDirectory(directory, 15 * 60 * 1000);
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
