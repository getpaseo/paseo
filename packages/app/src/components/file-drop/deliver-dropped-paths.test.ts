import { describe, expect, it, vi } from "vitest";
import type { ImageAttachment } from "@/composer/types";
import { deliverDroppedPaths, normalizeDroppedPaths } from "./deliver-dropped-paths";
import type { DroppedItem } from "./types";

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
