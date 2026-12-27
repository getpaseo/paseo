import { afterEach, describe, expect, it, vi } from "vitest";
import { readDesktopFileBytes } from "./read-desktop-file-bytes";

function stubDesktop(handlers: Record<string, (args: unknown) => unknown>) {
  const invoke = vi.fn(async (command: string, args: unknown) => {
    const handler = handlers[command];
    if (!handler) throw new Error(`Unexpected desktop command: ${command}`);
    return handler(args);
  });
  vi.stubGlobal("window", { paseoDesktop: { invoke } });
  return invoke;
}

describe("readDesktopFileBytes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("returns the file's bytes and releases the managed copy it read from", async () => {
    const invoke = stubDesktop({
      copy_attachment_file: () => ({ path: "/managed/copy.png", byteSize: 2 }),
      read_file_base64: () => "aGk=",
      delete_attachment_file: () => true,
    });

    await expect(readDesktopFileBytes("/home/user/picked.png", null)).resolves.toEqual(
      new Uint8Array([104, 105]),
    );
    expect(invoke).toHaveBeenCalledWith("delete_attachment_file", { path: "/managed/copy.png" });
  });

  it("releases the managed copy when reading it fails", async () => {
    const invoke = stubDesktop({
      copy_attachment_file: () => ({ path: "/managed/copy.png", byteSize: 2 }),
      read_file_base64: () => {
        throw new Error("read failed");
      },
      delete_attachment_file: () => true,
    });

    await expect(readDesktopFileBytes("/home/user/picked.png", null)).rejects.toThrow(
      "read failed",
    );
    expect(invoke).toHaveBeenCalledWith("delete_attachment_file", { path: "/managed/copy.png" });
  });

  it("still returns the bytes when releasing the copy fails", async () => {
    stubDesktop({
      copy_attachment_file: () => ({ path: "/managed/copy.png", byteSize: 2 }),
      read_file_base64: () => "aGk=",
      delete_attachment_file: () => {
        throw new Error("delete failed");
      },
    });

    await expect(readDesktopFileBytes("/home/user/picked.png", null)).resolves.toEqual(
      new Uint8Array([104, 105]),
    );
  });
});
