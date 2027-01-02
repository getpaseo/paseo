import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  copyServerRuntimeAssets,
  getDaemonTraceAssetInputs,
  getPublishedServerCodeAssetSources,
  getServerRuntimeAsset,
  SERVER_PACKAGE_ROOT,
  SERVER_RUNTIME_ASSETS,
} from "./runtime-assets.mjs";

const VALID_KINDS = new Set(["file", "directory"]);
const VALID_READERS = new Set(["in-process", "on-disk"]);
const VALID_PLACEMENTS = new Set(["copy-lib", "copy-scripts", "build-script", "package-root"]);

async function writeFixture(root: string, relativePath: string, content: string): Promise<void> {
  const fullPath = path.resolve(root, relativePath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

describe("server runtime-assets manifest", () => {
  it("declares unique valid entries whose sources exist in the repository", () => {
    const ids = new Set<string>();
    const destinations = new Set<string>();

    for (const asset of SERVER_RUNTIME_ASSETS) {
      expect(ids.has(asset.id), `duplicate asset id: ${asset.id}`).toBe(false);
      ids.add(asset.id);

      expect(VALID_KINDS.has(asset.kind), `invalid kind on ${asset.id}`).toBe(true);
      expect(VALID_READERS.has(asset.reader), `invalid reader on ${asset.id}`).toBe(true);
      expect(VALID_PLACEMENTS.has(asset.placement), `invalid placement on ${asset.id}`).toBe(true);

      expect(asset.source).not.toContain("\\");
      expect(asset.destination).not.toContain("\\");
      expect(
        destinations.has(asset.destination),
        `duplicate destination: ${asset.destination}`,
      ).toBe(false);
      destinations.add(asset.destination);

      for (const extra of asset.extraDestinations ?? []) {
        expect(extra).not.toContain("\\");
        expect(destinations.has(extra), `duplicate destination: ${extra}`).toBe(false);
        destinations.add(extra);
      }

      const sourcePath = path.resolve(SERVER_PACKAGE_ROOT, asset.source);
      expect(existsSync(sourcePath), `missing source for ${asset.id}: ${sourcePath}`).toBe(true);
    }
  });

  it("looks up assets by id and fails loudly for unknown ids", () => {
    const skills = getServerRuntimeAsset("skills");
    expect(skills.source).toBe("../../skills");
    expect(skills.destination).toBe("dist/server/skills");
    expect(skills.reader).toBe("in-process");

    expect(() => getServerRuntimeAsset("nonexistent-asset")).toThrow(/nonexistent-asset/);
  });

  it("copies lib and scripts assets into a package root and prunes stale copied directory files", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-runtime-assets-test-"));
    const packageRoot = path.join(tempRoot, "packages", "server");
    try {
      await writeFixture(
        packageRoot,
        "src/server/speech/providers/local/sherpa/assets/silero_vad.onnx",
        "fake-onnx",
      );
      await writeFixture(packageRoot, "src/terminal/shell-integration/zsh/.zshenv", "# zsh\n");
      await writeFixture(packageRoot, "src/terminal/ghostty-vt/wasm/ghostty-vt.wasm", "wasm-vt");
      await writeFixture(
        packageRoot,
        "src/terminal/ghostty-vt/wasm/ghostty-callbacks.wasm",
        "wasm-cb",
      );
      await writeFixture(
        packageRoot,
        "src/server/internal-process/internal/ts-extension-loader.mjs",
        "export {};\n",
      );
      await writeFixture(packageRoot, "../../skills/paseo/SKILL.md", "# Paseo\n");
      await writeFixture(packageRoot, "scripts/mcp-stdio-socket-bridge-cli.mjs", "export {};\n");

      // Plant a stale skill file that must be pruned on copy.
      await writeFixture(packageRoot, "dist/server/skills/stale/SKILL.md", "# Stale\n");

      await copyServerRuntimeAssets("lib", { packageRoot });

      expect(
        await readFile(
          path.join(
            packageRoot,
            "dist/server/server/speech/providers/local/sherpa/assets/silero_vad.onnx",
          ),
          "utf8",
        ),
      ).toBe("fake-onnx");
      expect(
        await readFile(
          path.join(packageRoot, "dist/server/terminal/shell-integration/zsh/.zshenv"),
          "utf8",
        ),
      ).toBe("# zsh\n");
      expect(
        await readFile(
          path.join(packageRoot, "dist/src/terminal/shell-integration/zsh/.zshenv"),
          "utf8",
        ),
      ).toBe("# zsh\n");
      expect(
        await readFile(
          path.join(packageRoot, "dist/server/terminal/ghostty-vt/wasm/ghostty-vt.wasm"),
          "utf8",
        ),
      ).toBe("wasm-vt");
      expect(
        await readFile(
          path.join(packageRoot, "dist/src/terminal/ghostty-vt/wasm/ghostty-callbacks.wasm"),
          "utf8",
        ),
      ).toBe("wasm-cb");
      expect(
        await readFile(
          path.join(
            packageRoot,
            "dist/server/server/internal-process/internal/ts-extension-loader.mjs",
          ),
          "utf8",
        ),
      ).toBe("export {};\n");
      expect(
        await readFile(path.join(packageRoot, "dist/server/skills/paseo/SKILL.md"), "utf8"),
      ).toBe("# Paseo\n");
      expect(existsSync(path.join(packageRoot, "dist/server/skills/stale/SKILL.md"))).toBe(false);
      // Scripts-stage assets are not copied during lib stage.
      expect(
        existsSync(path.join(packageRoot, "dist/scripts/mcp-stdio-socket-bridge-cli.mjs")),
      ).toBe(false);

      await copyServerRuntimeAssets("scripts", { packageRoot });
      expect(
        await readFile(
          path.join(packageRoot, "dist/scripts/mcp-stdio-socket-bridge-cli.mjs"),
          "utf8",
        ),
      ).toBe("export {};\n");

      await expect(copyServerRuntimeAssets("unknown" as "lib", { packageRoot })).rejects.toThrow(
        /unknown/,
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("derives daemon trace inputs from traced manifest entries using the configured prefix", () => {
    const tracedAssets = SERVER_RUNTIME_ASSETS.filter((asset) => asset.trace);
    const untracedAssets = SERVER_RUNTIME_ASSETS.filter((asset) => !asset.trace);
    const defaultInputs = getDaemonTraceAssetInputs();
    const prefixedInputs = getDaemonTraceAssetInputs({ serverPrefix: "custom/server" });

    expect(defaultInputs).toHaveLength(tracedAssets.length);
    expect(untracedAssets.length).toBeGreaterThan(0);
    expect(prefixedInputs).toEqual(
      defaultInputs.map((entry) => entry.replace(/^packages\/server\//, "custom/server/")),
    );

    for (const asset of untracedAssets) {
      expect(defaultInputs.some((entry) => entry.includes(asset.destination))).toBe(false);
    }
  });

  it("lists all non-tsc server runtime code files and plugin directories for dependency auditing", () => {
    const { files, directories } = getPublishedServerCodeAssetSources({
      serverDir: SERVER_PACKAGE_ROOT,
    });
    const relFiles = files
      .map((filePath: string) =>
        path.relative(SERVER_PACKAGE_ROOT, filePath).split(path.sep).join("/"),
      )
      .sort();
    const relDirs = directories
      .map((dirPath: string) =>
        path.relative(SERVER_PACKAGE_ROOT, dirPath).split(path.sep).join("/"),
      )
      .sort();

    expect(relFiles).toEqual([
      "scripts/mcp-stdio-socket-bridge-cli.mjs",
      "src/server/agent/providers/opencode/bridge-plugin.mjs",
      "src/server/agent/providers/opencode/v2/bridge-plugin.mjs",
      "src/server/agent/providers/opencode/v2/state.mjs",
      "src/server/internal-process/internal/ts-extension-loader.mjs",
    ]);
    expect(relDirs).toEqual(["../../plugins"]);
  });
});
