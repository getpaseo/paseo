import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

function gooseConfigDirectory(env: Readonly<Record<string, string>>): string {
  if (env.GOOSE_PATH_ROOT && isAbsolute(env.GOOSE_PATH_ROOT)) {
    return join(env.GOOSE_PATH_ROOT, "config");
  }
  if (process.platform === "win32") {
    const roaming = env.APPDATA || join(env.USERPROFILE || homedir(), "AppData", "Roaming");
    return join(roaming, "Block", "goose", "config");
  }
  const configHome =
    env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
      ? env.XDG_CONFIG_HOME
      : join(env.HOME || homedir(), ".config");
  return join(configHome, "goose");
}

export async function gooseConfigFingerprint(
  env: Readonly<Record<string, string>>,
): Promise<string> {
  const configDirectory = gooseConfigDirectory(env);
  const customDirectory = join(configDirectory, "custom_providers");
  const customFiles = await readdir(customDirectory).catch(() => []);
  const configFiles = [
    join(configDirectory, "config.yaml"),
    join(configDirectory, "secrets.yaml"),
    ...customFiles
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => join(customDirectory, name)),
  ];
  // A missing or inaccessible file still leaves Goose in charge of discovery and diagnostics.
  // Metadata detects edits and atomic replacements without reading file-backed credentials.
  const metadata = await Promise.all(
    configFiles.map(async (file) => {
      const info = await stat(file, { bigint: true }).catch(() => null);
      return [
        file,
        info?.isFile() ? [info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String) : null,
      ];
    }),
  );
  return createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
}
