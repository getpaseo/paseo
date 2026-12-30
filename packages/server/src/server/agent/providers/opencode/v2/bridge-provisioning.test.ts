import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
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

async function assertSerializedProvisions({
  firstDir,
  secondDir,
  source,
  updatedSource,
  platform,
}: {
  firstDir: string;
  secondDir: string;
  source: string;
  updatedSource: string;
  platform?: NodeJS.Platform;
}): Promise<void> {
  const firstEntered = createDeferred();
  const releaseFirst = createDeferred();
  let active = 0;
  let maxActive = 0;
  let secondStarted = false;
  const order: string[] = [];

  const createRuntime = (label: "first" | "second") => ({
    ...(platform ? { platform } : {}),
    mkdir: async (dirPath: string, options?: { recursive?: boolean }) => {
      if (!options?.recursive) {
        if (label === "second") secondStarted = true;
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`enter:${label}`);
        if (label === "first") {
          firstEntered.resolve();
          await releaseFirst.promise;
        }
      }
      return mkdir(dirPath, options);
    },
  });

  const runProvision = async (label: "first" | "second", dir: string, artifactPath: string) => {
    await provisionLocalBridge(
      { configDirectory: dir, artifact: artifactPath },
      createRuntime(label),
    );
    active -= 1;
    order.push(`done:${label}`);
  };

  const first = runProvision("first", firstDir, source);

  await firstEntered.promise;
  const second = runProvision("second", secondDir, updatedSource);

  // Yield macrotasks to confirm `second` stays queued behind `first` while `first` is blocked.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  expect(secondStarted).toBe(false);

  releaseFirst.resolve();
  await Promise.all([first, second]);

  expect(maxActive).toBe(1);
  expect(active).toBe(0);
  expect(order).toEqual(["enter:first", "done:first", "enter:second", "done:second"]);
  expect(await hasManagedBridge(firstDir)).toBe(true);
  expect(await hasManagedBridge(secondDir)).toBe(true);
  expect(
    await readFile(path.join(secondDir, "plugins/paseo-managed-bridge/server.js"), "utf8"),
  ).toContain("version: 2");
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

  let elapsed = 0;
  let written = false;
  let attempts = 0;
  const manifestPath = path.join(bridgeDir, "package.json");

  await expect(
    provisionLocalBridge(
      { configDirectory: root, artifact: source },
      {
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
          if (!written && elapsed >= 700) {
            written = true;
            await writeFileAtomic(manifestPath, MANAGED_PACKAGE);
          }
        },
        readTextFile: async (filePath) => {
          attempts += 1;
          return readFile(filePath, "utf8");
        },
      },
    ),
  ).resolves.toBeUndefined();

  expect(written).toBe(true);
  expect(elapsed).toBeGreaterThanOrEqual(700);
  expect(attempts).toBeGreaterThan(1);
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

test("recovers cleanly when an earlier concurrent provision attempt fails while callers are queued", async () => {
  const root = await createTempDir("paseo-opencode-recover-");
  const { source } = await createBridgeFixtures(root);
  const missingSource = path.join(root, "missing.js");
  const variantDir = path.join(root, ".", "nested", "..");
  const failingEntered = createDeferred();
  const releaseFailing = createDeferred();

  const failing = provisionLocalBridge(
    { configDirectory: root, artifact: missingSource },
    {
      readBinaryFile: async (filePath) => {
        failingEntered.resolve();
        await releaseFailing.promise;
        return readFile(filePath);
      },
    },
  );

  await failingEntered.promise;
  const queuedFirst = provisionLocalBridge({ configDirectory: root, artifact: source });
  const queuedSecond = provisionLocalBridge({ configDirectory: variantDir, artifact: source });

  releaseFailing.resolve();

  await expect(failing).rejects.toThrow();
  await Promise.all([queuedFirst, queuedSecond]);
  expect(await hasManagedBridge(root)).toBe(true);
}, 30_000);

test("serializes concurrent in-process calls per normalized directory", async () => {
  const root = await createTempDir("paseo-opencode-serialize-");
  const { source } = await createBridgeFixtures(root);
  const updatedSource = path.join(root, "source-v2.js");
  await writeFile(updatedSource, "export default { id: 'paseo', version: 2 };");

  await assertSerializedProvisions({
    firstDir: path.join(root, "config"),
    secondDir: path.join(root, "config", "nested", ".."),
    source,
    updatedSource,
  });
}, 30_000);

test("folds directory case when serializing concurrent win32 provisioning calls", async () => {
  const root = await createTempDir("paseo-opencode-win32-case-");
  const { source } = await createBridgeFixtures(root);
  const updatedSource = path.join(root, "source-v2.js");
  await writeFile(updatedSource, "export default { id: 'paseo', version: 2 };");

  await assertSerializedProvisions({
    firstDir: path.join(root, "Config"),
    secondDir: path.join(root, "config"),
    source,
    updatedSource,
    platform: "win32",
  });
}, 30_000);

test.each(["ENOENT", "EPERM", "EACCES", "EBUSY"] as const)(
  "retries %s when reading managed manifest on win32 within the >=2500ms budget",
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
        platform: "win32",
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

test("fails immediately without lock-retry delay on Unix EACCES manifest errors", async () => {
  const root = await createTempDir("paseo-opencode-unix-eacces-");
  const { source } = await createBridgeFixtures(root);
  const bridgeDir = path.join(root, "plugins", "paseo-managed-bridge");
  await mkdir(bridgeDir, { recursive: true });

  let elapsed = 0;
  await expect(
    provisionLocalBridge(
      { configDirectory: root, artifact: source },
      {
        platform: "linux",
        now: () => elapsed,
        sleep: async (ms) => {
          elapsed += ms;
        },
        readTextFile: async () => {
          throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        },
      },
    ),
  ).rejects.toThrow("permission denied");

  expect(elapsed).toBe(0);
}, 30_000);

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
  "retries transient %s errors on state.mjs and server.js reads on win32 without rewriting unchanged files",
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
        platform: "win32",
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

test("reuses bridge state across LF and CRLF builds", async () => {
  const root = await createTempDir("paseo-opencode-state-eol-");
  const { source, state } = await createBridgeFixtures(root);
  const bundled = await readFile(new URL("./state.mjs", import.meta.url), "utf8");
  const lf = bundled.replaceAll("\r\n", "\n");
  const crlf = lf.replaceAll("\n", "\r\n");
  const input = { configDirectory: root, artifact: source };
  await writeFile(state, lf);
  await provisionLocalBridge(input);

  for (const [installed, incoming] of [
    [lf, crlf],
    [crlf, lf],
  ] as const) {
    const target = path.join(root, "plugins", "paseo-managed-bridge", "state.mjs");
    await writeFile(target, installed);
    await writeFile(state, incoming);
    await provisionLocalBridge(input);
    expect(await readFile(target, "utf8")).toBe(installed);
  }
});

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
