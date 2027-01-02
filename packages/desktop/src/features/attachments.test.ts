import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyAttachmentFileToManagedStorage, createDesktopAttachmentManager } from "./attachments";

const originalPaseoHome = process.env.PASEO_HOME;
let testHome: string | null = null;

async function useTempPaseoHome(): Promise<string> {
  testHome = await mkdtemp(path.join(os.tmpdir(), "paseo-desktop-attachments-"));
  process.env.PASEO_HOME = testHome;
  return testHome;
}

describe("desktop attachment files", () => {
  afterEach(async () => {
    if (originalPaseoHome === undefined) {
      delete process.env.PASEO_HOME;
    } else {
      process.env.PASEO_HOME = originalPaseoHome;
    }

    if (testHome) {
      await rm(testHome, { recursive: true, force: true });
      testHome = null;
    }
  });

  it("keeps a referenced file when its window asks to delete a same-named file elsewhere", async () => {
    const paseoHome = await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    const file = await manager.writeAttachmentBytes(
      { attachmentId: "photo", bytes: new Uint8Array([1]), extension: ".png" },
      1,
    );
    manager.registerWindow(2);
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: ["photo"] }, 1);

    await expect(
      manager.deleteManagedAttachmentFile({ path: path.join(paseoHome, "old", "photo.png") }, 1),
    ).rejects.toThrow("must stay within desktop-managed storage");
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2),
    ).resolves.toBe(0);

    await expect(stat(file.path)).resolves.toMatchObject({ size: 1 });
  });

  it("accepts dot-prefixed picker extensions for managed copies", async () => {
    const paseoHome = await useTempPaseoHome();
    const sourcePath = path.join(paseoHome, "report.md");
    await writeFile(sourcePath, "# Report\n");

    const result = await copyAttachmentFileToManagedStorage({
      attachmentId: "att_markdown",
      sourcePath,
      extension: ".md",
    });

    expect(result).toEqual({
      path: path.join(paseoHome, "desktop-attachments", "att_markdown.md"),
      byteSize: 9,
    });
    await expect(readFile(result.path, "utf8")).resolves.toBe("# Report\n");
  });

  it("normalizes legacy bare extensions for managed copies", async () => {
    const paseoHome = await useTempPaseoHome();
    const sourcePath = path.join(paseoHome, "report.md");
    await writeFile(sourcePath, "# Report\n");

    const result = await copyAttachmentFileToManagedStorage({
      attachmentId: "att_markdown_legacy",
      sourcePath,
      extension: "md",
    });

    expect(result).toEqual({
      path: path.join(paseoHome, "desktop-attachments", "att_markdown_legacy.md"),
      byteSize: 9,
    });
    await expect(readFile(result.path, "utf8")).resolves.toBe("# Report\n");
  });

  it("keeps another window's draft and sent-message attachments when one window runs GC", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);
    manager.registerWindow(2);

    const w1Draft = await manager.writeAttachmentBytes(
      { attachmentId: "att_w1_draft", bytes: new Uint8Array([1, 2, 3]), extension: ".png" },
      1,
    );
    const w1Sent = await manager.writeAttachmentBytes(
      { attachmentId: "att_w1_sent", bytes: new Uint8Array([4, 5, 6]), extension: ".png" },
      1,
    );
    const w2Draft = await manager.writeAttachmentBytes(
      { attachmentId: "att_w2_draft", bytes: new Uint8Array([7, 8, 9]), extension: ".png" },
      2,
    );
    const orphan = await manager.writeAttachmentBytes(
      { attachmentId: "att_orphan", bytes: new Uint8Array([0]), extension: ".png" },
      1,
    );

    // Window 1 reports its draft and sent image (dropping att_orphan).
    // Window 2 has not reported yet, so GC must defer deletion.
    await expect(
      manager.garbageCollectManagedAttachmentFiles(
        { referencedIds: ["att_w1_draft", "att_w1_sent"] },
        1,
      ),
    ).resolves.toBe(0);
    await expect(stat(orphan.path)).resolves.toBeDefined();

    // Window 2 reports only its own draft. Only att_orphan is unreferenced across all windows.
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: ["att_w2_draft"] }, 2),
    ).resolves.toBe(1);

    await expect(readFile(w1Draft.path)).resolves.toEqual(Buffer.from([1, 2, 3]));
    await expect(readFile(w1Sent.path)).resolves.toEqual(Buffer.from([4, 5, 6]));
    await expect(readFile(w2Draft.path)).resolves.toEqual(Buffer.from([7, 8, 9]));
    await expect(stat(orphan.path)).rejects.toThrow();
  });

  it("protects attachments written by window 1 before window 1 sends a new GC report", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);
    manager.registerWindow(2);

    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 1);
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2);

    // Window 1 writes a daemon-uploaded image cache or newly pasted draft image without running GC yet.
    const w1Preview = await manager.writeAttachmentBytes(
      { attachmentId: "daemon-upload-local-1", bytes: new Uint8Array([9, 9]), extension: ".png" },
      1,
    );

    // Window 2 runs GC with an empty set. Window 1's newly written file must stay on disk.
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2),
    ).resolves.toBe(0);
    await expect(readFile(w1Preview.path)).resolves.toEqual(Buffer.from([9, 9]));

    // Once window 1 itself reports without that ID, it is reclaimed.
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 1),
    ).resolves.toBe(1);
    await expect(stat(w1Preview.path)).rejects.toThrow();
  });

  it("defers pruning while another window is reloading and reclaims after a window closes", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);
    manager.registerWindow(2);

    const w1File = await manager.writeAttachmentBytes(
      { attachmentId: "att_reload", bytes: new Uint8Array([42]), extension: ".png" },
      1,
    );
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: ["att_reload"] }, 1);
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2);

    // Window 1 starts reloading; window 2 must not sweep while window 1 is loading.
    manager.windowLoading(1);
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2),
    ).resolves.toBe(0);
    await expect(readFile(w1File.path)).resolves.toEqual(Buffer.from([42]));

    // Window 1 closes; once window 2 sweeps without att_reload, the file is reclaimed.
    manager.unregisterWindow(1);
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2),
    ).resolves.toBe(1);
    await expect(stat(w1File.path)).rejects.toThrow();
  });

  it("protects attachments recently read by another window before that window sweeps again", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);
    manager.registerWindow(2);

    const file = await manager.writeAttachmentBytes(
      { attachmentId: "att_shared_read", bytes: new Uint8Array([5, 6]), extension: ".png" },
      1,
    );
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: ["att_shared_read"] }, 1);
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2);

    // Window 2 reads the file (e.g. previewing or preparing upload) before window 1 drops it.
    await expect(manager.readManagedFileBase64({ path: file.path }, 2)).resolves.toBe(
      Buffer.from([5, 6]).toString("base64"),
    );

    // Window 1 drops the reference; window 2's recent read keeps the file on disk.
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 1),
    ).resolves.toBe(0);
    await expect(readFile(file.path)).resolves.toEqual(Buffer.from([5, 6]));
  });

  it("keeps reads that arrive after a GC report was queued behind another window's sweep", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);
    manager.registerWindow(2);

    const preview = await manager.writeAttachmentBytes(
      { attachmentId: "att_queued_read", bytes: new Uint8Array([9, 8, 7]), extension: ".png" },
      1,
    );
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: ["att_queued_read"] }, 1);
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2);

    // Window 1 starts a sweep dropping att_queued_read, and window 2 queues an empty sweep behind it.
    const w1Sweep = manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 1);
    const w2QueuedSweep = manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2);
    // While window 2's sweep is queued behind window 1, window 2 reads the preview.
    const w2Read = manager.readManagedFileBase64({ path: preview.path }, 2);

    await Promise.all([w1Sweep, w2QueuedSweep, w2Read]);
    await expect(readFile(preview.path)).resolves.toEqual(Buffer.from([9, 8, 7]));
  });

  it("does not let GC delete a file written after the collection started", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);
    manager.registerWindow(2);

    const stale = await manager.writeAttachmentBytes(
      { attachmentId: "att_race", bytes: new Uint8Array([1]), extension: ".png" },
      1,
    );
    // Both windows report nothing, so att_race is collectable.
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 1);
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2);
    // Recreate the stale file on disk without any window touching it, so only
    // the in-flight collection below can see it as unreferenced.
    await mkdir(path.dirname(stale.path), { recursive: true });
    await writeFile(stale.path, Buffer.from([1]));

    // Window 2 rewrites the same attachment while window 1's collection is in
    // flight. The write starts after the collection began, so the file it
    // produces must survive the sweep.
    const collecting = manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 1);
    const writing = manager.writeAttachmentBytes(
      { attachmentId: "att_race", bytes: new Uint8Array([7, 7, 7]), extension: ".png" },
      2,
    );
    const [deleted, written] = await Promise.all([collecting, writing]);

    expect(deleted).toBe(0);
    await expect(readFile(written.path)).resolves.toEqual(Buffer.from([7, 7, 7]));
  });

  it("serializes delete and write for the same attachment so a newer write stays protected", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);
    manager.registerWindow(2);

    const initial = await manager.writeAttachmentBytes(
      { attachmentId: "att_delete_write_race", bytes: new Uint8Array([1]), extension: ".png" },
      1,
    );
    await manager.garbageCollectManagedAttachmentFiles(
      { referencedIds: ["att_delete_write_race"] },
      1,
    );
    await manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2);

    // Window 1 deletes and immediately rewrites the same attachment ID.
    const deleting = manager.deleteManagedAttachmentFile({ path: initial.path }, 1);
    const writing = manager.writeAttachmentBytes(
      {
        attachmentId: "att_delete_write_race",
        bytes: new Uint8Array([7, 7, 7]),
        extension: ".png",
      },
      1,
    );
    const [, written] = await Promise.all([deleting, writing]);

    // Window 2 runs GC before window 1 reports again; window 1's rewrite must stay protected.
    await expect(
      manager.garbageCollectManagedAttachmentFiles({ referencedIds: [] }, 2),
    ).resolves.toBe(0);
    await expect(readFile(written.path)).resolves.toEqual(Buffer.from([7, 7, 7]));
  });

  it("finds existing managed attachments and returns null when missing", async () => {
    await useTempPaseoHome();
    const manager = createDesktopAttachmentManager();
    manager.registerWindow(1);

    await expect(
      manager.findManagedAttachmentFile({ attachmentId: "att_missing", extension: ".png" }, 1),
    ).resolves.toBeNull();

    const written = await manager.writeAttachmentBytes(
      { attachmentId: "att_present", bytes: new Uint8Array([1, 2, 3, 4]), extension: ".png" },
      1,
    );

    await expect(
      manager.findManagedAttachmentFile({ attachmentId: "att_present", extension: ".png" }, 1),
    ).resolves.toEqual({
      path: written.path,
      byteSize: 4,
    });
  });
});
