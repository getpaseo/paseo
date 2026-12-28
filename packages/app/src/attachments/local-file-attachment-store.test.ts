import { describe, expect, it } from "vitest";
import { createLocalFileAttachmentStore } from "./local-file-attachment-store";
import { createTestAttachmentFileSystem } from "./test-attachment-file-system";

function createStore() {
  const fileSystem = createTestAttachmentFileSystem();
  const store = createLocalFileAttachmentStore({
    storageType: "native-file",
    baseDirectoryName: "preview-assets",
    fileSystem,
    resolvePreviewUrl: async (attachment) => `file://${attachment.storageKey}`,
  });
  return { fileSystem, store };
}

describe("local file attachment store", () => {
  it.each([
    "data:image/png;base64,AAECAwQF+/8=",
    "data:image/png;charset=utf-8;base64,AAEC\nAwQF+/8=",
  ])("preserves binary image bytes from %s", async (dataUrl) => {
    const { fileSystem, store } = createStore();
    const attachment = await store.save({
      id: "clipboard",
      fileName: "clipboard.png",
      source: { kind: "data_url", dataUrl },
    });

    expect(attachment).toMatchObject({
      mimeType: "image/png",
      fileName: "clipboard.png",
      byteSize: 8,
      storageType: "native-file",
      storageKey: "/cache/preview-assets/clipboard.png",
    });
    expect(fileSystem.files.get("file:///cache/preview-assets/clipboard.png")).toEqual(
      new Uint8Array([0, 1, 2, 3, 4, 5, 251, 255]),
    );
    await expect(store.encodeBase64({ attachment })).resolves.toBe("AAECAwQF+/8=");
    await expect(store.resolvePreviewUrl({ attachment })).resolves.toBe(
      "file:///cache/preview-assets/clipboard.png",
    );
  });

  it.each([
    "not-a-data-url",
    "data:image/png,hello",
    "data:image/png;base64,",
    "data:image/png;base64,%%%%",
    "data:image/png;base64,A",
  ])("rejects malformed image data without writing a file: %s", async (dataUrl) => {
    const { fileSystem, store } = createStore();
    await expect(store.save({ source: { kind: "data_url", dataUrl } })).rejects.toThrow();
    expect(fileSystem.files.size).toBe(0);
  });

  it("copies file URI images without altering the source", async () => {
    const { fileSystem, store } = createStore();
    const bytes = new Uint8Array([0, 1, 254, 255]);
    fileSystem.setFile("file:///keyboard/image.png", bytes);
    const attachment = await store.save({
      id: "keyboard",
      mimeType: "image/png",
      source: { kind: "file_uri", uri: "file:///keyboard/image.png" },
    });

    expect(fileSystem.files.get("file:///cache/preview-assets/keyboard.png")).toEqual(bytes);
    expect(fileSystem.files.get("file:///keyboard/image.png")).toEqual(bytes);
    expect(attachment.byteSize).toBe(bytes.length);
  });

  it.each(["report.100%", "report.%41", "notes.c#", "why.d?"])(
    "reads back and collects a saved file named %s",
    async (fileName) => {
      const { fileSystem, store } = createStore();
      const bytes = new Uint8Array([1, 2, 3]);

      const attachment = await store.save({
        id: "reserved",
        fileName,
        source: { kind: "bytes", bytes },
      });

      expect(attachment.storageKey).toBe(
        `/cache/preview-assets/reserved${fileName.slice(fileName.lastIndexOf("."))}`,
      );
      await expect(store.readBytes({ attachment })).resolves.toEqual(bytes);
      // Without a storage key the store rebuilds the URI from the id and file name.
      await expect(store.find?.({ id: "reserved", fileName })).resolves.toMatchObject({
        storageKey: attachment.storageKey,
      });

      await store.garbageCollect({ referencedIds: new Set() });
      expect(fileSystem.files.size).toBe(0);
    },
  );

  it("copies a picked path whose name looks percent-encoded", async () => {
    const { fileSystem, store } = createStore();
    const bytes = new Uint8Array([4, 5, 6]);
    fileSystem.setFile("file:///picked/My%2520Report.png", bytes);

    await store.save({
      id: "picked",
      mimeType: "image/png",
      source: { kind: "file_uri", uri: "/picked/My%20Report.png" },
    });

    expect(fileSystem.files.get("file:///cache/preview-assets/picked.png")).toEqual(bytes);
  });

  it("writes raw byte sources directly to the managed file path", async () => {
    const { fileSystem, store } = createStore();

    const attachment = await store.save({
      id: "preview_8_test",
      mimeType: "image/png",
      fileName: "result.png",
      source: { kind: "bytes", bytes: new Uint8Array([0, 1, 2, 3]) },
    });

    expect(attachment).toMatchObject({
      id: "preview_8_test",
      mimeType: "image/png",
      storageType: "native-file",
      storageKey: "/cache/preview-assets/preview_8_test.png",
      fileName: "result.png",
      byteSize: 4,
    });
    expect(fileSystem.files.get("file:///cache/preview-assets/preview_8_test.png")).toEqual(
      new Uint8Array([0, 1, 2, 3]),
    );
    expect(fileSystem.directories.has("file:///cache/preview-assets")).toBe(true);
  });

  it("skips redundant disk writes when a deterministic byte attachment already exists with matching size", async () => {
    const { fileSystem, store } = createStore();
    let writes = 0;
    const origWrite = fileSystem.writeBytes.bind(fileSystem);
    fileSystem.writeBytes = async (uri, bytes) => {
      writes += 1;
      await origWrite(uri, bytes);
    };

    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const first = await store.save({
      id: "preview_5_abc",
      mimeType: "image/png",
      fileName: "scene.png",
      source: { kind: "bytes", bytes: payload },
    });
    const second = await store.save({
      id: "preview_5_abc",
      mimeType: "image/png",
      fileName: "scene.png",
      source: { kind: "bytes", bytes: payload },
    });

    expect(writes).toBe(1);
    expect(second.storageKey).toBe(first.storageKey);
    expect(second.byteSize).toBe(5);
  });

  it("finds an existing deterministic attachment and returns null when deleted", async () => {
    const { store } = createStore();
    await expect(
      store.find?.({ id: "daemon-upload-srv-1-up-1", mimeType: "image/png", fileName: "a.png" }),
    ).resolves.toBeNull();

    const saved = await store.save({
      id: "daemon-upload-srv-1-up-1",
      mimeType: "image/png",
      fileName: "a.png",
      source: { kind: "bytes", bytes: new Uint8Array([1, 2, 3]) },
    });

    await expect(
      store.find?.({ id: "daemon-upload-srv-1-up-1", mimeType: "image/png", fileName: "a.png" }),
    ).resolves.toMatchObject({
      id: "daemon-upload-srv-1-up-1",
      storageKey: saved.storageKey,
      byteSize: 3,
    });

    await store.delete({ attachment: saved });
    await expect(
      store.find?.({ id: "daemon-upload-srv-1-up-1", mimeType: "image/png", fileName: "a.png" }),
    ).resolves.toBeNull();
  });
});
