import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_PLUGIN_MEDIA_BYTES, readPluginMediaAsset } from "./media.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from([0x56, 0x50, 0x38, 0x20]),
]);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-plugin-media-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("readPluginMediaAsset", () => {
  it.each([
    ["assets/shot.png", PNG_BYTES, "image/png"],
    ["assets/shot.jpg", JPEG_BYTES, "image/jpeg"],
    ["assets/shot.gif", GIF_BYTES, "image/gif"],
    ["assets/shot.webp", WEBP_BYTES, "image/webp"],
  ])("reads declared %s with detected mime type %s", async (mediaPath, bytes, mimeType) => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "assets"), { recursive: true });
    await writeFile(path.join(dir, mediaPath), bytes);

    const asset = await readPluginMediaAsset(dir, [mediaPath], mediaPath);
    expect(asset).toEqual({ mimeType, data: bytes.toString("base64") });
  });

  it("returns null when a declared file is missing", async () => {
    const dir = await makeTempDir();
    await expect(
      readPluginMediaAsset(dir, ["assets/missing.png"], "assets/missing.png"),
    ).resolves.toBeNull();
  });

  it("returns null for non-image files such as SVG or video", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "assets"), { recursive: true });
    await writeFile(path.join(dir, "assets/icon.svg"), "<svg></svg>", "utf8");
    await writeFile(path.join(dir, "assets/demo.mp4"), Buffer.from("not-an-image"), "utf8");

    await expect(
      readPluginMediaAsset(dir, ["assets/icon.svg", "assets/demo.mp4"], "assets/icon.svg"),
    ).resolves.toBeNull();
    await expect(
      readPluginMediaAsset(dir, ["assets/icon.svg", "assets/demo.mp4"], "assets/demo.mp4"),
    ).resolves.toBeNull();
  });

  it("returns null for files exceeding the size limit", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, "assets"), { recursive: true });
    const oversized = Buffer.alloc(MAX_PLUGIN_MEDIA_BYTES + 1, 0);
    PNG_BYTES.copy(oversized, 0);
    await writeFile(path.join(dir, "assets/huge.png"), oversized);

    await expect(
      readPluginMediaAsset(dir, ["assets/huge.png"], "assets/huge.png"),
    ).resolves.toBeNull();
  });

  it("rejects undeclared paths and invalid relative paths", async () => {
    const dir = await makeTempDir();
    await writeFile(path.join(dir, "secret.png"), PNG_BYTES);

    await expect(readPluginMediaAsset(dir, ["assets/shot.png"], "secret.png")).rejects.toThrow(
      "path is not declared in manifest media",
    );
    await expect(
      readPluginMediaAsset(dir, ["https://example.com/a.png"], "https://example.com/a.png"),
    ).rejects.toThrow("expected a relative file path inside the plugin package");
    await expect(readPluginMediaAsset(dir, ["../outside.png"], "../outside.png")).rejects.toThrow(
      "expected a relative file path inside the plugin package",
    );
  });

  it("rejects symlinks that escape the plugin directory", async () => {
    const parent = await makeTempDir();
    const pluginDir = path.join(parent, "plugin");
    await mkdir(path.join(pluginDir, "assets"), { recursive: true });
    const outsideFile = path.join(parent, "outside.png");
    await writeFile(outsideFile, PNG_BYTES);
    await symlink(outsideFile, path.join(pluginDir, "assets/escape.png"));

    await expect(
      readPluginMediaAsset(pluginDir, ["assets/escape.png"], "assets/escape.png"),
    ).rejects.toThrow("path leaves the plugin directory");
  });
});
