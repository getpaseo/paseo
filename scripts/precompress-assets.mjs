import { createReadStream, createWriteStream } from "node:fs";
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";
import { isMainModule } from "./is-main-module.mjs";

// The daemon web server (packages/server/src/server/web-ui.ts) serves `<asset>.br` / `<asset>.gz`
// beside an asset when the client sends Accept-Encoding. Both the standalone daemon web UI and the
// desktop app's app-dist run this over the web export before it is packaged.
export const COMPRESS_EXTENSIONS = new Set([".html", ".js", ".css", ".json", ".svg", ".map"]);

export function parseBrotliQualityEnv(raw) {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  if (
    !Number.isInteger(value) ||
    String(value) !== raw.trim() ||
    value < zlibConstants.BROTLI_MIN_QUALITY ||
    value > zlibConstants.BROTLI_MAX_QUALITY
  ) {
    throw new Error(
      `Invalid PASEO_PRECOMPRESS_BROTLI_QUALITY=${JSON.stringify(raw)} (expected integer ${zlibConstants.BROTLI_MIN_QUALITY}..${zlibConstants.BROTLI_MAX_QUALITY})`,
    );
  }
  return value;
}

export async function compressFile(filePath, { brotliQuality } = {}) {
  await Promise.all([
    pipeline(
      createReadStream(filePath),
      createBrotliCompress({
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality ?? zlibConstants.BROTLI_MAX_QUALITY,
        },
      }),
      createWriteStream(`${filePath}.br`),
    ),
    pipeline(createReadStream(filePath), createGzip(), createWriteStream(`${filePath}.gz`)),
  ]);
}

async function collectCompressibleFiles(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectCompressibleFiles(entryPath, out);
    } else if (entry.isFile() && COMPRESS_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push(entryPath);
    }
  }
  return out;
}

export async function precompressAssets(dir, options = {}) {
  const files = await collectCompressibleFiles(dir);
  if (files.length === 0) return;

  const defaultConcurrency =
    typeof os.availableParallelism === "function" ? os.availableParallelism() : 4;
  const concurrency = Math.max(
    1,
    Math.min(files.length, options.concurrency ?? defaultConcurrency),
  );
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (nextIndex < files.length) {
        const filePath = files[nextIndex++];
        await compressFile(filePath, options);
      }
    }),
  );
}

if (isMainModule(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("Usage: node scripts/precompress-assets.mjs <dir>");
    process.exit(2);
  }
  const started = Date.now();
  try {
    const brotliQuality = parseBrotliQualityEnv(process.env.PASEO_PRECOMPRESS_BROTLI_QUALITY);
    await precompressAssets(path.resolve(dir), { brotliQuality });
    console.log(`Precompressed ${dir} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
