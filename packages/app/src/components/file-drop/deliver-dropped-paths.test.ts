import { afterEach, describe, expect, it, vi } from "vitest";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import type { ImageAttachment } from "@/composer/types";
import { deliverDroppedPaths, normalizeDroppedPaths } from "./deliver-dropped-paths";
import type { DroppedItem } from "./types";
import { useDraftStore } from "@/stores/draft-store";

function fakeAttachment(input: {
  uri: string;
  mimeType: string;
  fileName?: string | null;
}): ImageAttachment {
  return {
    id: `att:${input.uri}`,
    mimeType: input.mimeType,
    storageType: "native-file",
    storageKey: input.uri,
    fileName: input.fileName ?? null,
    byteSize: 42,
    createdAt: 1,
  };
}

describe("normalizeDroppedPaths", () => {
  it("drops blank or missing paths and preserves directory markers", () => {
    expect(
      normalizeDroppedPaths([
        { path: "/Users/mo/Desktop/shot.png" },
        { path: "   " },
        { path: undefined },
        { path: "/Users/mo/Desktop/folder.png", isDirectory: true },
      ]),
    ).toEqual([
      { kind: "desktop-path", path: "/Users/mo/Desktop/shot.png" },
      { kind: "desktop-path", path: "/Users/mo/Desktop/folder.png", isDirectory: true },
    ]);
  });
});

describe("deliverDroppedPaths", () => {
  it("routes mixed raster images, generic files, and directories to the sink", async () => {
    const genericBatches: DroppedItem[][] = [];
    const imageBatches: ImageAttachment[][] = [];
    const persistedInputs: Array<{ uri: string; mimeType: string; fileName: string | null }> = [];

    await deliverDroppedPaths({
      items: normalizeDroppedPaths([
        { path: "/Users/mo/Desktop/shot.png" },
        { path: "/Users/mo/Desktop/notes.md" },
        { path: "/Users/mo/Desktop/folder.png", isDirectory: true },
        { path: "   " },
      ]),
      sink: {
        onGenericFiles: (items) => {
          genericBatches.push(items);
        },
        onFiles: (images) => {
          imageBatches.push(images);
        },
      },
      persistImage: async (input) => {
        persistedInputs.push({
          uri: input.uri,
          mimeType: input.mimeType,
          fileName: input.fileName ?? null,
        });
        return fakeAttachment(input);
      },
    });

    expect(genericBatches).toEqual([
      [
        { kind: "desktop-path", path: "/Users/mo/Desktop/shot.png" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/notes.md" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/folder.png", isDirectory: true },
      ],
    ]);
    // Directories are never persisted as raster images even if their name ends in .png.
    expect(persistedInputs).toEqual([
      {
        uri: "/Users/mo/Desktop/shot.png",
        mimeType: "image/png",
        fileName: "shot.png",
      },
    ]);
    expect(imageBatches).toHaveLength(1);
    expect(imageBatches[0]?.map((img) => img.fileName)).toEqual(["shot.png"]);
  });

  it("skips image persistence when the sink does not accept image attachments", async () => {
    const persistImage = vi.fn(async (input) => fakeAttachment(input));
    const genericBatches: DroppedItem[][] = [];

    await deliverDroppedPaths({
      items: [{ kind: "desktop-path", path: "/Users/mo/Desktop/shot.png" }],
      sink: {
        onGenericFiles: (items) => {
          genericBatches.push(items);
        },
      },
      persistImage,
    });

    expect(genericBatches).toEqual([
      [{ kind: "desktop-path", path: "/Users/mo/Desktop/shot.png" }],
    ]);
    expect(persistImage).not.toHaveBeenCalled();
  });

  it("reports persistence errors without rejecting the caller", async () => {
    const onError = vi.fn();
    const onFiles = vi.fn();
    const diskFull = new Error("disk full");

    await deliverDroppedPaths({
      items: [{ kind: "desktop-path", path: "/Users/mo/Desktop/shot.png" }],
      sink: {
        onFiles,
      },
      persistImage: async () => {
        throw diskFull;
      },
      onError,
    });

    expect(onFiles).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(diskFull);
  });
});

describe("a drop of several images and a file", () => {
  const draftKey = "agent:host:mixed-drop";

  afterEach(() => {
    useDraftStore.getState().clearDraftInput({ draftKey });
    __setAttachmentStoreForTests(null);
  });

  it("keeps the images that were saved before the uploaded file changed the draft", async () => {
    const storedIds = new Set<string>();
    const slowSave = Promise.withResolvers<void>();
    const collected = Promise.withResolvers<void>();
    const unused = async () => {
      throw new Error("not used in this test");
    };
    const store: AttachmentStore = {
      storageType: "native-file",
      async save({ source, mimeType, fileName }) {
        const uri = source.kind === "file_uri" ? source.uri : "";
        if (uri.endsWith("slow.png")) await slowSave.promise;
        storedIds.add(`att:${uri}`);
        return fakeAttachment({ uri, mimeType: mimeType ?? "image/png", fileName });
      },
      async garbageCollect({ referencedIds }) {
        for (const id of storedIds) {
          if (!referencedIds.has(id)) storedIds.delete(id);
        }
        collected.resolve();
      },
      encodeBase64: unused,
      readBytes: unused,
      resolvePreviewUrl: unused,
      async delete() {},
    };
    __setAttachmentStoreForTests(store);

    const delivered = deliverDroppedPaths({
      items: normalizeDroppedPaths([{ path: "/fast.png" }, { path: "/slow.png" }]),
      sink: {
        onFiles: (images) => {
          useDraftStore.getState().updateDraftInput({
            draftKey,
            update: (draft) => ({
              ...draft,
              attachments: [
                ...draft.attachments,
                ...images.map((metadata) => ({ kind: "image" as const, metadata })),
              ],
            }),
          });
        },
      },
    });
    await vi.waitFor(() => expect(storedIds).toEqual(new Set(["att:/fast.png"])));

    // The dropped file finishes uploading first. Changing the draft schedules a collection.
    useDraftStore.getState().updateDraftInput({
      draftKey,
      update: (draft) => ({ ...draft, text: "notes.md uploaded" }),
    });
    await Promise.resolve();
    slowSave.resolve();
    await Promise.all([delivered, collected.promise]);

    expect(useDraftStore.getState().getDraftInput(draftKey)?.attachments).toHaveLength(2);
    expect(storedIds).toEqual(new Set(["att:/fast.png", "att:/slow.png"]));
  });
});
