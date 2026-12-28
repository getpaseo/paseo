import { createHash } from "node:crypto";
import { createReadStream, writeFileSync } from "node:fs";
import path from "node:path";
import { isMainModule } from "./is-main-module.mjs";
import { collectAssets } from "./upload-release-assets.mjs";

export async function writeChecksums(directory, name) {
  const files = collectAssets(directory).filter(
    (file) => !path.basename(file).startsWith("SHA256SUMS-"),
  );
  if (!files.length) throw new Error(`No release assets in ${directory}`);
  const lines = [];
  for (const file of files) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    lines.push(`${hash.digest("hex")}  ${path.basename(file)}`);
  }
  writeFileSync(path.join(directory, name), `${lines.join("\n")}\n`);
}

if (isMainModule(import.meta.url)) {
  const [directory, name] = process.argv.slice(2);
  if (!directory || !name)
    throw new Error("Usage: node scripts/release-checksums.mjs <directory> <name>");
  await writeChecksums(directory, name);
}
