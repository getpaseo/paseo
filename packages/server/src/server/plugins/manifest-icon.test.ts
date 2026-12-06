import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  MAX_PLUGIN_MANIFEST_ICON_BYTES,
  MAX_PLUGIN_MANIFEST_ICON_DIMENSION,
  readPluginManifestIcon,
} from "./manifest-icon.js";

const directories: string[] = [];

function createPng(width = 1, height = 1, extraBytes = 0): Buffer {
  const header = Buffer.alloc(29 + extraBytes);
  // PNG signature + IHDR chunk (length 13, type "IHDR", width, height, bit depth, color type).
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, 4, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[24] = 8;
  header[25] = 6;
  return header;
}

async function createPluginDir(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-manifest-icon-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("readPluginManifestIcon", () => {
  test("reads a valid PNG inside the plugin directory as a data URL", async () => {
    const directory = await createPluginDir();
    const png = createPng(128, 128);
    await mkdir(path.join(directory, "assets"), { recursive: true });
    await writeFile(path.join(directory, "assets", "icon.png"), png);

    await expect(readPluginManifestIcon(directory, "assets/icon.png")).resolves.toBe(
      `data:image/png;base64,${png.toString("base64")}`,
    );
  });

  test("accepts an internal symlink pointing to a PNG inside the plugin directory", async () => {
    const directory = await createPluginDir();
    const png = createPng(64, 64);
    await mkdir(path.join(directory, "assets"), { recursive: true });
    const target = path.join(directory, "assets", "real.png");
    await writeFile(target, png);
    await symlink(target, path.join(directory, "icon.png"));

    await expect(readPluginManifestIcon(directory, "icon.png")).resolves.toBe(
      `data:image/png;base64,${png.toString("base64")}`,
    );
  });

  test("returns undefined when the icon file is missing or is a directory", async () => {
    const directory = await createPluginDir();
    await mkdir(path.join(directory, "dir.png"));

    await expect(readPluginManifestIcon(directory, "missing.png")).resolves.toBeUndefined();
    await expect(readPluginManifestIcon(directory, "dir.png")).resolves.toBeUndefined();
  });

  test("rejects non-PNG extensions and empty paths", async () => {
    const directory = await createPluginDir();
    await writeFile(path.join(directory, "icon.svg"), "<svg />");

    await expect(readPluginManifestIcon(directory, "")).resolves.toBeUndefined();
    await expect(readPluginManifestIcon(directory, "icon.svg")).resolves.toBeUndefined();
  });

  test("rejects paths that traverse outside the plugin directory", async () => {
    const parent = await createPluginDir();
    const pluginDir = path.join(parent, "plugin");
    await mkdir(pluginDir);
    const outsideIcon = path.join(parent, "secret.png");
    await writeFile(outsideIcon, createPng());

    await expect(readPluginManifestIcon(pluginDir, "../secret.png")).resolves.toBeUndefined();
    await expect(readPluginManifestIcon(pluginDir, outsideIcon)).resolves.toBeUndefined();
  });

  test("rejects a symlink that escapes the plugin directory", async () => {
    const directory = await createPluginDir();
    const externalDirectory = await createPluginDir();
    const externalIcon = path.join(externalDirectory, "external.png");
    await writeFile(externalIcon, createPng());
    await symlink(externalIcon, path.join(directory, "linked.png"));

    await expect(readPluginManifestIcon(directory, "linked.png")).resolves.toBeUndefined();
  });

  test("rejects empty files and non-PNG payloads renamed to .png", async () => {
    const directory = await createPluginDir();
    await writeFile(path.join(directory, "empty.png"), Buffer.alloc(0));
    await writeFile(path.join(directory, "svg.png"), "<svg />");
    await writeFile(path.join(directory, "truncated.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    await expect(readPluginManifestIcon(directory, "empty.png")).resolves.toBeUndefined();
    await expect(readPluginManifestIcon(directory, "svg.png")).resolves.toBeUndefined();
    await expect(readPluginManifestIcon(directory, "truncated.png")).resolves.toBeUndefined();
  });

  test("rejects PNGs with zero or excessive dimensions", async () => {
    const directory = await createPluginDir();
    await writeFile(path.join(directory, "zero.png"), createPng(0, 16));
    await writeFile(
      path.join(directory, "huge.png"),
      createPng(MAX_PLUGIN_MANIFEST_ICON_DIMENSION + 1, 64),
    );

    await expect(readPluginManifestIcon(directory, "zero.png")).resolves.toBeUndefined();
    await expect(readPluginManifestIcon(directory, "huge.png")).resolves.toBeUndefined();
  });

  test("enforces the maximum icon byte limit", async () => {
    const directory = await createPluginDir();
    const atLimit = createPng(64, 64, MAX_PLUGIN_MANIFEST_ICON_BYTES - 29);
    const overLimit = createPng(64, 64, MAX_PLUGIN_MANIFEST_ICON_BYTES - 28);
    await writeFile(path.join(directory, "ok.png"), atLimit);
    await writeFile(path.join(directory, "too-big.png"), overLimit);

    await expect(readPluginManifestIcon(directory, "ok.png")).resolves.toBe(
      `data:image/png;base64,${atLimit.toString("base64")}`,
    );
    await expect(readPluginManifestIcon(directory, "too-big.png")).resolves.toBeUndefined();
  });
});
