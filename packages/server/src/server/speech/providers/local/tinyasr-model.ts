import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { downloadToFile, type SherpaOnnxModelInstallProgress } from "./sherpa/model-downloader.js";

// Apache-2.0. Pin the WASM ABI and its compatible weights together.
const source =
  "https://raw.githubusercontent.com/dkaraush/tinyasr/17d480f8b9fba8cce6e46d91e4c66a339df0e00a";
export const tinyAsrWasmHash = "a33ce76c093155b1f8a410837778b07ca76bd15911c4c397b8ed23acaa6c8e86";
const runtime = { file: "web/tinyasr.wasm", size: 1017410, sha256: tinyAsrWasmHash };
const vad = {
  file: "models/silero_vad.onnx.gz",
  size: 1936861,
  sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
};
const lid = {
  file: "models/tinylid.bin.gz",
  size: 3878012,
  sha256: "3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79",
};

function pack<T extends string>(
  name: T,
  label: string,
  codes: readonly string[],
  size: number,
  sha256: string,
) {
  const weights = name + ".tzf";
  const assets = [
    runtime,
    vad,
    ...(codes.length > 1 ? [lid] : []),
    { file: "models/" + weights + ".gz", size, sha256 },
  ];
  return {
    id: `tinyasr-${name}` as const,
    kind: "stt-offline" as const,
    label: `TinyASR (${label})`,
    description:
      codes.length === 1
        ? `Local ${label} transcription.`
        : `Detects the spoken language for each segment (${label}).`,
    languages: codes.map((code) => {
      if (code === "ku-Kurmanji") return "kmr";
      if (code === "ku-Sorani") return "ckb";
      return code.split("-")[0];
    }),
    codes,
    weights,
    assets,
    defaultFor: undefined,
    downloadSizeBytes: assets.reduce((n, a) => n + a.size, 0),
    requiredFiles: assets.map((a) => path.basename(a.file, ".gz")),
  };
}

// Use the model's primary spelling for each language. TinyLID cannot distinguish
// writing systems from audio. The decoder needs the exact variant code.
export const tinyAsrModels = [
  pack(
    "am",
    "Amharic",
    ["am"],
    36730123,
    "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827",
  ),
  pack(
    "ar",
    "Arabic",
    ["ar"],
    31288207,
    "5fe1ead077de58c3ad899b9ca8f25bf64797872ca8f8a380d41a8ed927e8cbb4",
  ),
  pack(
    "be",
    "Belarusian",
    ["be"],
    36771925,
    "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744",
  ),
  pack(
    "bn",
    "Bengali",
    ["bn"],
    35834382,
    "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791",
  ),
  pack(
    "bg-sr-hr-bs-sl-mk",
    "Bulgarian, Serbian, Croatian, Bosnian, Slovenian, Macedonian",
    ["bg", "sr", "hr", "bs", "sl", "mk"],
    36792926,
    "633afa5ce0d5f8395bf340c40d74135e8c688e9039d7a29b2f3793ceb1fe55a9",
  ),
  pack(
    "my",
    "Burmese",
    ["my"],
    35838550,
    "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce",
  ),
  pack(
    "yue",
    "Cantonese",
    ["yue"],
    39728127,
    "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e",
  ),
  pack(
    "zh",
    "Chinese, Simplified",
    ["zh-Hans"],
    37248441,
    "5c381dab6ed388ac485c957835e3fe0d67edaebf00c98163b0666dabab478eea",
  ),
  pack(
    "nl-sv-no-da-is-af",
    "Dutch, Swedish, Norwegian, Danish, Icelandic, Afrikaans",
    ["nl", "sv", "no-Bokmål", "da", "is", "af"],
    38278216,
    "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234",
  ),
  pack(
    "en",
    "English",
    ["en-US"],
    35370459,
    "90099a89382206519d84202a902d818cac6779187932e2b1f4571c48ba314574",
  ),
  pack(
    "en-km",
    "English, Khmer",
    ["en", "km"],
    30127841,
    "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590",
  ),
  pack(
    "en-fa",
    "English, Persian",
    ["en", "fa"],
    30111631,
    "026ec5da9f9eede7619f2c18e1fe2766a389dd6368f998572d2edc7cb9e36411",
  ),
  pack(
    "en-ru-uk",
    "English, Russian, Ukrainian",
    ["en", "ru", "uk"],
    33400935,
    "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
  ),
  pack(
    "en-es-it-pt",
    "English, Spanish, Italian, Portuguese",
    ["en", "es", "it", "pt"],
    32201841,
    "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
  ),
  pack(
    "uz",
    "English, Uzbek",
    ["en", "uz-Latn"],
    34192850,
    "525696fb30a35ca5adb5615faec55553f451b9c2aa5401b33fa15bec2ae833b6",
  ),
  pack(
    "fr-de",
    "French, German",
    ["fr", "de"],
    32274593,
    "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226",
  ),
  pack(
    "ka-hy",
    "Georgian, Armenian",
    ["ka", "hy"],
    36813389,
    "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b",
  ),
  pack(
    "el",
    "Greek",
    ["el"],
    35845004,
    "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361",
  ),
  pack(
    "gu-bn-pa-si-or-as",
    "Gujarati, Bengali, Punjabi, Sinhala, Odia, Assamese",
    ["gu", "bn", "pa", "si", "or", "as"],
    38290793,
    "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d",
  ),
  pack(
    "he",
    "Hebrew",
    ["he"],
    37799563,
    "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365",
  ),
  pack(
    "hi-mr-ur",
    "Hindi, Marathi, Urdu",
    ["hi", "mr", "ur"],
    31845599,
    "5f537351717b1770462a9d5b5c073e02a8f861b7610afcf517f7b7127cff3840",
  ),
  pack(
    "hu-fi-et",
    "Hungarian, Finnish, Estonian",
    ["hu", "fi", "et"],
    37774766,
    "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353",
  ),
  pack(
    "id-ms",
    "Indonesian, Malay",
    ["id", "ms"],
    31307751,
    "6182c427226c7ac59e92690fb86cde8414eba8ecb41af1d048bfb19d0e552756",
  ),
  pack(
    "ja",
    "Japanese",
    ["ja"],
    38764152,
    "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7",
  ),
  pack(
    "kk-ky",
    "Kazakh, Kyrgyz",
    ["kk", "ky"],
    37766871,
    "8cebf29c2f128fbbeed46a93681f47303dc80d0418a723671ba56fe2c2da1f06",
  ),
  pack(
    "ko",
    "Korean",
    ["ko"],
    37771646,
    "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0",
  ),
  pack(
    "ku",
    "Kurdish",
    ["ku-Kurmanji", "ku-Sorani"],
    36787172,
    "9036cad19914bbdef6e57e75632c397bfea8a38fa2c247ac07098deb73e4b04a",
  ),
  pack(
    "lt-lv",
    "Lithuanian, Latvian",
    ["lt", "lv"],
    36807639,
    "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991",
  ),
  pack(
    "mn",
    "Mongolian",
    ["mn"],
    36715471,
    "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295",
  ),
  pack(
    "fa",
    "Persian",
    ["fa"],
    35815700,
    "aaec798b1752cac92070a21f76ade1eb5773d118990345006f92891978a81514",
  ),
  pack(
    "pl-cs-sk",
    "Polish, Czech, Slovak",
    ["pl", "cs", "sk"],
    31813790,
    "571550b959e5214de3d8426db75cf108eda63bb532795200c32f0838fbb91849",
  ),
  pack(
    "ro-sq",
    "Romanian, Albanian",
    ["ro", "sq"],
    36809390,
    "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91",
  ),
  pack(
    "tg",
    "Tajik",
    ["tg"],
    36742404,
    "33eaf337b15c98673606e8865be06aa5847c329aed16fd623ac80cdf46592785",
  ),
  pack(
    "ta-te-kn-ml",
    "Tamil, Telugu, Kannada, Malayalam",
    ["ta", "te", "kn", "ml"],
    38749394,
    "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853",
  ),
  pack(
    "tt-ba",
    "Tatar, Bashkir",
    ["tt", "ba"],
    37754690,
    "ef115fb5378a2dfed47504c39383fb64a57561fdc417044e1732a2959b7feb7c",
  ),
  pack(
    "th-lo",
    "Thai, Lao",
    ["th", "lo"],
    36804890,
    "eb8454822468b5d6b84846cd51ad92b1714278d435cefb818f8b43de68916e5c",
  ),
  pack(
    "tr-az",
    "Turkish, Azerbaijani",
    ["tr", "az"],
    31313514,
    "84120b4649fa4d0d44888ef149d03cac9e4cdfd895d3dd17739f07cc63c85f67",
  ),
  pack(
    "tk",
    "Turkmen",
    ["tk"],
    36778359,
    "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967",
  ),
  pack(
    "vi",
    "Vietnamese",
    ["vi"],
    36794081,
    "3181dd5e2382c447fb09e204b90dd43f5cf93d44dab32ee20bb2b162cee139bb",
  ),
];
export type TinyAsrModel = (typeof tinyAsrModels)[number];
export type TinyAsrId = TinyAsrModel["id"];
const catalog = new Map<string, TinyAsrModel>(tinyAsrModels.map((model) => [model.id, model]));

export function isTinyAsrId(id: string): id is TinyAsrId {
  return catalog.has(id);
}

export function getTinyAsrModel(id: TinyAsrId) {
  const model = catalog.get(id);
  if (!model) throw new Error("Unknown TinyASR model: " + id);
  return model;
}

export function tinyAsrDir(root: string, id: TinyAsrId) {
  return path.join(root, id);
}

export async function hasTinyAsr(root: string, id: TinyAsrId) {
  for (const file of getTinyAsrModel(id).requiredFiles) {
    const info = await stat(path.join(tinyAsrDir(root, id), file)).catch(() => undefined);
    if (!info?.isFile() || !info.size) return false;
  }
  return true;
}

export async function installTinyAsr(options: {
  modelId: TinyAsrId;
  modelsDir: string;
  signal?: AbortSignal;
  onProgress?: (progress: SherpaOnnxModelInstallProgress) => void;
}) {
  const { modelsDir, signal, onProgress, modelId } = options;
  const { assets, downloadSizeBytes } = getTinyAsrModel(modelId);
  const dir = tinyAsrDir(modelsDir, modelId);
  if (await hasTinyAsr(modelsDir, modelId)) return dir;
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
            totalBytes: downloadSizeBytes,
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
