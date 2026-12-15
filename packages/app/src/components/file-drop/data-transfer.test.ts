import { describe, expect, it } from "vitest";
import { droppedItemsFromDataTransfer } from "./data-transfer";

function fileItem(file: File, isDirectory: boolean): DataTransferItem {
  return {
    kind: "file",
    type: file.type,
    getAsFile: () => file,
    webkitGetAsEntry: () => ({ isDirectory, isFile: !isDirectory }) as FileSystemEntry,
  } as unknown as DataTransferItem;
}

function stringItem(): DataTransferItem {
  return {
    kind: "string",
    type: "text/plain",
    getAsFile: () => null,
    webkitGetAsEntry: () => null,
  } as unknown as DataTransferItem;
}

function dataTransferOf(items: DataTransferItem[]): DataTransfer {
  return { items } as unknown as DataTransfer;
}

describe("droppedItemsFromDataTransfer", () => {
  it("tells dropped folders apart from files and keeps the drop order", () => {
    const notes = new File(["hi"], "notes.txt", { type: "text/plain" });
    const project = new File([], "project");
    const photo = new File([new Uint8Array([0])], "photo.png", { type: "image/png" });

    expect(
      droppedItemsFromDataTransfer(
        dataTransferOf([fileItem(notes, false), fileItem(project, true), fileItem(photo, false)]),
      ),
    ).toEqual([
      { kind: "web-file", file: notes },
      { kind: "web-folder", file: project },
      { kind: "web-file", file: photo },
    ]);
  });

  it("treats a folder named like an image as a folder", () => {
    const folder = new File([], "screens.png");

    expect(droppedItemsFromDataTransfer(dataTransferOf([fileItem(folder, true)]))).toEqual([
      { kind: "web-folder", file: folder },
    ]);
  });

  it("skips dragged text and links", () => {
    expect(droppedItemsFromDataTransfer(dataTransferOf([stringItem()]))).toEqual([]);
    expect(droppedItemsFromDataTransfer(null)).toEqual([]);
  });
});
