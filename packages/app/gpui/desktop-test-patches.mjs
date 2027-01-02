import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Extracts `[patch.crates-io]` from a throwaway autolinked Cargo.toml and merges any
 * unmanaged patch entries (such as the pinned `gpui-base` fork) from the desktop app's
 * `Cargo.toml`, so every native bridge test runner resolves the exact same dependency graph.
 */
export function buildMergedPatchTable(testManifestPath, appManifestPath) {
  const testManifest = readFileSync(testManifestPath, "utf8");
  const appManifest = readFileSync(appManifestPath, "utf8");
  const [testPatchTable] = testManifest.match(/^\[patch\.crates-io\]$(\n(?!\[).*)*/mu) ?? [];
  if (!testPatchTable) {
    throw new Error(`Missing [patch.crates-io] in ${testManifestPath}`);
  }
  const [appPatchTable] = appManifest.match(/^\[patch\.crates-io\]$(\n(?!\[).*)*/mu) ?? [];
  if (!appPatchTable) {
    return `${testPatchTable.trimEnd()}\n`;
  }

  const endMarker = "# End managed by autolink.";
  const endIdx = appPatchTable.indexOf(endMarker);
  const extraLines =
    endIdx === -1
      ? []
      : appPatchTable
          .slice(endIdx + endMarker.length)
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && !line.startsWith("#"));

  return [testPatchTable.trimEnd(), ...extraLines].join("\n") + "\n";
}

export function appManifestPathFrom(gpuiAppDir) {
  return path.join(gpuiAppDir, "desktop/Cargo.toml");
}
