import { describe, expect, it } from "vitest";
import { selectedFileFromDesktopPath } from "./selected-file";

describe("a file picked by desktop path", () => {
  it("is named by its last segment and read with the caller's limit", async () => {
    const reads: Array<[string, number | null]> = [];
    const path = "C:\\Users\\Jo\\config.json";
    const file = selectedFileFromDesktopPath(path, async (readPath, maxBytes) => {
      reads.push([readPath, maxBytes]);
      return new Uint8Array();
    });

    await file.readBytes(1024);

    expect({ fileName: file.fileName, mimeType: file.mimeType }).toEqual({
      fileName: "config.json",
      mimeType: "application/octet-stream",
    });
    expect(reads).toEqual([[path, 1024]]);
  });
});
