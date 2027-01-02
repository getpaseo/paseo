import { createHook } from "node:async_hooks";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { lstat, writeFile, truncate, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { build } from "esbuild";
import type { FileVersion } from "@getpaseo/protocol/messages";
import { isPlatform } from "../test-utils/platform.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { FileObserver } from "../server/file-explorer/observer.js";
import {
  PaseoConfigSchema,
  PaseoConfigRawSchema,
  getWorktreeSetupCommands,
  getWorktreeTeardownCommands,
  getWorktreeTeardownTimeoutMs,
} from "./worktree.js";
import {
  ProjectConfigStore,
  ProjectConfigUnavailableError,
  type ProjectConfigFileObserver,
  statPaseoConfigPath,
} from "./paseo-config-file.js";

let probeDirectory: string;
let probePath: string;
let nextConfigMtimeSeconds = 1_700_000_000;

function writeConfigFile(path: string, content: string): void {
  writeFileSync(path, content);
  // Rapid same-size overwrites on Windows NTFS can share a ~15.6ms timestamp tick;
  // advance mtime explicitly so ProjectConfigStore's stat fingerprint sees each edit.
  const mtimeSeconds = (nextConfigMtimeSeconds += 2);
  utimesSync(path, mtimeSeconds, mtimeSeconds);
}

beforeAll(async () => {
  probeDirectory = mkdtempSync(join(tmpdir(), "paseo-config-probe-"));
  probePath = join(probeDirectory, "config-responsiveness.mjs");
  // Compile before starting the measured process. A runtime TypeScript loader
  // owns MessagePorts that the responsiveness probe otherwise charges as work.
  await build({
    entryPoints: [
      fileURLToPath(new URL("./test-fixtures/config-responsiveness.ts", import.meta.url)),
    ],
    outfile: probePath,
    bundle: true,
    platform: "node",
    format: "esm",
  });
});

afterAll(() => {
  rmSync(probeDirectory, { recursive: true, force: true });
});

async function measureConfigRead(directory: string) {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [probePath, directory], {
    timeout: 15_000,
  });
  process.stderr.write(stderr);
  return JSON.parse(stdout) as {
    result: Awaited<ReturnType<ProjectConfigStore["readForEdit"]>>;
    blockingMs: number;
    filesystemRequests: number;
    yields: number;
    workerMessages: number;
  };
}

describe("paseo config file substrate", () => {
  let tempDir: string;
  let store: ProjectConfigStore;

  beforeEach(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "paseo-config-file-test-")));
    store = createTestProjectConfigStore();
  });

  afterEach(() => {
    store.dispose();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rejects an oversized config before parsing its otherwise valid JSON", async () => {
    writeFileSync(
      join(tempDir, "paseo.json"),
      JSON.stringify({ extra: "x".repeat(2 * 1024 * 1024) }),
    );
    expect(await store.readForEdit(tempDir)).toEqual({
      ok: false,
      error: { code: "invalid_project_config" },
    });
  });

  it("rejects a sparse oversized file without allocating its contents", async () => {
    const configPath = join(tempDir, "paseo.json");
    await writeFile(configPath, "");
    await truncate(configPath, 1024 * 1024 * 1024);
    expect(await store.readForEdit(tempDir)).toEqual({
      ok: false,
      error: { code: "invalid_project_config" },
    });
  });

  it.skipIf(isPlatform("win32"))("rejects a FIFO without waiting for a writer", async () => {
    await promisify(execFile)("mkfifo", [join(tempDir, "paseo.json")]);
    const modulePath = fileURLToPath(new URL("./paseo-config-file.ts", import.meta.url));
    const script = `import { ProjectConfigStore } from ${JSON.stringify(modulePath)};
      const store = new ProjectConfigStore({ fileObserver: { async subscribe() { throw new Error("unused"); } } });
      const result = await store.readForEdit(${JSON.stringify(tempDir)});
      if (JSON.stringify(result) !== JSON.stringify({ok:false,error:{code:"invalid_project_config"}})) process.exit(1);`;
    // Isolate the regression: the old sync reader blocks on the pipe and must be killed.
    await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { timeout: 2_000 },
    );
  });

  it("excludes test-runner and loader activity from the config read budget", async () => {
    await writeFile(join(tempDir, "paseo.json"), JSON.stringify({ worktree: { setup: "npm ci" } }));
    const unrelatedWork = new Promise<void>((done) => {
      setImmediate(() => {
        const threadCpuUsage: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage = Reflect.get(
          process,
          "threadCpuUsage",
        );
        const start = threadCpuUsage();
        let elapsed: NodeJS.CpuUsage;
        do {
          elapsed = threadCpuUsage(start);
        } while (elapsed.user + elapsed.system < 80_000);
        done();
      });
    });
    const { result, blockingMs, filesystemRequests, workerMessages } =
      await measureConfigRead(tempDir);
    await unrelatedWork;
    expect(workerMessages).toBe(0);
    expect(result).toEqual({
      ok: true,
      config: { worktree: { setup: "npm ci" } },
      revision: await statPaseoConfigPath(tempDir),
    });
    expect(filesystemRequests).toBeGreaterThan(0);
    expect(blockingMs).toBeLessThan(50);
  });

  it("keeps main-thread work below 50ms while admitting large configs", async () => {
    const config = {
      scripts: Object.fromEntries(
        Array.from({ length: 7_000 }, (_, i) => [`script${i}`, { command: "echo hi" }]),
      ),
      worktree: { setup: "npm ci" },
    };
    await writeFile(join(tempDir, "paseo.json"), JSON.stringify(config));
    const { result, blockingMs, filesystemRequests, yields, workerMessages } =
      await measureConfigRead(tempDir);
    expect(result).toEqual({ ok: true, config, revision: await statPaseoConfigPath(tempDir) });
    expect(blockingMs).toBeLessThan(50);
    expect(filesystemRequests).toBeGreaterThan(0);
    expect(yields).toBeGreaterThan(0);
    expect(workerMessages).toBe(0);
  });

  it("rejects a 32MiB config with main-thread work below 50ms", async () => {
    await writeFile(
      join(tempDir, "paseo.json"),
      JSON.stringify({ extra: "x".repeat(32 * 1024 * 1024) }),
    );
    const { result, blockingMs, filesystemRequests, workerMessages } =
      await measureConfigRead(tempDir);
    expect(blockingMs).toBeLessThan(50);
    expect(filesystemRequests).toBeGreaterThan(0);
    expect(workerMessages).toBe(0);
    expect(result).toEqual({ ok: false, error: { code: "invalid_project_config" } });
  });

  it.each([
    {
      scripts: Object.fromEntries(
        Array.from({ length: 130 }, (_, i) => [
          `script${i}`,
          { command: "echo hi", extra: { keep: true } },
        ]),
      ),
    },
    {
      scripts: { valid: { command: "echo hi" }, invalid: 42 },
      worktree: { setup: ["one", "", 42] },
    },
    { scripts: ["invalid record"], worktree: { setup: "echo hi" } },
    JSON.parse(
      '{"scripts":{"__proto__":{"command":"echo hi"},"constructor":{"command":"echo hi"}}}',
    ),
  ])("preserves edit and runtime schema behavior with grouped validation (%#)", async (config) => {
    await writeFile(join(tempDir, "paseo.json"), JSON.stringify(config));
    const expected = PaseoConfigRawSchema.safeParse(config);
    expect(await store.readForEdit(tempDir)).toEqual(
      expected.success
        ? { ok: true, config: expected.data, revision: await statPaseoConfigPath(tempDir) }
        : { ok: false, error: { code: "invalid_project_config" } },
    );
    expect(await store.read(tempDir)).toEqual({
      ok: true,
      config: PaseoConfigSchema.parse(config),
    });
  });

  it("refreshes snapshots after an external edit, repair, and removal", async () => {
    const configPath = join(tempDir, "paseo.json");
    writeConfigFile(configPath, JSON.stringify({ worktree: { setup: "old" } }));
    const original = await store.read(tempDir);
    expect(original).toEqual({ ok: true, config: { worktree: { setup: ["old"], teardown: [] } } });
    writeConfigFile(configPath, "{ malformed");
    expect(await store.readForEdit(tempDir)).toEqual({
      ok: false,
      error: { code: "invalid_project_config" },
    });
    writeConfigFile(configPath, JSON.stringify({ worktree: { setup: "repaired" } }));
    expect(await store.read(tempDir)).toEqual({
      ok: true,
      config: { worktree: { setup: ["repaired"], teardown: [] } },
    });
    await rm(configPath);
    expect(await store.readForEdit(tempDir)).toEqual({
      ok: true,
      config: null,
      revision: null,
    });
  });

  it("serializes competing edits so exactly one matching revision commits", async () => {
    const results = await Promise.all(
      ["first", "second"].map((setup) =>
        store.write({
          repoRoot: tempDir,
          config: { worktree: { setup } },
          expectedRevision: null,
        }),
      ),
    );
    const saved = await store.readForEdit(tempDir);
    expect(results[0]).toEqual(saved);
    expect(results[1]).toEqual({
      ok: false,
      error: {
        code: "stale_project_config",
        currentRevision: await statPaseoConfigPath(tempDir),
      },
    });
  });

  it("returns null config and revision when paseo.json is missing", async () => {
    const result = await store.readForEdit(tempDir);

    expect(result).toEqual({ ok: true, config: null, revision: null });
  });

  it("returns invalid_project_config for invalid JSON", async () => {
    writeFileSync(join(tempDir, "paseo.json"), "{ invalid json\n");

    const result = await store.readForEdit(tempDir);

    expect(result).toEqual({
      ok: false,
      error: { code: "invalid_project_config" },
    });
  });

  it("reads a config saved with a UTF-8 byte order mark", async () => {
    writeFileSync(join(tempDir, "paseo.json"), '\uFEFF{"worktree":{"setup":"npm ci"}}\n');

    expect(await store.readForEdit(tempDir)).toMatchObject({
      ok: true,
      config: { worktree: { setup: "npm ci" } },
    });
    expect(await store.read(tempDir)).toMatchObject({
      ok: true,
      config: { worktree: { setup: ["npm ci"] } },
    });
  });

  it("preserves raw lifecycle string and array forms with a revision token", async () => {
    writeFileSync(
      join(tempDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: "npm install",
          teardown: ["npm run clean", "npm run reset"],
        },
      }),
    );

    const result = await store.readForEdit(tempDir);

    expect(result).toEqual({
      ok: true,
      config: {
        worktree: {
          setup: "npm install",
          teardown: ["npm run clean", "npm run reset"],
        },
      },
      revision: await statPaseoConfigPath(tempDir),
    });
  });

  it("keeps runtime lifecycle commands normalized for execution", async () => {
    writeFileSync(
      join(tempDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: "npm install",
          teardown: ["npm run clean", "", 42, "npm run reset"],
        },
      }),
    );

    expect(
      await getWorktreeSetupCommands({ repoRoot: tempDir, projectConfigStore: store }),
    ).toEqual(["npm install"]);
    expect(
      await getWorktreeTeardownCommands({ repoRoot: tempDir, projectConfigStore: store }),
    ).toEqual(["npm run clean", "npm run reset"]);
    expect(await store.read(tempDir)).toEqual({
      ok: true,
      config: {
        worktree: {
          setup: ["npm install"],
          teardown: ["npm run clean", "npm run reset"],
        },
      },
    });
  });

  it("reads the teardown time limit and defaults to one minute", async () => {
    expect(
      await getWorktreeTeardownTimeoutMs({ repoRoot: tempDir, projectConfigStore: store }),
    ).toBe(60_000);

    for (const teardownTimeoutMs of [1, 300_000, 2_147_483_647]) {
      writeConfigFile(
        join(tempDir, "paseo.json"),
        JSON.stringify({ worktree: { teardownTimeoutMs } }),
      );
      expect(
        await getWorktreeTeardownTimeoutMs({ repoRoot: tempDir, projectConfigStore: store }),
      ).toBe(teardownTimeoutMs);
    }
  });

  it.each([0, -1000, 1500.5, 2_147_483_648, "90000", null, true, { ms: 90_000 }])(
    "falls back to the default teardown time limit for %j and keeps the commands",
    async (teardownTimeoutMs) => {
      const config = { worktree: { teardown: "npm run clean", teardownTimeoutMs } };
      writeFileSync(join(tempDir, "paseo.json"), JSON.stringify(config));

      expect(
        await getWorktreeTeardownTimeoutMs({ repoRoot: tempDir, projectConfigStore: store }),
      ).toBe(60_000);
      expect(
        await getWorktreeTeardownCommands({ repoRoot: tempDir, projectConfigStore: store }),
      ).toEqual(["npm run clean"]);
      expect(await store.readForEdit(tempDir)).toEqual({
        ok: true,
        config,
        revision: await statPaseoConfigPath(tempDir),
      });
    },
  );

  it("writes pretty JSON with a trailing newline when revision matches", async () => {
    writeConfigFile(join(tempDir, "paseo.json"), JSON.stringify({ worktree: { setup: "old" } }));
    const expectedRevision = await statPaseoConfigPath(tempDir);

    const result = await store.write({
      repoRoot: tempDir,
      config: { worktree: { setup: "npm install" } },
      expectedRevision,
    });

    expect(result).toEqual({
      ok: true,
      config: { worktree: { setup: "npm install" } },
      revision: await statPaseoConfigPath(tempDir),
    });
    expect(readFileSync(join(tempDir, "paseo.json"), "utf8")).toBe(
      '{\n  "worktree": {\n    "setup": "npm install"\n  }\n}\n',
    );
  });

  it("rejects stale writes when the current revision changed before rename", async () => {
    const path = join(tempDir, "paseo.json");
    writeConfigFile(path, JSON.stringify({ worktree: { setup: "old" } }));
    const expectedRevision = await statPaseoConfigPath(tempDir);
    writeConfigFile(path, JSON.stringify({ worktree: { setup: "new" } }));
    const currentRevision = await statPaseoConfigPath(tempDir);

    const result = await store.write({
      repoRoot: tempDir,
      config: { worktree: { setup: "from editor" } },
      expectedRevision,
    });

    expect(result).toEqual({
      ok: false,
      error: { code: "stale_project_config", currentRevision },
    });
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ worktree: { setup: "new" } }));
  });

  it("round-trips unknown top-level, worktree, and script-entry fields", async () => {
    const config = {
      extraTop: { keep: true },
      worktree: {
        setup: ["npm install"],
        customWorktreeField: "preserve me",
      },
      scripts: {
        dev: {
          command: "npm run dev",
          type: "service",
          customScriptField: 123,
        },
      },
    };

    const result = await store.write({
      repoRoot: tempDir,
      config,
      expectedRevision: null,
    });

    expect(result).toEqual({
      ok: true,
      config,
      revision: await statPaseoConfigPath(tempDir),
    });
    expect(await store.readForEdit(tempDir)).toEqual({
      ok: true,
      config,
      revision: await statPaseoConfigPath(tempDir),
    });
  });

  it("returns write_failed for filesystem write exceptions", async () => {
    const fileRoot = join(tempDir, "not-a-directory");
    writeFileSync(fileRoot, "file");

    const result = await store.write({
      repoRoot: fileRoot,
      config: { worktree: { setup: "npm install" } },
      expectedRevision: null,
    });

    expect(result).toEqual({
      ok: false,
      error: { code: "write_failed" },
    });
  });

  it("creates paseo.json when the file is still missing and expected revision is null", async () => {
    mkdirSync(join(tempDir, "nested"));

    const result = await store.write({
      repoRoot: join(tempDir, "nested"),
      config: { scripts: { dev: { command: "npm run dev" } } },
      expectedRevision: null,
    });

    expect(result).toEqual({
      ok: true,
      config: { scripts: { dev: { command: "npm run dev" } } },
      revision: await statPaseoConfigPath(join(tempDir, "nested")),
    });
  });
});

class ControlledFileObserver implements ProjectConfigFileObserver {
  subscribeCalls: Array<{ cwd: string; path: string }> = [];
  unsubscribeCalls: string[] = [];
  private readonly listeners = new Map<string, Set<(version: FileVersion) => void>>();
  private readonly pendingSubscribes: Array<() => void> = [];
  private readonly failRoots = new Set<string>();
  deferSubscribes = false;

  failNextFor(cwd: string): void {
    this.failRoots.add(resolve(cwd));
  }

  async subscribe(
    input: { cwd: string; path: string },
    listener: (version: FileVersion) => void,
  ): Promise<{ initial: FileVersion; unsubscribe: () => void }> {
    const normalizedCwd = resolve(input.cwd);
    this.subscribeCalls.push({ cwd: normalizedCwd, path: input.path });
    if (this.failRoots.has(normalizedCwd)) {
      throw new Error(`watch failed for ${normalizedCwd}`);
    }
    if (this.deferSubscribes) {
      await new Promise<void>((done) => this.pendingSubscribes.push(done));
    }
    let set = this.listeners.get(normalizedCwd);
    if (!set) {
      set = new Set();
      this.listeners.set(normalizedCwd, set);
    }
    set.add(listener);
    return {
      initial: { status: "missing", cwd: normalizedCwd, path: input.path },
      unsubscribe: () => {
        this.unsubscribeCalls.push(normalizedCwd);
        this.listeners.get(normalizedCwd)?.delete(listener);
        if (this.listeners.get(normalizedCwd)?.size === 0) {
          this.listeners.delete(normalizedCwd);
        }
      },
    };
  }

  releasePendingSubscribes(): void {
    for (const done of this.pendingSubscribes.splice(0)) {
      done();
    }
  }

  emitChange(cwd: string): void {
    const normalizedCwd = resolve(cwd);
    const set = this.listeners.get(normalizedCwd);
    if (!set || set.size === 0) {
      throw new Error(`No active watcher for ${normalizedCwd}`);
    }
    for (const listener of Array.from(set)) {
      listener({ status: "missing", cwd: normalizedCwd, path: "paseo.json" });
    }
  }

  activeWatchCount(cwd: string): number {
    return this.listeners.get(resolve(cwd))?.size ?? 0;
  }
}

async function countFilesystemRequests<T>(action: () => Promise<T>): Promise<{
  result: T;
  fsRequests: number;
}> {
  let fsRequests = 0;
  const hook = createHook({
    init(_id, type) {
      if (type.startsWith("FSREQ")) fsRequests += 1;
    },
  }).enable();
  try {
    const result = await action();
    return { result, fsRequests };
  } finally {
    hook.disable();
  }
}

async function waitUntilWatchedReady(store: ProjectConfigStore, root: string): Promise<void> {
  await vi.waitFor(async () => {
    const probe = await countFilesystemRequests(() => store.readForProjection(root));
    expect(probe.fsRequests).toBe(0);
  });
}

describe("ProjectConfigStore observation and projection", () => {
  const dirs: string[] = [];
  const stores: ProjectConfigStore[] = [];

  function makeRoot(prefix = "project-config-store-"): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  function makeStore(fileObserver: ProjectConfigFileObserver): ProjectConfigStore {
    const store = new ProjectConfigStore({ fileObserver });
    stores.push(store);
    return store;
  }

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.dispose();
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("performs 0 filesystem syscalls on repeated readForProjection for watched roots with and without paseo.json", async () => {
    const withConfig = makeRoot();
    const withoutConfig = makeRoot();
    writeFileSync(
      join(withConfig, "paseo.json"),
      JSON.stringify({ scripts: { dev: { command: "npm run dev" } } }),
    );
    const observer = new ControlledFileObserver();
    const store = makeStore(observer);

    const changes: string[] = [];
    const unsubWith = store.observe({ repoRoot: withConfig, onChange: () => changes.push("with") });
    const unsubWithout = store.observe({
      repoRoot: withoutConfig,
      onChange: () => changes.push("without"),
    });
    await waitUntilWatchedReady(store, withConfig);
    await waitUntilWatchedReady(store, withoutConfig);

    expect(changes).toEqual([]);

    const measured = await countFilesystemRequests(async () => {
      const results = [];
      for (let i = 0; i < 20; i += 1) {
        results.push(await store.readForProjection(withConfig));
        results.push(await store.readForProjection(withoutConfig));
      }
      return results;
    });

    expect(measured.fsRequests).toBe(0);
    expect(measured.result[0]).toEqual({
      ok: true,
      config: { scripts: { dev: { command: "npm run dev" } } },
    });
    expect(measured.result[1]).toEqual({ ok: true, config: null });

    unsubWith();
    unsubWithout();
  });

  it("does not fire a spurious connect-time onChange burst for already-cached unchanged paseo.json", async () => {
    const root = makeRoot();
    writeFileSync(
      join(root, "paseo.json"),
      JSON.stringify({ scripts: { api: { type: "service", command: "npm run api" } } }),
    );
    const observer = new ControlledFileObserver();
    const store = makeStore(observer);

    const initial = await store.readForProjection(root);
    expect(initial).toEqual({
      ok: true,
      config: { scripts: { api: { type: "service", command: "npm run api" } } },
    });

    const changes: number[] = [];
    const unsub1 = store.observe({ repoRoot: root, onChange: () => changes.push(1) });
    await waitUntilWatchedReady(store, root);
    const unsub2 = store.observe({ repoRoot: root, onChange: () => changes.push(2) });
    await store.read(root);

    expect(observer.subscribeCalls).toHaveLength(1);
    expect(changes).toEqual([]);

    unsub1();
    expect(observer.unsubscribeCalls).toEqual([]);
    unsub2();
    expect(observer.unsubscribeCalls).toEqual([root]);
  });

  it("reloads and fires onChange on external create, edit, invalid JSON, repair, and delete on a watched root", async () => {
    const root = makeRoot();
    const configPath = join(root, "paseo.json");
    const observer = new ControlledFileObserver();
    const store = makeStore(observer);

    let notifications = 0;
    const unsub = store.observe({
      repoRoot: root,
      onChange: () => {
        notifications += 1;
      },
    });
    await waitUntilWatchedReady(store, root);
    expect(notifications).toBe(0);
    expect(await store.readForProjection(root)).toEqual({ ok: true, config: null });

    // Create
    writeConfigFile(configPath, JSON.stringify({ scripts: { dev: { command: "npm run dev" } } }));
    observer.emitChange(root);
    await vi.waitFor(() => expect(notifications).toBe(1));
    expect(await store.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { dev: { command: "npm run dev" } } },
    });

    // No-op watcher ping (unchanged content) does not re-notify; store.read() queues behind the reload.
    observer.emitChange(root);
    await store.read(root);
    expect(notifications).toBe(1);

    // Edit
    writeConfigFile(configPath, JSON.stringify({ scripts: { web: { command: "npm run web" } } }));
    observer.emitChange(root);
    await vi.waitFor(() => expect(notifications).toBe(2));
    expect(await store.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
    });

    // Invalid JSON
    writeConfigFile(configPath, "{ broken json");
    observer.emitChange(root);
    await vi.waitFor(() => expect(notifications).toBe(3));
    const invalid = await store.readForProjection(root);
    expect(invalid.ok).toBe(false);

    // Repair
    writeConfigFile(configPath, JSON.stringify({ scripts: { web: { command: "npm run web" } } }));
    observer.emitChange(root);
    await vi.waitFor(() => expect(notifications).toBe(4));
    expect(await store.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
    });

    // Delete
    await rm(configPath);
    observer.emitChange(root);
    await vi.waitFor(() => expect(notifications).toBe(5));
    expect(await store.readForProjection(root)).toEqual({ ok: true, config: null });

    unsub();
  });

  it("detects deletion racing between initial readForProjection and observe() setup", async () => {
    const root = makeRoot();
    const configPath = join(root, "paseo.json");
    writeFileSync(configPath, JSON.stringify({ scripts: { dev: { command: "npm run dev" } } }));
    const observer = new ControlledFileObserver();
    observer.deferSubscribes = true;
    const store = makeStore(observer);

    // Initial cold projection caches the existing config.
    expect(await store.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { dev: { command: "npm run dev" } } },
    });

    let notifications = 0;
    const unsub = store.observe({
      repoRoot: root,
      onChange: () => {
        notifications += 1;
      },
    });

    // File is removed BEFORE watch subscription settles (the old missing-file TOCTOU gap).
    await rm(configPath);
    observer.releasePendingSubscribes();
    await vi.waitFor(() => expect(notifications).toBe(1));
    expect(await store.readForProjection(root)).toEqual({ ok: true, config: null });

    unsub();
  });

  it("detects deletion racing while an in-flight read is still running on a watched root", async () => {
    const root = makeRoot();
    const configPath = join(root, "paseo.json");
    writeFileSync(configPath, JSON.stringify({ scripts: { dev: { command: "npm run dev" } } }));
    const observer = new ControlledFileObserver();
    const store = makeStore(observer);

    let notifications = 0;
    const unsub = store.observe({
      repoRoot: root,
      onChange: () => {
        notifications += 1;
      },
    });
    await waitUntilWatchedReady(store, root);

    // Start a fresh disk read and simultaneously delete the file + emit watch change so
    // reload cannot coalesce onto the stale in-flight read.
    const inFlightRead = store.read(root);
    await rm(configPath);
    observer.emitChange(root);
    await inFlightRead;

    await vi.waitFor(async () => {
      expect(await store.readForProjection(root)).toEqual({ ok: true, config: null });
    });
    expect(notifications).toBe(1);

    unsub();
  });

  it("updates cache and notifies observers immediately on write() without duplicating on watcher echo", async () => {
    const root = makeRoot();
    writeFileSync(
      join(root, "paseo.json"),
      JSON.stringify({ scripts: { api: { command: "npm run api" } } }),
    );
    const observer = new ControlledFileObserver();
    const store = makeStore(observer);

    let notifications = 0;
    const unsub = store.observe({
      repoRoot: root,
      onChange: () => {
        notifications += 1;
      },
    });
    await waitUntilWatchedReady(store, root);
    expect(notifications).toBe(0);

    const before = await store.readForEdit(root);
    if (!before.ok) throw new Error("expected readable config");
    const written = await store.write({
      repoRoot: root,
      config: { scripts: { web: { command: "npm run web" } } },
      expectedRevision: before.revision,
    });
    expect(written.ok).toBe(true);
    expect(notifications).toBe(1);

    const measured = await countFilesystemRequests(() => store.readForProjection(root));
    expect(measured.fsRequests).toBe(0);
    expect(measured.result).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
    });

    // Delayed OS watcher event for the rename must not trigger a duplicate notification.
    // Queuing store.read() behind the reload guarantees the echo finishes before asserting.
    observer.emitChange(root);
    await store.read(root);
    expect(notifications).toBe(1);

    unsub();
  });

  it("read() and readForEdit() still verify disk inside the watcher debounce window and notify observers", async () => {
    const root = makeRoot();
    const configPath = join(root, "paseo.json");
    writeConfigFile(configPath, JSON.stringify({ scripts: { api: { command: "npm run api" } } }));
    const observer = new ControlledFileObserver();
    const store = makeStore(observer);

    let notifications = 0;
    const unsub = store.observe({
      repoRoot: root,
      onChange: () => {
        notifications += 1;
      },
    });
    await waitUntilWatchedReady(store, root);

    // External edit happens BEFORE the watcher emits any event.
    writeConfigFile(configPath, JSON.stringify({ scripts: { web: { command: "npm run web" } } }));

    const freshEdit = await store.readForEdit(root);
    expect(freshEdit).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
      revision: await statPaseoConfigPath(root),
    });
    expect(notifications).toBe(1);

    // Second external edit verified through read().
    writeConfigFile(
      configPath,
      JSON.stringify({ scripts: { worker: { command: "npm run worker" } } }),
    );
    const freshRuntime = await store.read(root);
    expect(freshRuntime).toEqual({
      ok: true,
      config: { scripts: { worker: { command: "npm run worker" } } },
    });
    expect(notifications).toBe(2);

    // Late watcher event matching already-observed state does not double-notify.
    // Queuing store.read() behind the reload guarantees the echo finishes before asserting.
    observer.emitChange(root);
    await store.read(root);
    expect(notifications).toBe(2);

    unsub();
  });

  it("falls back to disk reads for unwatched roots and when watch setup fails", async () => {
    const unwatched = makeRoot();
    const failedWatch = makeRoot();
    const missingDir = join(makeRoot(), "does-not-exist");

    writeConfigFile(
      join(unwatched, "paseo.json"),
      JSON.stringify({ scripts: { api: { command: "npm run api" } } }),
    );
    writeConfigFile(
      join(failedWatch, "paseo.json"),
      JSON.stringify({ scripts: { api: { command: "npm run api" } } }),
    );

    const observer = new ControlledFileObserver();
    observer.failNextFor(failedWatch);
    observer.failNextFor(missingDir);
    const store = makeStore(observer);

    const unsubFailed = store.observe({ repoRoot: failedWatch, onChange: () => undefined });
    const unsubMissing = store.observe({ repoRoot: missingDir, onChange: () => undefined });
    await vi.waitFor(() => expect(observer.subscribeCalls).toHaveLength(2));

    expect(await store.readForProjection(unwatched)).toEqual({
      ok: true,
      config: { scripts: { api: { command: "npm run api" } } },
    });
    expect(await store.readForProjection(failedWatch)).toEqual({
      ok: true,
      config: { scripts: { api: { command: "npm run api" } } },
    });
    expect(await store.readForProjection(missingDir)).toEqual({ ok: true, config: null });

    // Editing both unwatched and watch-failed roots is picked up without pinning stale data.
    writeConfigFile(
      join(unwatched, "paseo.json"),
      JSON.stringify({ scripts: { web: { command: "npm run web" } } }),
    );
    writeConfigFile(
      join(failedWatch, "paseo.json"),
      JSON.stringify({ scripts: { web: { command: "npm run web" } } }),
    );

    expect(await store.readForProjection(unwatched)).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
    });
    expect(await store.readForProjection(failedWatch)).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
    });

    unsubFailed();
    unsubMissing();
  });

  it("releases an observation unsubscribed before fileObserver.subscribe settles", async () => {
    const root = makeRoot();
    const observer = new ControlledFileObserver();
    observer.deferSubscribes = true;
    const store = makeStore(observer);

    let notifications = 0;
    const unsub = store.observe({
      repoRoot: root,
      onChange: () => {
        notifications += 1;
      },
    });
    unsub();
    expect(observer.unsubscribeCalls).toEqual([]);

    observer.releasePendingSubscribes();
    await vi.waitFor(() => expect(observer.unsubscribeCalls).toEqual([root]));

    expect(observer.activeWatchCount(root)).toBe(0);
    expect(notifications).toBe(0);
  });

  it("isolates two ProjectConfigStore instances completely and supports independent dispose()", async () => {
    const root = makeRoot();
    const configPath = join(root, "paseo.json");
    writeConfigFile(configPath, JSON.stringify({ scripts: { api: { command: "npm run api" } } }));

    const observerA = new ControlledFileObserver();
    const observerB = new ControlledFileObserver();
    const storeA = makeStore(observerA);
    const storeB = makeStore(observerB);

    let changesA = 0;
    let changesB = 0;
    storeA.observe({
      repoRoot: root,
      onChange: () => {
        changesA += 1;
      },
    });
    storeB.observe({
      repoRoot: root,
      onChange: () => {
        changesB += 1;
      },
    });
    await waitUntilWatchedReady(storeA, root);
    await waitUntilWatchedReady(storeB, root);

    expect(observerA.activeWatchCount(root)).toBe(1);
    expect(observerB.activeWatchCount(root)).toBe(1);

    // Mutate disk and notify only storeA's observer: storeB still serves its own cached snapshot.
    writeConfigFile(configPath, JSON.stringify({ scripts: { web: { command: "npm run web" } } }));
    observerA.emitChange(root);
    await vi.waitFor(() => expect(changesA).toBe(1));

    expect(changesB).toBe(0);
    expect(await storeA.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
    });
    expect(await storeB.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { api: { command: "npm run api" } } },
    });

    // Disposing storeA tears down only observerA; storeB keeps watching and serving normally.
    storeA.dispose();
    expect(observerA.activeWatchCount(root)).toBe(0);
    expect(observerB.activeWatchCount(root)).toBe(1);

    observerB.emitChange(root);
    await vi.waitFor(() => expect(changesB).toBe(1));
    expect(await storeB.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { web: { command: "npm run web" } } },
    });
  });

  it("resumes reporting edits when a missing workspace returns", async () => {
    const root = join(makeRoot(), "workspace");
    const observer = new FileObserver();
    let watchError: unknown;
    const store = new ProjectConfigStore({
      fileObserver: observer,
      logger: {
        warn({ err }) {
          watchError = err;
        },
      },
    });
    stores.push(store);
    let changes = 0;
    const release = store.observe({ repoRoot: root, onChange: () => changes++ });
    try {
      expect(await store.readForProjection(root)).toEqual({ ok: true, config: null });
      await vi.waitFor(() => expect(watchError).toMatchObject({ code: "ENOENT" }));
      mkdirSync(root);
      const path = join(root, "paseo.json");
      writeFileSync(path, JSON.stringify({ scripts: { dev: { command: "first" } } }));
      await vi.waitFor(() => expect(changes).toBeGreaterThan(0), { timeout: 4000 });
      const beforeEdit = changes;
      writeFileSync(path, JSON.stringify({ scripts: { dev: { command: "second" } } }));
      await vi.waitFor(() => expect(changes).toBeGreaterThan(beforeEdit));
      await waitUntilWatchedReady(store, root);
    } finally {
      release();
      observer.dispose();
    }
  });

  it("works end-to-end with a real FileObserver on create, edit, and delete", async () => {
    const root = makeRoot();
    const configPath = join(root, "paseo.json");
    const fileObserver = new FileObserver();
    const store = makeStore(fileObserver);

    let notifications = 0;
    const unsub = store.observe({
      repoRoot: root,
      onChange: () => {
        notifications += 1;
      },
    });
    try {
      await waitUntilWatchedReady(store, root);
      expect(await store.readForProjection(root)).toEqual({ ok: true, config: null });

      writeFileSync(configPath, JSON.stringify({ scripts: { dev: { command: "npm run dev" } } }));
      await vi.waitFor(
        async () => {
          expect(notifications).toBeGreaterThanOrEqual(1);
          expect(await store.readForProjection(root)).toEqual({
            ok: true,
            config: { scripts: { dev: { command: "npm run dev" } } },
          });
        },
        { timeout: 3_000 },
      );

      const afterCreate = notifications;
      await rm(configPath);
      await vi.waitFor(
        async () => {
          expect(notifications).toBeGreaterThan(afterCreate);
          expect(await store.readForProjection(root)).toEqual({ ok: true, config: null });
        },
        { timeout: 3_000 },
      );
    } finally {
      unsub();
      fileObserver.dispose();
    }
  });

  // POSIX-only: chmod 000 does not prevent reads on Windows or as root.
  it.skipIf(isPlatform("win32") || process.getuid?.() === 0)(
    "falls back to disk checks after a failed watch reload and recovers when readable again",
    async () => {
      const root = makeRoot();
      const configPath = join(root, "paseo.json");
      writeConfigFile(configPath, JSON.stringify({ scripts: { api: { command: "npm run api" } } }));
      const observer = new ControlledFileObserver();
      const store = makeStore(observer);

      let notifications = 0;
      const unsub = store.observe({
        repoRoot: root,
        onChange: () => {
          notifications += 1;
        },
      });
      try {
        await waitUntilWatchedReady(store, root);
        expect(await store.readForProjection(root)).toEqual({
          ok: true,
          config: { scripts: { api: { command: "npm run api" } } },
        });

        chmodSync(configPath, 0o000);
        observer.emitChange(root);
        await vi.waitFor(() => expect(notifications).toBe(1));

        // Watch was demoted out of "ready": projection falls through to disk and reports the error.
        const failed = await store.readForProjection(root);
        expect(failed.ok).toBe(false);

        // Restoring permissions lets projection recover and re-enter 0-syscall cached mode.
        chmodSync(configPath, 0o644);
        writeConfigFile(
          configPath,
          JSON.stringify({ scripts: { web: { command: "npm run web" } } }),
        );
        expect(await store.readForProjection(root)).toEqual({
          ok: true,
          config: { scripts: { web: { command: "npm run web" } } },
        });
        const cached = await countFilesystemRequests(() => store.readForProjection(root));
        expect(cached.fsRequests).toBe(0);
      } finally {
        chmodSync(configPath, 0o644);
        unsub();
      }
    },
  );

  // POSIX-only: creates symlinks without Windows privileges.
  it.skipIf(isPlatform("win32"))(
    "retains disk checks when paseo.json is a symlink so retargeting or replacing it is never stale",
    async () => {
      const root = makeRoot();
      const configsDir = join(root, "configs");
      mkdirSync(configsDir);
      const devPath = join(configsDir, "dev.json");
      const prodPath = join(configsDir, "prod.json");
      const linkPath = join(root, "paseo.json");
      writeFileSync(devPath, JSON.stringify({ scripts: { dev: { command: "npm run dev" } } }));
      writeFileSync(prodPath, JSON.stringify({ scripts: { prod: { command: "npm run prod" } } }));
      symlinkSync(devPath, linkPath);

      const fileObserver = new FileObserver();
      const store = makeStore(fileObserver);
      const unsub = store.observe({ repoRoot: root, onChange: () => undefined });
      try {
        // Wait for initial watch verification to settle; symlinked paseo.json stays disk-checked.
        await store.read(root);
        expect(await store.readForProjection(root)).toEqual({
          ok: true,
          config: { scripts: { dev: { command: "npm run dev" } } },
        });

        // Retargeting the symlink changes the workspace root (not configs/), yet projection sees it.
        await rm(linkPath);
        symlinkSync(prodPath, linkPath);
        expect(await store.readForProjection(root)).toEqual({
          ok: true,
          config: { scripts: { prod: { command: "npm run prod" } } },
        });

        // Replacing the symlink with a regular file is also seen even though FileObserver watched dev.json.
        await rm(linkPath);
        writeFileSync(
          linkPath,
          JSON.stringify({ scripts: { direct: { command: "npm run direct" } } }),
        );
        expect(await store.readForProjection(root)).toEqual({
          ok: true,
          config: { scripts: { direct: { command: "npm run direct" } } },
        });
      } finally {
        unsub();
        fileObserver.dispose();
      }
    },
  );

  // POSIX-only: Windows locks an actively watched directory against rename.
  it.skipIf(isPlatform("win32"))(
    "reloads and keeps watching when a watched workspace directory is renamed and recreated",
    async () => {
      const parent = makeRoot("project-config-replace-");
      const root = join(parent, "repo");
      const moved = join(parent, "repo-old");
      mkdirSync(root);
      writeConfigFile(
        join(root, "paseo.json"),
        JSON.stringify({ scripts: { oldScript: { command: "npm run old" } } }),
      );

      const fileObserver = new FileObserver();
      const store = makeStore(fileObserver);
      let notifications = 0;
      const unsub = store.observe({
        repoRoot: root,
        onChange: () => {
          notifications += 1;
        },
      });
      try {
        await waitUntilWatchedReady(store, root);
        expect(await store.readForProjection(root)).toEqual({
          ok: true,
          config: { scripts: { oldScript: { command: "npm run old" } } },
        });

        await rename(root, moved);
        mkdirSync(root);
        writeConfigFile(
          join(root, "paseo.json"),
          JSON.stringify({ scripts: { newScript: { command: "npm run new" } } }),
        );

        await vi.waitFor(
          async () => {
            expect(notifications).toBeGreaterThanOrEqual(1);
            expect(await store.readForProjection(root)).toEqual({
              ok: true,
              config: { scripts: { newScript: { command: "npm run new" } } },
            });
          },
          { timeout: 3_000 },
        );

        const afterReplace = notifications;
        writeConfigFile(
          join(root, "paseo.json"),
          JSON.stringify({ scripts: { followUp: { command: "npm run followup" } } }),
        );
        await vi.waitFor(
          async () => {
            expect(notifications).toBeGreaterThan(afterReplace);
            expect(await store.readForProjection(root)).toEqual({
              ok: true,
              config: { scripts: { followUp: { command: "npm run followup" } } },
            });
          },
          { timeout: 3_000 },
        );
      } finally {
        unsub();
        fileObserver.dispose();
      }
    },
  );

  it("notifies passive onChanged listeners without installing filesystem watches", async () => {
    const root = makeRoot();
    const configPath = join(root, "paseo.json");
    writeConfigFile(configPath, JSON.stringify({ scripts: { api: { command: "npm run api" } } }));
    const observer = new ControlledFileObserver();
    const store = makeStore(observer);

    const changedRoots: string[] = [];
    const unsubscribeChanged = store.onChanged((repoRoot) => {
      changedRoots.push(repoRoot);
    });
    expect(observer.subscribeCalls).toHaveLength(0);

    const unsubWatch = store.observe({ repoRoot: root, onChange: () => undefined });
    try {
      await waitUntilWatchedReady(store, root);
      expect(observer.subscribeCalls).toHaveLength(1);
      expect(changedRoots).toEqual([]);

      writeConfigFile(configPath, JSON.stringify({ scripts: { web: { command: "npm run web" } } }));
      observer.emitChange(root);
      await vi.waitFor(() => expect(changedRoots).toEqual([resolve(root)]));

      unsubscribeChanged();
      writeConfigFile(
        configPath,
        JSON.stringify({ scripts: { build: { command: "npm run build" } } }),
      );
      observer.emitChange(root);
      await vi.waitFor(async () => {
        expect(await store.readForProjection(root)).toEqual({
          ok: true,
          config: { scripts: { build: { command: "npm run build" } } },
        });
      });
      expect(changedRoots).toEqual([resolve(root)]);

      const afterDispose: string[] = [];
      store.onChanged((repoRoot) => {
        afterDispose.push(repoRoot);
      });
      store.dispose();
      const postDisposeUnsub = store.onChanged((repoRoot) => {
        afterDispose.push(repoRoot);
      });
      postDisposeUnsub();
      expect(afterDispose).toEqual([]);
    } finally {
      unsubWatch();
    }
  });
});

interface Gate {
  entered: Promise<void>;
  markEntered: () => void;
  release: () => void;
  wait: Promise<void>;
}

function createGate(): Gate {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((res) => {
    markEntered = res;
  });
  const wait = new Promise<void>((res) => {
    release = res;
  });
  return { entered, markEntered, release, wait };
}

describe("ProjectConfigStore read budget timeouts and abandoned queue cancellation", () => {
  let tempDir: string;
  const stores: ProjectConfigStore[] = [];
  const gates: Gate[] = [];

  function makeGatedStore(
    gatedRoots: Map<string, Gate>,
    started: string[],
    fileObserver: ProjectConfigFileObserver = {
      async subscribe() {
        throw new Error("unused");
      },
    },
  ): ProjectConfigStore {
    const store = new ProjectConfigStore({
      fileObserver,
      lstat: async (configPath) => {
        const root = resolve(dirname(configPath));
        started.push(root);
        const gate = gatedRoots.get(root);
        if (gate) {
          gate.markEntered();
          await gate.wait;
        }
        return lstat(configPath);
      },
    });
    stores.push(store);
    return store;
  }

  function makeDir(name: string, config?: Record<string, unknown>): string {
    const dir = resolve(join(tempDir, name));
    mkdirSync(dir, { recursive: true });
    if (config) {
      writeConfigFile(join(dir, "paseo.json"), JSON.stringify(config));
    }
    return dir;
  }

  function trackGate(gatedRoots: Map<string, Gate>, root: string): Gate {
    const gate = createGate();
    gatedRoots.set(root, gate);
    gates.push(gate);
    return gate;
  }

  function createHarness(
    fileObserver: ProjectConfigFileObserver = {
      async subscribe() {
        throw new Error("unused");
      },
    },
  ) {
    const started: string[] = [];
    const gatedRoots = new Map<string, Gate>();
    const store = makeGatedStore(gatedRoots, started, fileObserver);

    async function occupyFilesystemSlots() {
      const slow1 = makeDir("slow-1");
      const slow2 = makeDir("slow-2");
      const gate1 = trackGate(gatedRoots, slow1);
      const gate2 = trackGate(gatedRoots, slow2);
      const occupiedReads = [store.readForProjection(slow1), store.readForProjection(slow2)];
      await Promise.all([gate1.entered, gate2.entered]);
      return {
        occupiedRoots: [slow1, slow2],
        occupiedReads,
        releaseSlots: () => {
          gate1.release();
          gate2.release();
        },
      };
    }

    return { store, started, gatedRoots, occupyFilesystemSlots };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), "paseo-config-timeout-test-")));
  });

  afterEach(() => {
    for (const gate of gates.splice(0)) {
      gate.release();
    }
    for (const store of stores.splice(0)) {
      store.dispose();
    }
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("skips queued filesystem loads once all waiting callers have timed out", async () => {
    const queued = makeDir("queued-abandoned", { scripts: { queued: { command: "echo queued" } } });
    const probe = makeDir("probe", { scripts: { probe: { command: "echo probe" } } });
    const { store, started, occupyFilesystemSlots } = createHarness();
    const { occupiedRoots, occupiedReads, releaseSlots } = await occupyFilesystemSlots();

    const p3 = store.readForProjection(queued);

    await vi.advanceTimersByTimeAsync(5_000);
    const [r1, r2, r3] = await Promise.all([...occupiedReads, p3]);
    expect(r1).toMatchObject({ ok: false, error: expect.any(ProjectConfigUnavailableError) });
    expect(r2).toMatchObject({ ok: false, error: expect.any(ProjectConfigUnavailableError) });
    expect(r3).toMatchObject({ ok: false, error: expect.any(ProjectConfigUnavailableError) });

    releaseSlots();

    // Draining a fresh root through FIFO pLimit(2) guarantees queued's slot has passed.
    expect(await store.readForProjection(probe)).toEqual({
      ok: true,
      config: { scripts: { probe: { command: "echo probe" } } },
    });
    expect(started).toEqual([...occupiedRoots, probe]);

    // A subsequent fresh read for the previously abandoned root still loads from disk.
    expect(await store.readForProjection(queued)).toEqual({
      ok: true,
      config: { scripts: { queued: { command: "echo queued" } } },
    });
    expect(started).toEqual([...occupiedRoots, probe, queued]);
  });

  it("runs a queued read when one coalesced caller times out while another remains active", async () => {
    const shared = makeDir("shared", { scripts: { shared: { command: "echo shared" } } });
    const { store, started, occupyFilesystemSlots } = createHarness();
    const { occupiedRoots, occupiedReads, releaseSlots } = await occupyFilesystemSlots();

    const caller1 = store.readForProjection(shared);
    await vi.advanceTimersByTimeAsync(2_000);
    const caller2 = store.readForProjection(shared);

    await vi.advanceTimersByTimeAsync(3_000);
    const [r1, r2, firstResult] = await Promise.all([...occupiedReads, caller1]);
    expect(r1).toMatchObject({ ok: false, error: expect.any(ProjectConfigUnavailableError) });
    expect(r2).toMatchObject({ ok: false, error: expect.any(ProjectConfigUnavailableError) });
    expect(firstResult).toMatchObject({
      ok: false,
      error: expect.any(ProjectConfigUnavailableError),
    });

    releaseSlots();

    expect(await caller2).toEqual({
      ok: true,
      config: { scripts: { shared: { command: "echo shared" } } },
    });
    expect(started).toEqual([...occupiedRoots, shared]);
  });

  it("skips a coalesced queued read once every coalesced caller has timed out", async () => {
    const shared = makeDir("shared", { scripts: { shared: { command: "echo shared" } } });
    const probe = makeDir("probe", { scripts: { probe: { command: "echo probe" } } });
    const { store, started, occupyFilesystemSlots } = createHarness();
    const { occupiedRoots, occupiedReads, releaseSlots } = await occupyFilesystemSlots();

    const caller1 = store.readForProjection(shared);
    await vi.advanceTimersByTimeAsync(2_000);
    const caller2 = store.readForProjection(shared);

    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([...occupiedReads, caller1]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await caller2).toMatchObject({
      ok: false,
      error: expect.any(ProjectConfigUnavailableError),
    });

    releaseSlots();

    expect(await store.readForProjection(probe)).toEqual({
      ok: true,
      config: { scripts: { probe: { command: "echo probe" } } },
    });
    expect(started).toEqual([...occupiedRoots, probe]);
  });

  it("revives a queued read when a new caller arrives after the first timed out before a slot opens", async () => {
    const shared = makeDir("shared", { scripts: { shared: { command: "echo shared" } } });
    const { store, started, occupyFilesystemSlots } = createHarness();
    const { occupiedRoots, occupiedReads, releaseSlots } = await occupyFilesystemSlots();

    const caller1 = store.readForProjection(shared);
    await vi.advanceTimersByTimeAsync(5_000);
    const [, , firstResult] = await Promise.all([...occupiedReads, caller1]);
    expect(firstResult).toMatchObject({
      ok: false,
      error: expect.any(ProjectConfigUnavailableError),
    });

    // A second caller joins while the queued entry is still waiting on pLimit(2).
    const caller2 = store.readForProjection(shared);
    releaseSlots();

    expect(await caller2).toEqual({
      ok: true,
      config: { scripts: { shared: { command: "echo shared" } } },
    });
    expect(started).toEqual([...occupiedRoots, shared]);
  });

  it("keeps last-known snapshot on projection timeout while read() reports ProjectConfigUnavailableError", async () => {
    const root = makeDir("cached", { scripts: { dev: { command: "npm run dev" } } });
    const { store, gatedRoots } = createHarness();

    expect(await store.readForProjection(root)).toEqual({
      ok: true,
      config: { scripts: { dev: { command: "npm run dev" } } },
    });

    const gate = trackGate(gatedRoots, root);
    const proj = store.readForProjection(root);
    const fresh = store.read(root);
    await gate.entered;

    await vi.advanceTimersByTimeAsync(5_000);
    expect(await proj).toEqual({
      ok: true,
      config: { scripts: { dev: { command: "npm run dev" } } },
    });
    expect(await fresh).toMatchObject({
      ok: false,
      error: expect.any(ProjectConfigUnavailableError),
    });
  });

  it("still delivers a warm watch edit once slots free after a reload timeout without another read or event", async () => {
    vi.useRealTimers();
    const watched = makeDir("watched", { scripts: { old: { command: "echo old" } } });
    const probe = makeDir("probe", { scripts: { probe: { command: "echo probe" } } });
    const observer = new ControlledFileObserver();
    const { store, occupyFilesystemSlots } = createHarness(observer);

    let changeCount = 0;
    const unsub = store.observe({
      repoRoot: watched,
      onChange: () => {
        changeCount += 1;
      },
    });
    try {
      await waitUntilWatchedReady(store, watched);
      expect(changeCount).toBe(0);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { occupiedReads, releaseSlots } = await occupyFilesystemSlots();

      writeConfigFile(
        join(watched, "paseo.json"),
        JSON.stringify({ scripts: { updated: { command: "echo updated" } } }),
      );
      observer.emitChange(watched);

      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.all(occupiedReads);
      expect(changeCount).toBe(0);

      releaseSlots();
      // Draining a fresh root through FIFO pLimit(2) guarantees the queued reload has completed.
      expect(await store.readForProjection(probe)).toEqual({
        ok: true,
        config: { scripts: { probe: { command: "echo probe" } } },
      });

      expect(changeCount).toBe(1);
      const measured = await countFilesystemRequests(() => store.readForProjection(watched));
      expect(measured.fsRequests).toBe(0);
      expect(measured.result).toEqual({
        ok: true,
        config: { scripts: { updated: { command: "echo updated" } } },
      });
    } finally {
      unsub();
    }
  });

  it("skips a queued watch reload once the watch has been released", async () => {
    const watched = makeDir("watched", { scripts: { dev: { command: "npm run dev" } } });
    const probe = makeDir("probe", { scripts: { probe: { command: "echo probe" } } });
    let markSubscribed!: () => void;
    const subscribed = new Promise<void>((res) => {
      markSubscribed = res;
    });
    const observer: ProjectConfigFileObserver = {
      async subscribe(input) {
        markSubscribed();
        return {
          initial: { status: "missing", cwd: resolve(input.cwd), path: input.path },
          unsubscribe: () => undefined,
        };
      },
    };
    const { store, started, occupyFilesystemSlots } = createHarness(observer);
    const { occupiedRoots, occupiedReads, releaseSlots } = await occupyFilesystemSlots();

    const unsub = store.observe({ repoRoot: watched, onChange: () => undefined });
    await subscribed;
    // Queue a read behind the reload so release happens after reload enters pending, before slots open.
    const behindReload = store.readForProjection(watched);
    unsub();

    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([...occupiedReads, behindReload]);
    releaseSlots();

    expect(await store.readForProjection(probe)).toEqual({
      ok: true,
      config: { scripts: { probe: { command: "echo probe" } } },
    });
    expect(started).toEqual([...occupiedRoots, probe]);
  });
});
