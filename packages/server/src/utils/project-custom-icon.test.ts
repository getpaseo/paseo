import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ProjectIconSource } from "@getpaseo/protocol/messages";
import {
  createPersistedProjectRecord,
  type PersistedProjectRecord,
  type ProjectRegistry,
} from "../server/workspace-registry.js";
import {
  DEFAULT_AUTOMATIC_ICON_TTL_MS,
  ProjectIconReader,
  ProjectIconStore,
  type ProjectIconStoreOptions,
} from "./project-custom-icon.js";
import { getProjectIcon } from "./project-icon.js";

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]);
const PNG_1X1_ALT = Buffer.concat([PNG_1X1, Buffer.from([1])]);
const PNG_1X1_ICON = {
  data: PNG_1X1.toString("base64"),
  mimeType: "image/png",
};
const PNG_1X1_ALT_ICON = {
  data: PNG_1X1_ALT.toString("base64"),
  mimeType: "image/png",
};

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A project whose root holds no discoverable icon, over an in-memory registry. */
async function createProjectFixture(storeOptions: Omit<ProjectIconStoreOptions, "paseoHome"> = {}) {
  const rootPath = await tempDir("paseo-project-root-");
  const paseoHome = await tempDir("paseo-home-");
  let record = createPersistedProjectRecord({
    projectId: "project-a",
    rootPath,
    kind: "git",
    displayName: "repo",
    createdAt: "2026-07-22T12:00:00.000Z",
    updatedAt: "2026-07-22T12:00:00.000Z",
  });
  const projects = {
    get: async () => record,
    update: async (_id: string, updater: (r: PersistedProjectRecord) => PersistedProjectRecord) => {
      record = updater(record);
      return record;
    },
  } as unknown as ProjectRegistry;
  const store = new ProjectIconStore({ paseoHome, ...storeOptions });
  const reader = new ProjectIconReader(store);

  return {
    paseoHome,
    rootPath,
    store,
    reader,
    projects,
    record: () => record,
    setRecord: (next: PersistedProjectRecord) => {
      record = next;
    },
    set: (source: ProjectIconSource) =>
      store.setCustomIcon({ projectId: "project-a", source, projects }),
    snapshot: () => store.getSnapshot(record),
    read: async () => (await store.getSnapshot(record)).icon,
    advertisedSnapshot: () => reader.snapshot(record),
    readAdvertised: () => reader.read(record),
    revision: () => record.customIconRevision,
    remove: () => store.removeCustomIcon("project-a"),
  };
}

function nonSquarePng(): Buffer {
  const wide = Buffer.from(PNG_1X1);
  wide.writeUInt32BE(2, 16);
  return wide;
}

function pngWithSize(size: number): Buffer {
  const png = Buffer.from(PNG_1X1);
  png.writeUInt32BE(size, 16);
  png.writeUInt32BE(size, 20);
  return png;
}

function makeIco(
  frames: ReadonlyArray<{ width: number; height: number; payload: Buffer }>,
): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(frames.length, 4);

  const entries: Buffer[] = [];
  let offset = 6 + frames.length * 16;
  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = frame.width === 256 ? 0 : frame.width;
    entry[1] = frame.height === 256 ? 0 : frame.height;
    entry.writeUInt32LE(frame.payload.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += frame.payload.length;
  }

  return Buffer.concat([header, ...entries, ...frames.map((frame) => frame.payload)]);
}

describe("ProjectIconStore and ProjectIconReader", () => {
  it("extracts and stores the largest PNG frame from an uploaded ICO container", async () => {
    const target = await createProjectFixture();
    const smallPng = pngWithSize(16);
    const largePng = pngWithSize(48);
    const ico = makeIco([
      { width: 16, height: 16, payload: smallPng },
      { width: 48, height: 48, payload: largePng },
    ]);

    await target.set({ type: "upload", data: ico.toString("base64") });

    const expected = {
      data: largePng.toString("base64"),
      mimeType: "image/png",
    };
    await expect(target.read()).resolves.toEqual(expected);

    let storedBytes: Buffer | null = null;
    const restarted = new ProjectIconStore({
      paseoHome: target.paseoHome,
      readCustomIconFile: async (path) => {
        storedBytes = await readFile(path);
        return storedBytes;
      },
    });
    expect((await restarted.getSnapshot(target.record())).icon).toEqual(expected);
    expect(storedBytes).toEqual(largePng);
  });

  it("unwraps a previously cached PNG-bearing ICO file on read", async () => {
    const png32 = pngWithSize(32);
    const ico = makeIco([{ width: 32, height: 32, payload: png32 }]);
    const target = await createProjectFixture({
      readCustomIconFile: async () => ico,
    });
    target.setRecord({ ...target.record(), customIconRevision: "legacy" });
    const snapshot = await target.snapshot();
    expect(snapshot.icon).toEqual({
      data: png32.toString("base64"),
      mimeType: "image/png",
    });
    await target.set({ type: "upload", data: png32.toString("base64") });
    expect((await target.snapshot()).revision).toBe(snapshot.revision);
  });

  it("keeps BMP-only ICO containers as x-icon", async () => {
    const target = await createProjectFixture();
    const ico = makeIco([{ width: 16, height: 16, payload: Buffer.alloc(32, 0x42) }]);

    await target.set({ type: "upload", data: ico.toString("base64") });

    await expect(target.read()).resolves.toEqual({
      data: ico.toString("base64"),
      mimeType: "image/x-icon",
    });
  });

  it("rejects an ICO container whose extracted PNG frame is non-square", async () => {
    const target = await createProjectFixture();
    const ico = makeIco([{ width: 2, height: 1, payload: nonSquarePng() }]);

    await expect(target.set({ type: "upload", data: ico.toString("base64") })).rejects.toThrow(
      "square image up to 1024×1024",
    );
    expect(target.revision()).toBeNull();
  });

  it("stores uploaded bytes as the custom icon and serves warm reads without re-reading disk", async () => {
    let customReads = 0;
    const target = await createProjectFixture({
      readCustomIconFile: async (filePath) => {
        customReads += 1;
        return readFile(filePath);
      },
    });

    await target.set({ type: "upload", data: PNG_1X1.toString("base64") });

    expect(target.revision()).toEqual(expect.any(String));
    // setCustomIcon populates the custom cache entry directly, so warm reads hit memory.
    await expect(target.read()).resolves.toEqual(PNG_1X1_ICON);
    await expect(target.read()).resolves.toEqual(PNG_1X1_ICON);
    expect(customReads).toBe(0);

    // A fresh store reads the persisted custom icon once, then serves warm hits with 0 reads.
    let freshStoreReads = 0;
    const freshStore = new ProjectIconStore({
      paseoHome: target.paseoHome,
      readCustomIconFile: async (filePath) => {
        freshStoreReads += 1;
        return readFile(filePath);
      },
    });
    const sessionA = new ProjectIconReader(freshStore);
    const sessionB = new ProjectIconReader(freshStore);

    await expect(sessionA.snapshot(target.record())).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    await expect(sessionB.snapshot(target.record())).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    await expect(sessionA.snapshot(target.record())).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    expect(freshStoreReads).toBe(1);
  });

  it("scans the project directory once and serves warm automatic icons and automatic-none across sessions", async () => {
    let scans = 0;
    let nowMs = 1_000;
    const target = await createProjectFixture({
      now: () => nowMs,
      automaticIconTtlMs: DEFAULT_AUTOMATIC_ICON_TTL_MS,
      loadAutomaticIcon: async (rootPath, options) => {
        scans += 1;
        return getProjectIcon(rootPath, options);
      },
    });
    const sessionA = new ProjectIconReader(target.store);
    const sessionB = new ProjectIconReader(target.store);

    // Automatic-none is cached across sessions with 0 repeat directory walks.
    await expect(sessionA.snapshot(target.record())).resolves.toEqual({
      icon: null,
      revision: "automatic:none:v1",
    });
    await expect(sessionB.snapshot(target.record())).resolves.toEqual({
      icon: null,
      revision: "automatic:none:v1",
    });
    expect(scans).toBe(1);

    // After TTL expires, new automatic icon is discovered once and cached across sessions.
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);
    nowMs += DEFAULT_AUTOMATIC_ICON_TTL_MS;

    const first = await sessionA.snapshot(target.record());
    const second = await sessionB.snapshot(target.record());
    expect(first.icon).toEqual(PNG_1X1_ICON);
    expect(first.revision).toMatch(/^automatic:[a-f0-9]{64}$/);
    expect(second).toBe(first);
    expect(scans).toBe(2);
  });

  it("refreshes automatic icons deterministically when the TTL elapses without blocking unrelated projects", async () => {
    let nowMs = 10_000;
    let scansA = 0;
    let scansB = 0;
    const gateA = deferred<void>();
    let blockNextA = false;
    const paseoHome = await tempDir("paseo-home-ttl-");
    const rootA = await tempDir("paseo-root-ttl-a-");
    const rootB = await tempDir("paseo-root-ttl-b-");
    await mkdir(join(rootA, "public"));
    await mkdir(join(rootB, "public"));
    await writeFile(join(rootA, "public", "favicon.png"), PNG_1X1);
    await writeFile(join(rootB, "public", "favicon.png"), PNG_1X1);

    const projectA = createPersistedProjectRecord({
      projectId: "project-a",
      rootPath: rootA,
      kind: "git",
      displayName: "repo-a",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });
    const projectB = createPersistedProjectRecord({
      projectId: "project-b",
      rootPath: rootB,
      kind: "git",
      displayName: "repo-b",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });

    const store = new ProjectIconStore({
      paseoHome,
      automaticIconTtlMs: 60_000,
      now: () => nowMs,
      loadAutomaticIcon: async (rootPath, options) => {
        if (rootPath === rootA) {
          scansA += 1;
          if (blockNextA) {
            blockNextA = false;
            await gateA.promise;
          }
        } else if (rootPath === rootB) {
          scansB += 1;
        }
        return getProjectIcon(rootPath, options);
      },
    });

    const initialA = await store.getSnapshot(projectA);
    expect(initialA.icon).toEqual(PNG_1X1_ICON);

    // Warm projectB 30s later so its TTL outlives projectA's TTL.
    nowMs += 30_000;
    const initialB = await store.getSnapshot(projectB);
    expect(initialB.icon).toEqual(PNG_1X1_ICON);

    // Overwrite A on disk before A's TTL expires: still returns cached A with 0 scans.
    await writeFile(join(rootA, "public", "favicon.png"), PNG_1X1_ALT);
    nowMs += 29_999;
    expect(await store.getSnapshot(projectA)).toBe(initialA);
    expect(scansA).toBe(1);

    // Advance 1ms to hit A's TTL boundary: A refreshes, while warm B returns immediately without waiting for A.
    nowMs += 1;
    blockNextA = true;
    const refreshAPromise = store.getSnapshot(projectA);
    await expect(store.getSnapshot(projectB)).resolves.toBe(initialB);
    expect(scansB).toBe(1);

    gateA.resolve();
    const refreshedA = await refreshAPromise;
    expect(refreshedA.icon).toEqual(PNG_1X1_ALT_ICON);
    expect(refreshedA.revision).not.toBe(initialA.revision);
    expect(scansA).toBe(2);
  });

  it("shares an in-flight automatic scan even if it runs past the TTL, then applies TTL after completion", async () => {
    let nowMs = 0;
    let scans = 0;
    const scanStarted = deferred<void>();
    const releaseScan = deferred<void>();
    const target = await createProjectFixture({
      automaticIconTtlMs: 60_000,
      now: () => nowMs,
      loadAutomaticIcon: async (rootPath, options) => {
        scans += 1;
        if (scans === 1) {
          scanStarted.resolve();
          await releaseScan.promise;
        }
        return getProjectIcon(rootPath, options);
      },
    });
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);

    const firstPromise = target.store.getSnapshot(target.record());
    await scanStarted.promise;

    // Advance past the TTL while the first scan is still pending: second caller must share it.
    nowMs = 120_000;
    const secondPromise = target.store.getSnapshot(target.record());
    releaseScan.resolve();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(scans).toBe(1);
    expect(second).toBe(first);
    expect(first.icon).toEqual(PNG_1X1_ICON);

    // TTL now runs from completion (120_000): warm until 179_999, refreshes at 180_000.
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1_ALT);
    nowMs = 179_999;
    await expect(target.store.getSnapshot(target.record())).resolves.toBe(first);
    expect(scans).toBe(1);

    nowMs = 180_000;
    const refreshed = await target.store.getSnapshot(target.record());
    expect(scans).toBe(2);
    expect(refreshed.icon).toEqual(PNG_1X1_ALT_ICON);
  });

  it("deduplicates concurrent cold getSnapshot calls for the same project into one scan", async () => {
    let scans = 0;
    const gate = deferred<void>();
    const target = await createProjectFixture({
      loadAutomaticIcon: async (rootPath, options) => {
        scans += 1;
        await gate.promise;
        return getProjectIcon(rootPath, options);
      },
    });
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);

    const sessionA = new ProjectIconReader(target.store);
    const sessionB = new ProjectIconReader(target.store);
    const pending = Promise.all([
      sessionA.snapshot(target.record()),
      sessionB.snapshot(target.record()),
      target.store.getSnapshot(target.record()),
    ]);

    gate.resolve();
    const [a, b, c] = await pending;
    expect(scans).toBe(1);
    expect(a.icon).toEqual(PNG_1X1_ICON);
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it("serves the bytes that match the session's advertised revision even after the store refreshes", async () => {
    let nowMs = 0;
    const target = await createProjectFixture({
      automaticIconTtlMs: 1_000,
      now: () => nowMs,
    });
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);

    const sessionA = new ProjectIconReader(target.store);
    const sessionB = new ProjectIconReader(target.store);
    const advertised = await sessionA.snapshot(target.record());

    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1_ALT);
    nowMs += 1_000;
    const refreshed = await sessionB.snapshot(target.record());
    expect(refreshed.icon).toEqual(PNG_1X1_ALT_ICON);
    expect(refreshed.revision).not.toBe(advertised.revision);

    // Session A still serves the exact bytes for the revision it advertised.
    await expect(sessionA.read(target.record())).resolves.toEqual(advertised.icon);

    // Clearing Session A drops the pin and picks up the latest store snapshot.
    sessionA.clear();
    await expect(sessionA.read(target.record())).resolves.toEqual(PNG_1X1_ALT_ICON);
  });

  it("drops the stored image and invalidates cache when reverting to automatic", async () => {
    const target = await createProjectFixture();
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1_ALT);
    await target.set({ type: "upload", data: PNG_1X1.toString("base64") });
    await expect(target.read()).resolves.toEqual(PNG_1X1_ICON);

    await target.set({ type: "automatic" });

    expect(target.revision()).toBeNull();
    await expect(target.read()).resolves.toEqual(PNG_1X1_ALT_ICON);
  });

  it("caches missing and corrupt custom icons, but retries after transient custom icon read errors", async () => {
    const target = await createProjectFixture();
    const stored = await target.set({
      type: "upload",
      data: PNG_1X1.toString("base64"),
    });

    // 1. Transient read failure (EIO) returns no-icon without poisoning cache; next call recovers.
    let transientReads = 0;
    const transientStore = new ProjectIconStore({
      paseoHome: target.paseoHome,
      readCustomIconFile: async (filePath) => {
        transientReads += 1;
        if (transientReads === 1) {
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        }
        return readFile(filePath);
      },
    });
    await expect(transientStore.getSnapshot(stored)).resolves.toEqual({
      icon: null,
      revision: `custom:none:${stored.customIconRevision}`,
    });
    await expect(transientStore.getSnapshot(stored)).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    await expect(transientStore.getSnapshot(stored)).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    expect(transientReads).toBe(2);

    // 2. Permanent ENOENT is cached until customIconRevision changes.
    let enoentReads = 0;
    const missingStore = new ProjectIconStore({
      paseoHome: target.paseoHome,
      readCustomIconFile: async () => {
        enoentReads += 1;
        throw Object.assign(new Error("ENOENT: missing"), { code: "ENOENT" });
      },
    });
    await expect(missingStore.getSnapshot(stored)).resolves.toEqual({
      icon: null,
      revision: `custom:none:${stored.customIconRevision}`,
    });
    await expect(missingStore.getSnapshot(stored)).resolves.toEqual({
      icon: null,
      revision: `custom:none:${stored.customIconRevision}`,
    });
    expect(enoentReads).toBe(1);

    // 3. Corrupt custom bytes (validation error) are cached until customIconRevision changes.
    let corruptReads = 0;
    const corruptStore = new ProjectIconStore({
      paseoHome: target.paseoHome,
      readCustomIconFile: async () => {
        corruptReads += 1;
        return Buffer.from("not-an-image");
      },
    });
    await expect(corruptStore.getSnapshot(stored)).resolves.toEqual({
      icon: null,
      revision: `custom:none:${stored.customIconRevision}`,
    });
    await expect(corruptStore.getSnapshot(stored)).resolves.toEqual({
      icon: null,
      revision: `custom:none:${stored.customIconRevision}`,
    });
    expect(corruptReads).toBe(1);
  });

  it("drops the stored image and invalidates cache when the project is removed", async () => {
    const target = await createProjectFixture();
    const stored = await target.set({
      type: "upload",
      data: PNG_1X1.toString("base64"),
    });
    await expect(target.store.getSnapshot(stored)).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });

    await target.remove();

    await expect(target.store.getSnapshot(stored)).resolves.toEqual({
      icon: null,
      revision: `custom:none:${stored.customIconRevision}`,
    });
  });

  it("bypasses stale cache when rootPath or customIconRevision changes externally", async () => {
    let nowMs = 0;
    const target = await createProjectFixture({ now: () => nowMs });
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);

    const first = await target.snapshot();
    expect(first.icon).toEqual(PNG_1X1_ICON);

    // Changing rootPath bypasses the automatic cache immediately without waiting for TTL.
    const nextRoot = await tempDir("paseo-project-root-moved-");
    await mkdir(join(nextRoot, "public"));
    await writeFile(join(nextRoot, "public", "favicon.png"), PNG_1X1_ALT);
    const moved = { ...target.record(), rootPath: nextRoot };
    const afterMove = await target.store.getSnapshot(moved);
    expect(afterMove.icon).toEqual(PNG_1X1_ALT_ICON);

    // Changing customIconRevision bypasses the custom cache immediately.
    const stored = await target.set({
      type: "upload",
      data: PNG_1X1.toString("base64"),
    });
    await expect(target.store.getSnapshot(stored)).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    // Overwrite disk with new bytes under a new revision (simulating external state update).
    const otherStore = new ProjectIconStore({ paseoHome: target.paseoHome });
    const updatedExternal = await otherStore.setCustomIcon({
      projectId: stored.projectId,
      source: { type: "upload", data: PNG_1X1_ALT.toString("base64") },
      projects: target.projects,
    });
    await expect(target.store.getSnapshot(updatedExternal)).resolves.toMatchObject({
      icon: PNG_1X1_ALT_ICON,
    });
  });

  it("invalidate() evicts cached entries and stops an in-flight load from poisoning the cache", async () => {
    const firstScanStarted = deferred<void>();
    const releaseFirstScan = deferred<void>();
    let scans = 0;
    const target = await createProjectFixture({
      loadAutomaticIcon: async (rootPath, options) => {
        scans += 1;
        if (scans === 1) {
          firstScanStarted.resolve();
          await releaseFirstScan.promise;
          return PNG_1X1_ICON;
        }
        return getProjectIcon(rootPath, options);
      },
    });
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1_ALT);

    const inFlight = target.store.getSnapshot(target.record());
    await firstScanStarted.promise;

    target.store.invalidate(target.record().projectId);
    releaseFirstScan.resolve();
    await inFlight;

    // Next read must perform a fresh scan instead of reading the stale pre-invalidation result.
    const fresh = await target.store.getSnapshot(target.record());
    expect(scans).toBe(2);
    expect(fresh.icon).toEqual(PNG_1X1_ALT_ICON);
  });

  it.each([
    ["data that is not an image", Buffer.from("nope"), "Unsupported or invalid icon file"],
    ["a non-square image", nonSquarePng(), "square image up to 1024×1024"],
    ["a file over 512 KB", Buffer.alloc(512 * 1024 + 1), "512 KB or smaller"],
  ])("rejects %s", async (_name, bytes, message) => {
    const target = await createProjectFixture();

    await expect(target.set({ type: "upload", data: bytes.toString("base64") })).rejects.toThrow(
      message,
    );
    expect(target.revision()).toBeNull();
  });

  it("serializes concurrent saves for one project", async () => {
    const target = await createProjectFixture();

    const [first, second] = await Promise.all([
      target.set({ type: "upload", data: PNG_1X1.toString("base64") }),
      target.set({ type: "automatic" }),
    ]);

    expect(first.customIconRevision).toEqual(expect.any(String));
    expect(second.customIconRevision).toBeNull();
    await expect(target.read()).resolves.toBeNull();
  });

  it("isolates cache and in-flight saves across two ProjectIconStore instances with distinct paseoHomes and identical projectId", async () => {
    const rootA = await tempDir("paseo-root-iso-a-");
    const rootB = await tempDir("paseo-root-iso-b-");
    const homeA = await tempDir("paseo-home-iso-a-");
    const homeB = await tempDir("paseo-home-iso-b-");

    let recordA = createPersistedProjectRecord({
      projectId: "shared-project-id",
      rootPath: rootA,
      kind: "git",
      displayName: "repo-a",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });
    let recordB = createPersistedProjectRecord({
      projectId: "shared-project-id",
      rootPath: rootB,
      kind: "git",
      displayName: "repo-b",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });

    const saveAGate = deferred<void>();
    const saveAStarted = deferred<void>();
    const projectsA = {
      get: async () => recordA,
      update: async (
        _id: string,
        updater: (r: PersistedProjectRecord) => PersistedProjectRecord,
      ) => {
        saveAStarted.resolve();
        await saveAGate.promise;
        recordA = updater(recordA);
        return recordA;
      },
    } as unknown as ProjectRegistry;
    const projectsB = {
      get: async () => recordB,
      update: async (
        _id: string,
        updater: (r: PersistedProjectRecord) => PersistedProjectRecord,
      ) => {
        recordB = updater(recordB);
        return recordB;
      },
    } as unknown as ProjectRegistry;

    const storeA = new ProjectIconStore({ paseoHome: homeA });
    const storeB = new ProjectIconStore({ paseoHome: homeB });

    // Start a slow save on storeA; storeB's save for the identical projectId must not wait on storeA.
    const saveAPromise = storeA.setCustomIcon({
      projectId: "shared-project-id",
      source: { type: "upload", data: PNG_1X1.toString("base64") },
      projects: projectsA,
    });
    await saveAStarted.promise;

    const updatedB = await storeB.setCustomIcon({
      projectId: "shared-project-id",
      source: { type: "upload", data: PNG_1X1_ALT.toString("base64") },
      projects: projectsB,
    });
    expect(updatedB.customIconRevision).toEqual(expect.any(String));

    saveAGate.resolve();
    const updatedA = await saveAPromise;

    // Cache entries stay strictly isolated between storeA and storeB.
    await expect(storeA.getSnapshot(updatedA)).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    await expect(storeB.getSnapshot(updatedB)).resolves.toMatchObject({
      icon: PNG_1X1_ALT_ICON,
    });
  });

  it("skips symlinked icon candidates pointing into daemon state in snapshots", async () => {
    const target = await createProjectFixture();
    await writeFile(join(target.paseoHome, "local-credential"), "secret-credential");
    await writeFile(join(target.paseoHome, "daemon-keypair.json"), '{"secretKey":"k"}');

    for (const [name, secretFile] of [
      ["favicon.svg", "local-credential"],
      ["favicon.ico", "daemon-keypair.json"],
      ["icon.png", "local-credential"],
    ]) {
      await symlink(join(target.paseoHome, secretFile), join(target.rootPath, name));
    }

    await expect(target.snapshot()).resolves.toEqual({
      icon: null,
      revision: "automatic:none:v1",
    });
    await expect(target.advertisedSnapshot()).resolves.toEqual({
      icon: null,
      revision: "automatic:none:v1",
    });

    // Adding a normal asset outside daemon state still works once invalidated or refreshed.
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);
    target.store.invalidate(target.record().projectId);
    const resolved = await target.snapshot();
    expect(resolved.icon).toEqual(PNG_1X1_ICON);
    expect(resolved.revision).toMatch(/^automatic:[a-f0-9]{64}$/);
  });

  it("returns no automatic icon when the project root is inside daemon state", async () => {
    const target = await createProjectFixture();
    await writeFile(join(target.paseoHome, "favicon.svg"), "<svg></svg>");
    const daemonProject = createPersistedProjectRecord({
      projectId: "project-daemon",
      rootPath: target.paseoHome,
      kind: "git",
      displayName: "daemon",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });

    await expect(target.store.getSnapshot(daemonProject)).resolves.toEqual({
      icon: null,
      revision: "automatic:none:v1",
    });
  });

  it("isolates daemon-state icon access between owner and scoped readers and drops pins on clear()", async () => {
    const paseoHome = await tempDir("paseo-home-clear-");
    const rootPath = await tempDir("paseo-project-clear-");
    const daemonDir = join(paseoHome, "non-secret-dir");
    await mkdir(daemonDir, { recursive: true });
    await writeFile(join(daemonDir, "favicon.png"), PNG_1X1);
    await symlink(join(daemonDir, "favicon.png"), join(rootPath, "favicon.png"));

    let canAccessDaemonState = true;
    const store = new ProjectIconStore({ paseoHome });
    const ownerReader = new ProjectIconReader(store, {
      canAccessDaemonState: () => canAccessDaemonState,
    });
    const scopedReader = new ProjectIconReader(store, {
      canAccessDaemonState: () => false,
    });
    const record = createPersistedProjectRecord({
      projectId: "project-clear",
      rootPath,
      kind: "git",
      displayName: "repo",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });

    await expect(ownerReader.snapshot(record)).resolves.toMatchObject({
      icon: PNG_1X1_ICON,
    });
    await expect(ownerReader.read(record)).resolves.toEqual(PNG_1X1_ICON);

    // Scoped reader sharing the same store must NOT receive the owner's daemon-state icon.
    await expect(scopedReader.snapshot(record)).resolves.toEqual({
      icon: null,
      revision: "automatic:none:v1",
    });
    await expect(scopedReader.read(record)).resolves.toBeNull();

    // Revoking owner permissions + clear() stops serving the pinned daemon-state icon.
    canAccessDaemonState = false;
    ownerReader.clear();
    await expect(ownerReader.read(record)).resolves.toBeNull();
  });
});
