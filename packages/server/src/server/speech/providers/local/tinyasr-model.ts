import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { downloadToFile, type SherpaOnnxModelInstallProgress } from "./sherpa/model-downloader.js";

// Apache-2.0. Pin the WASM ABI and its compatible weights together.
const source =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/c2e03f26442ab2e4b9e14c3919a85eede2f86d84";
export const tinyAsrWasmHash = "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7";
const assets = [
  { file: "web/tinyasr.wasm", size: 885977, sha256: tinyAsrWasmHash },
  {
    file: "models/silero_vad.onnx.gz",
    size: 1936861,
    sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
  },
  {
    file: "models/tinylid.bin.gz",
    size: 3878012,
    sha256: "3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79",
  },
  {
    file: "models/en-ru-uk.tzf.gz",
    size: 33400935,
    sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
  },
];
export const tinyAsrModel = {
  id: "tinyasr-en-ru-uk",
  kind: "stt-offline",
  label: "TinyASR (English, Russian, Ukrainian)",
  description: "Detects English, Russian or Ukrainian for each speech segment.",
  languages: ["en", "ru", "uk"],
  defaultFor: undefined,
  downloadSizeBytes: assets.reduce((n, a) => n + a.size, 0),
  requiredFiles: assets.map((a) => path.basename(a.file, ".gz")),
} as const;

export function tinyAsrDir(root: string) {
  return path.join(root, tinyAsrModel.id);
}

export async function hasTinyAsr(root: string) {
  for (const file of tinyAsrModel.requiredFiles) {
    const info = await stat(path.join(tinyAsrDir(root), file)).catch(() => undefined);
    if (!info?.isFile() || !info.size) return false;
  }
  return true;
}

export async function installTinyAsr(options: {
  modelsDir: string;
  signal?: AbortSignal;
  onProgress?: (progress: SherpaOnnxModelInstallProgress) => void;
}) {
  const { modelsDir, signal, onProgress } = options;
  const dir = tinyAsrDir(modelsDir);
  if (await hasTinyAsr(modelsDir)) return dir;
  await mkdir(modelsDir, { recursive: true });
  const stage = await mkdtemp(dir + ".install-");
  try {
    let completed = 0;
    for (const asset of assets) {
      const outputPath = path.join(stage, path.basename(asset.file));
      await downloadToFile({
        url: source + "/" + asset.file,
        outputPath,
        expectedBytes: asset.size,
        signal,
        onProgress: (bytes) =>
          onProgress?.({
            phase: "downloading",
            receivedBytes: completed + bytes,
            totalBytes: tinyAsrModel.downloadSizeBytes,
          }),
      });
      const data = await readFile(outputPath, { signal });
      if (
        data.length !== asset.size ||
        createHash("sha256").update(data).digest("hex") !== asset.sha256
      )
        throw new Error("Invalid TinyASR download: " + asset.file);
      completed += data.length;
    }
    onProgress?.({ phase: "extracting" });
    for (const asset of assets) {
      if (!asset.file.endsWith(".gz")) continue;
      const file = path.join(stage, path.basename(asset.file));
      await pipeline(createReadStream(file), createGunzip(), createWriteStream(file.slice(0, -3)), {
        signal,
      });
      await rm(file);
    }
    signal?.throwIfAborted();
    await rm(dir, { recursive: true, force: true });
    await rename(stage, dir);
    return dir;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
