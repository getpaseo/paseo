import { describe, expect, it } from "vitest";
import type { DesktopHostBridge } from "@/desktop/host";
import { droppedItemsToSelectedFiles, resolveDroppedFolders } from "./drop";

describe("composer dropped attachments", () => {
  it("turns non-image browser files into selected files and leaves raster images for image handling", async () => {
    const jsonFile = new File([JSON.stringify({ ok: true })], "config.json", {
      type: "application/json",
    });
    const imageFile = new File([new Uint8Array([0])], "screen.png", { type: "image/png" });

    const files = droppedItemsToSelectedFiles([
      { kind: "web-file", file: jsonFile },
      { kind: "web-file", file: imageFile },
    ]);

    expect(files.map(({ fileName, mimeType }) => ({ fileName, mimeType }))).toEqual([
      { fileName: "config.json", mimeType: "application/json" },
    ]);
    expect(await files[0]?.readBytes()).toEqual(new Uint8Array(await jsonFile.arrayBuffer()));
  });

  it("reads desktop paths lazily and leaves raster images for image handling", async () => {
    const windowsPath = "C:\\Users\\alice\\config.json";
    const posixPath = "/Users/alice/notes/readme.txt";
    const imagePath = "C:\\Users\\alice\\screen.png";
    const bytesByPath = new Map([
      [windowsPath, new Uint8Array([1, 2, 3])],
      [posixPath, new Uint8Array([4, 5])],
    ]);
    const readPaths: string[] = [];

    const files = droppedItemsToSelectedFiles(
      [
        { kind: "desktop-path", path: windowsPath },
        { kind: "desktop-path", path: imagePath },
        { kind: "desktop-path", path: posixPath },
      ],
      {
        readDesktopFileBytes: async (path) => {
          readPaths.push(path);
          const bytes = bytesByPath.get(path);
          if (!bytes) {
            throw new Error(`Unexpected desktop read: ${path}`);
          }
          return bytes;
        },
      },
    );

    expect(files.map(({ fileName, mimeType }) => ({ fileName, mimeType }))).toEqual([
      { fileName: "config.json", mimeType: "application/octet-stream" },
      { fileName: "readme.txt", mimeType: "application/octet-stream" },
    ]);
    expect(readPaths).toEqual([]);

    expect(await files[0]?.readBytes()).toEqual(new Uint8Array([1, 2, 3]));
    expect(await files[1]?.readBytes()).toEqual(new Uint8Array([4, 5]));
    expect(readPaths).toEqual([windowsPath, posixPath]);
  });

  it("never uploads a dropped folder", () => {
    const notes = new File(["hi"], "notes.txt", { type: "text/plain" });
    const folder = new File([], "project");

    const files = droppedItemsToSelectedFiles([
      { kind: "web-folder", file: folder },
      { kind: "web-file", file: notes },
    ]);

    expect(files.map(({ fileName }) => fileName)).toEqual(["notes.txt"]);
  });
});

describe("composer dropped folders", () => {
  const electron: DesktopHostBridge = {
    webUtils: { getPathForFile: (file) => `C:\\Users\\me\\${file.name}` },
  };
  const notes = new File(["hi"], "notes.txt", { type: "text/plain" });

  it("names folders by path when the host runs on the client's machine", () => {
    expect(
      resolveDroppedFolders(
        [
          { kind: "web-folder", file: new File([], "VMAP") },
          { kind: "web-file", file: notes },
          { kind: "web-folder", file: new File([], "My Maps") },
        ],
        { hostIsLocal: true, bridge: electron },
      ),
    ).toEqual({ text: 'C:\\Users\\me\\VMAP "C:\\Users\\me\\My Maps"', refused: 0 });
  });

  it("refuses folders a remote host or a plain browser cannot reach", () => {
    const folder = { kind: "web-folder", file: new File([], "VMAP") } as const;

    expect(resolveDroppedFolders([folder], { hostIsLocal: false, bridge: electron })).toEqual({
      text: "",
      refused: 1,
    });
    expect(resolveDroppedFolders([folder], { hostIsLocal: true, bridge: null })).toEqual({
      text: "",
      refused: 1,
    });
  });

  it("leaves drops without folders alone", () => {
    expect(
      resolveDroppedFolders([{ kind: "web-file", file: notes }], {
        hostIsLocal: true,
        bridge: electron,
      }),
    ).toEqual({ text: "", refused: 0 });
  });
});
