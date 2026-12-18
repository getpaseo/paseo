import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { createTempDir } from "../../../../../test-utils/temp-dir.js";
import { writeFileAtomic } from "../../../../atomic-file.js";
import { hasManagedBridge, provisionLocalBridge } from "./bridge-provisioning.js";

const MANAGED_PACKAGE = JSON.stringify({
  name: "paseo-managed-bridge",
  private: true,
  type: "module",
  exports: { "./server": "./server.js" },
});

async function createBridgeFixtures(root: string): Promise<{ source: string; state: string }> {
  const source = path.join(root, "source.js");
  const state = path.join(root, "state.mjs");
  await writeFile(source, "export default { id: 'paseo' };");
  await writeFile(state, "export const state = new Map();");
  return { source, state };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test("installs a watched plugin without changing existing OpenCode configuration", async () => {
  const root = await createTempDir("paseo-opencode-provision-");
  const { source } = await createBridgeFixtures(root);
  const config = path.join(root, "opencode.json");
  await writeFile(config, '{"plugins":["existing"]}\n');

  expect(await hasManagedBridge(root)).toBe(false);
  await Promise.all([
    provisionLocalBridge({ configDirectory: root, artifact: source }),
    provisionLocalBridge({ configDirectory: root, artifact: source }),
  ]);
  expect(await hasManagedBridge(root)).toBe(true);
  const manifest = path.join(root, "plugins/paseo-managed-bridge/package.json");
  const formatted = `${JSON.stringify(JSON.parse(await readFile(manifest, "utf8")), null, 2)}\n`;
  await writeFile(manifest, formatted);
  expect(await hasManagedBridge(root)).toBe(true);
  await provisionLocalBridge({ configDirectory: root, artifact: source });
  expect(await readFile(manifest, "utf8")).toBe(formatted);
  expect(await readFile(config, "utf8")).toBe('{"plugins":["existing"]}\n');
  expect(await readFile(path.join(root, "plugins/paseo-managed-bridge/state.mjs"), "utf8")).toBe(
    "export const state = new Map();",
  );
  expect(
    await readFile(path.join(root, "plugins/paseo-managed-bridge/server.js"), "utf8"),
  ).toContain("id: 'paseo'");
}, 30_000);

test("waits for a delayed managed manifest beyond writeFileAtomic's 500ms-exceeding Windows window", async () => {
  const root = await createTempDir("paseo-opencode-delayed-manifest-");
  const { source } = await createBridgeFixtures(root);
  const bridgeDir = path.join(root, "plugins", "paseo-managed-bridge");
  await mkdir(bridgeDir, { recursive: true });

  const writer = (async () => {
    await delay(700);
    await writeFileAtomic(path.join(bridgeDir, "package.json"), MANAGED_PACKAGE);
  })();

  await expect(
    provisionLocalBridge({ configDirectory: root, artifact: source }),
  ).resolves.toBeUndefined();
  await writer;

  expect(await hasManagedBridge(root)).toBe(true);
  expect(await readFile(path.join(bridgeDir, "state.mjs"), "utf8")).toBe(
    "export const state = new Map();",
  );
  expect(await readFile(path.join(bridgeDir, "server.js"), "utf8")).toContain("id: 'paseo'");
}, 30_000);

test("rejects an existing unmanaged directory with a non-Paseo package.json", async () => {
  const root = await createTempDir("paseo-opencode-unmanaged-pkg-");
  const { source } = await createBridgeFixtures(root);
  const bridgeDir = path.join(root, "plugins", "paseo-managed-bridge");
  await mkdir(bridgeDir, { recursive: true });
  await writeFile(path.join(bridgeDir, "package.json"), JSON.stringify({ name: "third-party" }));

  await expect(provisionLocalBridge({ configDirectory: root, artifact: source })).rejects.toThrow(
    `Cannot install OpenCode bridge: ${bridgeDir} is not managed by Paseo`,
  );
}, 30_000);

test("rejects an empty unmanaged directory once the manifest retry budget expires", async () => {
  const root = await createTempDir("paseo-opencode-unmanaged-empty-");
  const { source } = await createBridgeFixtures(root);
  const bridgeDir = path.join(root, "plugins", "paseo-managed-bridge");
  await mkdir(bridgeDir, { recursive: true });

  let elapsed = 0;
  await expect(
    provisionLocalBridge(
      { configDirectory: root, artifact: source },
      {
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
        },
      },
    ),
  ).rejects.toThrow(`Cannot install OpenCode bridge: ${bridgeDir} is not managed by Paseo`);

  expect(elapsed).toBeGreaterThanOrEqual(2500);
}, 30_000);

test("recovers cleanly when an earlier concurrent provision attempt fails", async () => {
  const root = await createTempDir("paseo-opencode-recover-");
  const { source } = await createBridgeFixtures(root);
  const missingSource = path.join(root, "missing.js");
  const variantDir = path.join(root, ".", "nested", "..");

  await expect(
    provisionLocalBridge({ configDirectory: root, artifact: missingSource }),
  ).rejects.toThrow();

  await Promise.all([
    provisionLocalBridge({ configDirectory: root, artifact: source }),
    provisionLocalBridge({ configDirectory: variantDir, artifact: source }),
  ]);

  expect(await hasManagedBridge(root)).toBe(true);
}, 30_000);

test("serializes concurrent in-process calls per normalized directory", async () => {
  const root = await createTempDir("paseo-opencode-serialize-");
  const { source } = await createBridgeFixtures(root);
  const updatedSource = path.join(root, "source-v2.js");
  await writeFile(updatedSource, "export default { id: 'paseo', version: 2 };");
  const firstDir = path.join(root, "config");
  const secondDir = path.join(root, "config", "nested", "..");
  const firstEntered = createDeferred();
  const releaseFirst = createDeferred();
  let active = 0;
  let maxActive = 0;
  const events: string[] = [];

  const trackedRuntime = (label: string, onEnter?: () => Promise<void>) => ({
    mkdir: async (dirPath: string, options?: { recursive?: boolean }) => {
      if (!options?.recursive) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start:${label}`);
        await onEnter?.();
      }
      return mkdir(dirPath, options);
    },
    writeFileAtomic: async (filePath: string, data: string | Uint8Array) => {
      events.push(`write:${label}:${path.basename(filePath)}`);
      await writeFileAtomic(filePath, data);
      if (path.basename(filePath) === "server.js") {
        events.push(`end:${label}`);
        active -= 1;
      }
    },
  });

  const first = provisionLocalBridge(
    { configDirectory: firstDir, artifact: source },
    trackedRuntime("first", async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    }),
  );

  await firstEntered.promise;
  const second = provisionLocalBridge(
    { configDirectory: secondDir, artifact: updatedSource },
    trackedRuntime("second"),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(events).toEqual(["start:first"]);

  releaseFirst.resolve();
  await Promise.all([first, second]);

  expect(maxActive).toBe(1);
  expect(active).toBe(0);
  expect(events).toEqual([
    "start:first",
    "write:first:package.json",
    "write:first:state.mjs",
    "write:first:server.js",
    "end:first",
    "start:second",
    "write:second:server.js",
    "end:second",
  ]);
  expect(await hasManagedBridge(firstDir)).toBe(true);
  expect(
    await readFile(path.join(firstDir, "plugins/paseo-managed-bridge/server.js"), "utf8"),
  ).toContain("version: 2");
}, 30_000);

test("folds directory case when serializing concurrent win32 provisioning calls", async () => {
  const root = await createTempDir("paseo-opencode-win32-case-");
  const { source } = await createBridgeFixtures(root);
  const updatedSource = path.join(root, "source-v2.js");
  await writeFile(updatedSource, "export default { id: 'paseo', version: 2 };");
  const firstDir = path.join(root, "Config");
  const secondDir = path.join(root, "config");
  const firstEntered = createDeferred();
  const releaseFirst = createDeferred();
  let active = 0;
  let maxActive = 0;
  const events: string[] = [];

  const trackedRuntime = (label: string, onEnter?: () => Promise<void>) => ({
    platform: "win32" as const,
    mkdir: async (dirPath: string, options?: { recursive?: boolean }) => {
      if (!options?.recursive) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start:${label}`);
        await onEnter?.();
      }
      return mkdir(dirPath, options);
    },
    writeFileAtomic: async (filePath: string, data: string | Uint8Array) => {
      await writeFileAtomic(filePath, data);
      if (path.basename(filePath) === "server.js") {
        events.push(`end:${label}`);
        active -= 1;
      }
    },
  });

  const first = provisionLocalBridge(
    { configDirectory: firstDir, artifact: source },
    trackedRuntime("first", async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    }),
  );

  await firstEntered.promise;
  const second = provisionLocalBridge(
    { configDirectory: secondDir, artifact: updatedSource },
    trackedRuntime("second"),
  );
  await Promise.resolve();
  await Promise.resolve();
  expect(events).toEqual(["start:first"]);

  releaseFirst.resolve();
  await Promise.all([first, second]);

  expect(maxActive).toBe(1);
  expect(active).toBe(0);
  expect(events).toEqual(["start:first", "end:first", "start:second", "end:second"]);
}, 30_000);

test.each(["ENOENT", "EPERM", "EACCES", "EBUSY"] as const)(
  "retries %s when reading managed manifest within the >=2500ms budget",
  async (code) => {
    const root = await createTempDir("paseo-opencode-manifest-retry-");
    const { source } = await createBridgeFixtures(root);
    const bridgeDir = path.join(root, "plugins", "paseo-managed-bridge");
    await mkdir(bridgeDir, { recursive: true });
    await writeFile(path.join(bridgeDir, "package.json"), MANAGED_PACKAGE);

    let elapsed = 0;
    let attempts = 0;
    await provisionLocalBridge(
      { configDirectory: root, artifact: source },
      {
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
        },
        readTextFile: async (filePath) => {
          attempts += 1;
          if (elapsed < 1500) {
            throw Object.assign(new Error("transient manifest error"), { code });
          }
          return readFile(filePath, "utf8");
        },
      },
    );

    expect(elapsed).toBeGreaterThanOrEqual(1500);
    expect(attempts).toBeGreaterThan(1);
    expect(await hasManagedBridge(root)).toBe(true);
  },
  30_000,
);

test("gives readManagedManifest at least a 2500ms retry budget before failing", async () => {
  const root = await createTempDir("paseo-opencode-manifest-budget-");
  const { source } = await createBridgeFixtures(root);
  const bridgeDir = path.join(root, "plugins", "paseo-managed-bridge");
  await mkdir(bridgeDir, { recursive: true });

  let elapsed = 0;
  await expect(
    provisionLocalBridge(
      { configDirectory: root, artifact: source },
      {
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
        },
        readTextFile: async () => {
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      },
    ),
  ).rejects.toThrow(`Cannot install OpenCode bridge: ${bridgeDir} is not managed by Paseo`);

  expect(elapsed).toBeGreaterThanOrEqual(2500);
}, 30_000);

test.each(["EPERM", "EACCES", "EBUSY"] as const)(
  "retries transient %s errors on state.mjs and server.js reads without rewriting unchanged files",
  async (code) => {
    const root = await createTempDir("paseo-opencode-file-lock-");
    const { source } = await createBridgeFixtures(root);
    await provisionLocalBridge({ configDirectory: root, artifact: source });

    const bridgeDir = path.join(root, "plugins", "paseo-managed-bridge");
    const stateTarget = path.join(bridgeDir, "state.mjs");
    const serverTarget = path.join(bridgeDir, "server.js");
    const failuresLeft = new Map<string, number>([
      [stateTarget, 2],
      [serverTarget, 2],
    ]);
    const writes: string[] = [];
    let elapsed = 0;

    await provisionLocalBridge(
      { configDirectory: root, artifact: source },
      {
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
        },
        readBinaryFile: async (filePath) => {
          const remaining = failuresLeft.get(filePath) ?? 0;
          if (remaining > 0) {
            failuresLeft.set(filePath, remaining - 1);
            throw Object.assign(new Error("file locked"), { code });
          }
          return readFile(filePath);
        },
        writeFileAtomic: async (filePath, data) => {
          writes.push(filePath);
          await writeFileAtomic(filePath, data);
        },
      },
    );

    expect(writes).toEqual([]);
    expect(elapsed).toBeGreaterThan(0);
  },
  30_000,
);

test("rejects when existing state.mjs differs from the incoming bridge state", async () => {
  const root = await createTempDir("paseo-opencode-state-mismatch-");
  const { source } = await createBridgeFixtures(root);
  await provisionLocalBridge({ configDirectory: root, artifact: source });

  const stateTarget = path.join(root, "plugins", "paseo-managed-bridge", "state.mjs");
  await writeFile(path.join(root, "state.mjs"), "export const state = new Set();");

  await expect(provisionLocalBridge({ configDirectory: root, artifact: source })).rejects.toThrow(
    `Cannot update OpenCode bridge state module at ${stateTarget}`,
  );
}, 30_000);
