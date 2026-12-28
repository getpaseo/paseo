import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { isMainModule } from "./is-main-module.mjs";

// Cloudflare Pages (app.paseo.sh) rejects any file over 25 MiB. The ceiling leaves 1 MiB of
// headroom so a regression fails in pull-request CI instead of at release-tag deploy time.
export const WEB_EXPORT_FILE_CEILING_BYTES = 24 * 1024 * 1024;

export async function findOversizedFiles(dir, ceilingBytes = WEB_EXPORT_FILE_CEILING_BYTES) {
  const oversized = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      oversized.push(...(await findOversizedFiles(entryPath, ceilingBytes)));
    } else if (entry.isFile()) {
      const { size } = await stat(entryPath);
      if (size >= ceilingBytes) oversized.push({ file: entryPath, size });
    }
  }
  return oversized;
}

if (isMainModule(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("Usage: node scripts/check-web-export-size.mjs <web-export-dir>");
    process.exit(2);
  }
  const root = path.resolve(dir);
  const oversized = await findOversizedFiles(root);
  if (oversized.length > 0) {
    const mib = (bytes) => (bytes / 1024 / 1024).toFixed(2);
    console.error(
      `Web export files must stay under ${mib(WEB_EXPORT_FILE_CEILING_BYTES)} MiB (Cloudflare Pages allows 25 MiB):`,
    );
    for (const { file, size } of oversized) {
      console.error(`  ${path.relative(root, file)} is ${mib(size)} MiB (${size} bytes)`);
    }
    process.exit(1);
  }
  console.log(`Every file in ${dir} is under ${WEB_EXPORT_FILE_CEILING_BYTES} bytes.`);
}
