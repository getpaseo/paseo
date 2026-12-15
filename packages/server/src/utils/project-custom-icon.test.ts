import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ProjectIconSource } from "@getpaseo/protocol/messages";
import { DaemonStateGuard } from "../server/daemon-state-guard.js";
import {
  createPersistedProjectRecord,
  type PersistedProjectRecord,
  type ProjectRegistry,
} from "../server/workspace-registry.js";
import {
  ProjectIconReader,
  readProjectIcon,
  readProjectIconSnapshot,
  removeProjectCustomIcon,
  setProjectCustomIcon,
} from "./project-custom-icon.js";

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]);
const PNG_1X1_ICON = { data: PNG_1X1.toString("base64"), mimeType: "image/png" };

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((fn) => fn()));
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A project whose root holds no discoverable icon, over an in-memory registry. */
async function project() {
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
  const reader = new ProjectIconReader(paseoHome);

  return {
    paseoHome,
    rootPath,
    set: (source: ProjectIconSource) =>
      setProjectCustomIcon({ paseoHome, projectId: "project-a", source, projects }),
    read: () => readProjectIcon({ paseoHome, project: record }),
    snapshot: () => readProjectIconSnapshot({ paseoHome, project: record }),
    advertisedSnapshot: () => reader.snapshot(record),
    readAdvertised: () => reader.read(record),
    revision: () => record.customIconRevision,
    remove: () => removeProjectCustomIcon({ paseoHome, projectId: "project-a" }),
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

describe("project custom icon", () => {
  it("stores uploaded bytes as the custom icon", async () => {
    const target = await project();

    await target.set({ type: "upload", data: PNG_1X1.toString("base64") });

    expect(target.revision()).toEqual(expect.any(String));
    await expect(target.read()).resolves.toEqual(PNG_1X1_ICON);
  });

  it("extracts and stores the largest PNG frame from an uploaded ICO container", async () => {
    const target = await project();
    const smallPng = pngWithSize(16);
    const largePng = pngWithSize(48);
    const ico = makeIco([
      { width: 16, height: 16, payload: smallPng },
      { width: 48, height: 48, payload: largePng },
    ]);

    await target.set({ type: "upload", data: ico.toString("base64") });

    const expected = { data: largePng.toString("base64"), mimeType: "image/png" };
    await expect(target.read()).resolves.toEqual(expected);
    const cachedKey = createHash("sha256").update("project-a").digest("hex");
    const cachedBytes = await readFile(
      join(target.paseoHome, "projects", "icons", `${cachedKey}.bin`),
    );
    expect(cachedBytes).toEqual(largePng);
  });

  it("unwraps a previously cached PNG-bearing ICO file on read", async () => {
    const target = await project();
    const png32 = pngWithSize(32);
    const ico = makeIco([{ width: 32, height: 32, payload: png32 }]);

    // Simulate a legacy custom icon written as raw .ico bytes before normalization.
    await target.set({ type: "upload", data: PNG_1X1.toString("base64") });
    const cachedKey = createHash("sha256").update("project-a").digest("hex");
    await writeFile(join(target.paseoHome, "projects", "icons", `${cachedKey}.bin`), ico);

    const snapshot = await target.snapshot();
    expect(snapshot.icon).toEqual({ data: png32.toString("base64"), mimeType: "image/png" });
    expect(snapshot.revision).toMatch(/^custom:[a-f0-9]{64}$/);
  });

  it("keeps BMP-only ICO containers as x-icon", async () => {
    const target = await project();
    const ico = makeIco([{ width: 16, height: 16, payload: Buffer.alloc(32, 0x42) }]);

    await target.set({ type: "upload", data: ico.toString("base64") });

    await expect(target.read()).resolves.toEqual({
      data: ico.toString("base64"),
      mimeType: "image/x-icon",
    });
  });

  it("rejects an ICO container whose extracted PNG frame is non-square", async () => {
    const target = await project();
    const ico = makeIco([{ width: 2, height: 1, payload: nonSquarePng() }]);

    await expect(target.set({ type: "upload", data: ico.toString("base64") })).rejects.toThrow(
      "square image up to 1024×1024",
    );
    expect(target.revision()).toBeNull();
  });

  it("scans the project directory when no custom icon is stored", async () => {
    const target = await project();
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);

    await expect(target.read()).resolves.toEqual(PNG_1X1_ICON);
  });

  it("fingerprints automatic icons and explicit no-icon results", async () => {
    const target = await project();

    const missing = await target.snapshot();
    expect(missing).toEqual({ icon: null, revision: "automatic:none:v1" });

    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);
    const first = await target.snapshot();
    await writeFile(
      join(target.rootPath, "public", "favicon.png"),
      Buffer.concat([PNG_1X1, Buffer.from([1])]),
    );
    const changed = await target.snapshot();

    expect(first.icon).toEqual(PNG_1X1_ICON);
    expect(first.revision).toMatch(/^automatic:[a-f0-9]{64}$/);
    expect(changed.revision).not.toBe(first.revision);
  });

  it("serves the bytes that match the advertised revision", async () => {
    const target = await project();
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);
    const advertised = await target.advertisedSnapshot();

    await writeFile(
      join(target.rootPath, "public", "favicon.png"),
      Buffer.concat([PNG_1X1, Buffer.from([1])]),
    );

    await expect(target.readAdvertised()).resolves.toEqual(advertised.icon);
  });

  it("drops the stored image when the project goes back to automatic", async () => {
    const target = await project();
    await target.set({ type: "upload", data: PNG_1X1.toString("base64") });

    await target.set({ type: "automatic" });

    expect(target.revision()).toBeNull();
    await expect(target.read()).resolves.toBeNull();
  });

  it("drops the stored image when the project is removed", async () => {
    const target = await project();
    const stored = await target.set({ type: "upload", data: PNG_1X1.toString("base64") });

    await target.remove();

    await expect(
      readProjectIcon({ paseoHome: target.paseoHome, project: stored }),
    ).resolves.toBeNull();
  });

  it.each([
    ["data that is not an image", Buffer.from("nope"), "Unsupported or invalid icon file"],
    ["a non-square image", nonSquarePng(), "square image up to 1024×1024"],
    ["a file over 512 KB", Buffer.alloc(512 * 1024 + 1), "512 KB or smaller"],
  ])("rejects %s", async (_name, bytes, message) => {
    const target = await project();

    await expect(target.set({ type: "upload", data: bytes.toString("base64") })).rejects.toThrow(
      message,
    );
    expect(target.revision()).toBeNull();
  });

  it("serializes concurrent saves for one project", async () => {
    const target = await project();

    const [first, second] = await Promise.all([
      target.set({ type: "upload", data: PNG_1X1.toString("base64") }),
      target.set({ type: "automatic" }),
    ]);

    expect(first.customIconRevision).toEqual(expect.any(String));
    expect(second.customIconRevision).toBeNull();
    await expect(target.read()).resolves.toBeNull();
  });

  it("skips symlinked icon candidates pointing into daemon state in snapshots", async () => {
    const target = await project();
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

    // Adding a normal asset outside daemon state still works
    await mkdir(join(target.rootPath, "public"));
    await writeFile(join(target.rootPath, "public", "favicon.png"), PNG_1X1);
    const resolved = await target.snapshot();
    expect(resolved.icon).toEqual(PNG_1X1_ICON);
    expect(resolved.revision).toMatch(/^automatic:[a-f0-9]{64}$/);
  });

  it("returns no automatic icon when the project root is inside daemon state", async () => {
    const target = await project();
    await writeFile(join(target.paseoHome, "favicon.svg"), "<svg></svg>");
    const daemonProject = createPersistedProjectRecord({
      projectId: "project-daemon",
      rootPath: target.paseoHome,
      kind: "git",
      displayName: "daemon",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });

    await expect(
      readProjectIconSnapshot({ paseoHome: target.paseoHome, project: daemonProject }),
    ).resolves.toEqual({
      icon: null,
      revision: "automatic:none:v1",
    });
  });

  it("drops cached snapshots on clear() when daemon-state access is revoked", async () => {
    const paseoHome = await tempDir("paseo-home-clear-");
    const rootPath = await tempDir("paseo-project-clear-");
    const daemonDir = join(paseoHome, "non-secret-dir");
    await mkdir(daemonDir, { recursive: true });
    await writeFile(join(daemonDir, "favicon.png"), PNG_1X1);
    await symlink(join(daemonDir, "favicon.png"), join(rootPath, "favicon.png"));

    let canAccessDaemonState = true;
    const reader = new ProjectIconReader(paseoHome, {
      daemonState: new DaemonStateGuard({
        paseoHome,
        canAccessDaemonState: () => canAccessDaemonState,
      }),
    });
    const record = createPersistedProjectRecord({
      projectId: "project-clear",
      rootPath,
      kind: "git",
      displayName: "repo",
      createdAt: "2026-07-22T12:00:00.000Z",
      updatedAt: "2026-07-22T12:00:00.000Z",
    });

    await expect(reader.snapshot(record)).resolves.toMatchObject({ icon: PNG_1X1_ICON });
    await expect(reader.read(record)).resolves.toEqual(PNG_1X1_ICON);

    canAccessDaemonState = false;
    reader.clear();

    await expect(reader.read(record)).resolves.toBeNull();
  });
});
