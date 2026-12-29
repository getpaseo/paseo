import { z } from "zod";

export type SherpaOnnxModelKind = "stt-offline" | "tts";
export type LocalSpeechRuntime = "sherpa-onnx" | "transcribe-cpp";

type DefaultModelRole = "stt" | "tts";

// How the local runtime loads a model, with file names relative to the extracted directory.
export type SttEngine =
  | { family: "transducer"; encoder: string; decoder: string; joiner: string; tokens: string }
  | { family: "whisper"; encoder: string; decoder: string; tokens: string }
  | { family: "sense_voice"; model: string; tokens: string }
  | { family: "dolphin"; model: string; tokens: string }
  | { family: "nemo_ctc"; model: string; tokens: string }
  | { family: "transcribe_cpp"; model: string };

export type TtsEngine =
  | {
      family: "kokoro";
      model: string;
      voices: string;
      tokens: string;
      dataDir: string;
      // Multi-language Kokoro models read pronunciations from these instead of espeak alone.
      lexicons?: readonly string[];
      dictDir?: string;
      ruleFsts?: readonly string[];
    }
  | { family: "kitten"; model: string; voices: string; tokens: string; dataDir: string }
  | { family: "vits"; model: string; tokens: string; dataDir: string };

interface SherpaOnnxCatalogEntryBase {
  label: string;
  // One user-facing sentence shown before download.
  description: string;
  // BCP 47 language tags the model transcribes or speaks.
  languages: readonly string[];
  // Exact size of the release archive. The downloader rejects any other size.
  downloadSizeBytes: number;
  sha256: string;
  archiveUrl: string;
  extractedDir: string;
  format?: "tar.bz2" | "gguf";
  defaultFor?: DefaultModelRole;
}

type SherpaOnnxCatalogEntry =
  | (SherpaOnnxCatalogEntryBase & { kind: "stt-offline"; engine: SttEngine })
  | (SherpaOnnxCatalogEntryBase & { kind: "tts"; engine: TtsEngine });

// Every sherpa-onnx release archive extracts to a directory named after the archive.
function releaseArchive(tag: "asr-models" | "tts-models", name: string) {
  return {
    archiveUrl: `https://github.com/k2-fsa/sherpa-onnx/releases/download/${tag}/${name}.tar.bz2`,
    extractedDir: name,
  };
}

function transcribeCppGguf(extractedDir: string, repo: string, file: string) {
  return {
    archiveUrl: `https://huggingface.co/handy-computer/${repo}/resolve/main/${file}`,
    extractedDir,
    format: "gguf" as const,
    engine: { family: "transcribe_cpp", model: file } as const satisfies SttEngine,
  };
}

// Cohere Transcribe 2.0 Nano supports 14 languages with automatic language detection.
const COHERE_LANGUAGES = [
  "en",
  "fr",
  "de",
  "it",
  "es",
  "pt",
  "el",
  "nl",
  "pl",
  "zh",
  "ja",
  "ko",
  "vi",
  "ar",
] as const;

// NVIDIA Nemotron 3.5 ASR Streaming 0.6B supports 40 language-locales with auto-detection.
const NEMOTRON_35_LANGUAGES = [
  "ar",
  "bg",
  "cs",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "fi",
  "fr",
  "he",
  "hi",
  "hr",
  "hu",
  "id",
  "it",
  "ja",
  "ko",
  "lt",
  "lv",
  "ms",
  "nl",
  "no",
  "pl",
  "pt",
  "ro",
  "ru",
  "sk",
  "sl",
  "sv",
  "th",
  "tr",
  "uk",
  "vi",
  "zh",
] as const;

const PARAKEET_INT8_ENGINE = {
  family: "transducer",
  encoder: "encoder.int8.onnx",
  decoder: "decoder.int8.onnx",
  joiner: "joiner.int8.onnx",
  tokens: "tokens.txt",
} as const satisfies SttEngine;

function whisperEngine(size: string): SttEngine {
  return {
    family: "whisper",
    encoder: `${size}-encoder.int8.onnx`,
    decoder: `${size}-decoder.int8.onnx`,
    tokens: `${size}-tokens.txt`,
  };
}

function piperEngine(voice: string): TtsEngine {
  return {
    family: "vits",
    model: `${voice}.onnx`,
    tokens: "tokens.txt",
    dataDir: "espeak-ng-data",
  };
}

// Parakeet TDT v3 transcribes these 25 European languages and detects which one is spoken.
const PARAKEET_V3_LANGUAGES = [
  "bg",
  "hr",
  "cs",
  "da",
  "nl",
  "en",
  "et",
  "fi",
  "fr",
  "de",
  "el",
  "hu",
  "it",
  "lv",
  "lt",
  "mt",
  "pl",
  "pt",
  "ro",
  "sk",
  "sl",
  "es",
  "sv",
  "ru",
  "uk",
] as const;

// The 99 languages multilingual Whisper models transcribe, detecting which one is spoken.
const WHISPER_LANGUAGES = [
  "en",
  "zh",
  "de",
  "es",
  "ru",
  "ko",
  "fr",
  "ja",
  "pt",
  "tr",
  "pl",
  "ca",
  "nl",
  "ar",
  "sv",
  "it",
  "id",
  "hi",
  "fi",
  "vi",
  "he",
  "uk",
  "el",
  "ms",
  "cs",
  "ro",
  "da",
  "hu",
  "ta",
  "no",
  "th",
  "ur",
  "hr",
  "bg",
  "lt",
  "la",
  "mi",
  "ml",
  "cy",
  "sk",
  "te",
  "fa",
  "lv",
  "bn",
  "sr",
  "az",
  "sl",
  "kn",
  "et",
  "mk",
  "br",
  "eu",
  "is",
  "hy",
  "ne",
  "mn",
  "bs",
  "kk",
  "sq",
  "sw",
  "gl",
  "mr",
  "pa",
  "si",
  "km",
  "sn",
  "yo",
  "so",
  "af",
  "oc",
  "ka",
  "be",
  "tg",
  "sd",
  "gu",
  "am",
  "yi",
  "lo",
  "uz",
  "fo",
  "ht",
  "ps",
  "tk",
  "nn",
  "mt",
  "sa",
  "lb",
  "my",
  "bo",
  "tl",
  "mg",
  "as",
  "tt",
  "haw",
  "ln",
  "ha",
  "ba",
  "jv",
  "su",
] as const;

// Dolphin's 40 Eastern languages. It also covers 22 Chinese dialects under "zh".
const DOLPHIN_LANGUAGES = [
  "zh",
  "ja",
  "th",
  "ru",
  "ko",
  "id",
  "vi",
  "yue",
  "hi",
  "ur",
  "ms",
  "uz",
  "ar",
  "fa",
  "bn",
  "ta",
  "te",
  "ug",
  "gu",
  "my",
  "tl",
  "kk",
  "or",
  "ne",
  "mn",
  "km",
  "jv",
  "lo",
  "si",
  "fil",
  "ps",
  "pa",
  "kab",
  "ba",
  "ks",
  "tg",
  "su",
  "mr",
  "ky",
  "az",
] as const;

export const SHERPA_ONNX_MODEL_CATALOG = {
  "parakeet-tdt-0.6b-v2-int8": {
    kind: "stt-offline",
    label: "Parakeet v2",
    description: "Accurate English transcription that runs well on a laptop CPU.",
    languages: ["en"],
    downloadSizeBytes: 482_423_982,
    sha256: "32138e576b4f074155bb3c51f3a7c242c741948b5fce2c6e670cfbf43ccd4775",
    ...releaseArchive("asr-models", "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8"),
    engine: PARAKEET_INT8_ENGINE,
    defaultFor: "stt",
  },
  "parakeet-tdt-110m-en-int8": {
    kind: "stt-offline",
    label: "Parakeet Small",
    description: "Small, fast English model with punctuation. A quick download for any laptop.",
    languages: ["en"],
    downloadSizeBytes: 108_035_095,
    sha256: "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b",
    ...releaseArchive("asr-models", "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8"),
    engine: PARAKEET_INT8_ENGINE,
  },
  "parakeet-tdt-0.6b-v3-int8": {
    kind: "stt-offline",
    label: "Parakeet v3",
    description: "Parakeet for 25 European languages, detecting which one you speak.",
    languages: PARAKEET_V3_LANGUAGES,
    downloadSizeBytes: 488_140_948,
    sha256: "45894326b0394a80b928be7f80dad937e94275acd0ebbd8de356c95f4d539f9d",
    ...releaseArchive("asr-models", "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"),
    engine: PARAKEET_INT8_ENGINE,
  },
  "whisper-tiny-en": {
    kind: "stt-offline",
    label: "Whisper Tiny (English)",
    description: "Small English Whisper model. Quick to download, less accurate than Parakeet.",
    languages: ["en"],
    downloadSizeBytes: 118_071_777,
    sha256: "2bd6cf965c8bb3e068ef9fa2191387ee63a9dfa2a4e37582a8109641c20005dd",
    ...releaseArchive("asr-models", "sherpa-onnx-whisper-tiny.en"),
    engine: whisperEngine("tiny.en"),
  },
  "whisper-base": {
    kind: "stt-offline",
    label: "Whisper Base",
    description: "Compact Whisper model for 99 languages, detecting which one you speak.",
    languages: WHISPER_LANGUAGES,
    downloadSizeBytes: 207_557_382,
    sha256: "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de",
    ...releaseArchive("asr-models", "sherpa-onnx-whisper-base"),
    engine: whisperEngine("base"),
  },
  "whisper-turbo": {
    kind: "stt-offline",
    label: "Whisper Turbo",
    description: "Whisper's most accurate model for 99 languages and Cantonese. Slower on a CPU.",
    languages: [...WHISPER_LANGUAGES, "yue"],
    downloadSizeBytes: 563_790_207,
    sha256: "b11acbbcd660b44a8e0df33724feb5aaa709cf65668f2823d59f656312544f22",
    ...releaseArchive("asr-models", "sherpa-onnx-whisper-turbo"),
    engine: whisperEngine("turbo"),
  },
  "sense-voice-int8": {
    kind: "stt-offline",
    label: "SenseVoice",
    description: "Chinese, Cantonese, English, Japanese and Korean, detecting which one you speak.",
    languages: ["zh", "yue", "en", "ja", "ko"],
    downloadSizeBytes: 165_783_878,
    sha256: "7305f7905bfcf77fa0b39388a313f3da35c68d971661a65475b56fb2162c8e63",
    ...releaseArchive("asr-models", "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09"),
    engine: { family: "sense_voice", model: "model.int8.onnx", tokens: "tokens.txt" },
  },
  "dolphin-base-int8": {
    kind: "stt-offline",
    label: "Dolphin",
    description: "Small model for 40 Asian and Middle Eastern languages and Chinese dialects.",
    languages: DOLPHIN_LANGUAGES,
    downloadSizeBytes: 80_671_385,
    sha256: "6f23da2303c3c2e5fa6445c450fa2a7133cd57e3da070ae5f97ab9e0dfbb4a54",
    ...releaseArchive("asr-models", "sherpa-onnx-dolphin-base-ctc-multi-lang-int8-2025-04-02"),
    engine: { family: "dolphin", model: "model.int8.onnx", tokens: "tokens.txt" },
  },
  "giga-am-v3-ru": {
    kind: "stt-offline",
    label: "GigaAM v3 (Russian)",
    description: "Russian transcription with punctuation.",
    languages: ["ru"],
    downloadSizeBytes: 170_197_019,
    sha256: "f9620a0099019c6afcee26525ef9ed3297fa50dd5691c1902af0c948fc1a470b",
    ...releaseArchive(
      "asr-models",
      "sherpa-onnx-nemo-transducer-punct-giga-am-v3-russian-2025-12-16",
    ),
    engine: {
      family: "transducer",
      encoder: "encoder.int8.onnx",
      decoder: "decoder.onnx",
      joiner: "joiner.onnx",
      tokens: "tokens.txt",
    },
  },
  "parakeet-tdt-ctc-0.6b-ja-int8": {
    kind: "stt-offline",
    label: "Parakeet (Japanese)",
    description: "Japanese transcription with punctuation.",
    languages: ["ja"],
    downloadSizeBytes: 489_389_564,
    sha256: "4b0a800ef29f4f4c8667339bf6f60d5bfdc2852ddc9dc5741aea65b6f8d1306b",
    ...releaseArchive("asr-models", "sherpa-onnx-nemo-parakeet-tdt_ctc-0.6b-ja-35000-int8"),
    engine: { family: "nemo_ctc", model: "model.int8.onnx", tokens: "tokens.txt" },
  },
  "gguf-parakeet-tdt-0.6b-v2-q8": {
    kind: "stt-offline",
    label: "Parakeet v2 (GGUF)",
    description: "Parakeet TDT 0.6B v2 via transcribe.cpp (GPU or CPU).",
    languages: ["en"],
    downloadSizeBytes: 729_574_912,
    sha256: "f0d0e99cebb6d3b83f1f7069b82b5d3c2e39a54545b0da039cb4bafd9c4e5caa",
    ...transcribeCppGguf(
      "gguf-parakeet-tdt-0.6b-v2-q8",
      "parakeet-tdt-0.6b-v2-gguf",
      "parakeet-tdt-0.6b-v2-Q8_0.gguf",
    ),
  },
  "gguf-parakeet-tdt-0.6b-v3-q8": {
    kind: "stt-offline",
    label: "Parakeet v3 (GGUF)",
    description: "Parakeet TDT 0.6B v3 for 25 European languages via transcribe.cpp.",
    languages: PARAKEET_V3_LANGUAGES,
    downloadSizeBytes: 739_508_576,
    sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
    ...transcribeCppGguf(
      "gguf-parakeet-tdt-0.6b-v3-q8",
      "parakeet-tdt-0.6b-v3-gguf",
      "parakeet-tdt-0.6b-v3-Q8_0.gguf",
    ),
  },
  "gguf-cohere-transcribe-2.0-nano-q8": {
    kind: "stt-offline",
    label: "Cohere Transcribe 2.0 Nano (GGUF)",
    description: "450M multilingual model (14 languages) via transcribe.cpp with GPU/CPU support.",
    languages: COHERE_LANGUAGES,
    downloadSizeBytes: 527_797_280,
    sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89",
    ...transcribeCppGguf(
      "gguf-cohere-transcribe-2.0-nano-q8",
      "cohere-transcribe-2.0-nano-gguf",
      "cohere-transcribe-2.0-nano-Q8_0.gguf",
    ),
  },
  "gguf-moonshine-streaming-medium-q8": {
    kind: "stt-offline",
    label: "Moonshine Streaming Medium (GGUF)",
    description: "245M low-latency English streaming model via transcribe.cpp (GPU/CPU).",
    languages: ["en"],
    downloadSizeBytes: 295_793_568,
    sha256: "f7c9564249b508f6012927ec4f9e536087da53a7047f858ca9975bea5f75299e",
    ...transcribeCppGguf(
      "gguf-moonshine-streaming-medium-q8",
      "moonshine-streaming-medium-gguf",
      "moonshine-streaming-medium-Q8_0.gguf",
    ),
  },
  "gguf-nemotron-3.5-asr-streaming-0.6b-q8": {
    kind: "stt-offline",
    label: "Nemotron 3.5 Streaming (GGUF)",
    description: "NVIDIA 600M multilingual streaming ASR (40 locales) via transcribe.cpp.",
    languages: NEMOTRON_35_LANGUAGES,
    downloadSizeBytes: 751_094_240,
    sha256: "b94545b313b3223fda7b2857a52681da813935c2127643d1e9ff0c23d988089c",
    ...transcribeCppGguf(
      "gguf-nemotron-3.5-asr-streaming-0.6b-q8",
      "nemotron-3.5-asr-streaming-0.6b-gguf",
      "nemotron-3.5-asr-streaming-0.6b-Q8_0.gguf",
    ),
  },
  "kokoro-en-v0_19": {
    kind: "tts",
    label: "Kokoro (English)",
    description: "Natural-sounding English voice for voice mode replies.",
    languages: ["en"],
    downloadSizeBytes: 319_625_534,
    sha256: "912804855a04745fa77a30be545b3f9a5d15c4d66db00b88cbcd4921df605ac7",
    ...releaseArchive("tts-models", "kokoro-en-v0_19"),
    engine: {
      family: "kokoro",
      model: "model.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
    },
    defaultFor: "tts",
  },
  "kokoro-int8-en-v0_19": {
    kind: "tts",
    label: "Kokoro Lite (English)",
    description: "The same Kokoro English voices, quantized to a third of the download.",
    languages: ["en"],
    downloadSizeBytes: 103_248_205,
    sha256: "c9f0dd393615805b0bab050c340834d5e684e732aec91c0e860cd30e982c08bd",
    ...releaseArchive("tts-models", "kokoro-int8-en-v0_19"),
    engine: {
      family: "kokoro",
      model: "model.int8.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
    },
  },
  "kokoro-int8-multi-lang-v1_1": {
    kind: "tts",
    label: "Kokoro (Chinese and English)",
    description: "Kokoro voices that speak both Mandarin Chinese and English.",
    languages: ["zh", "en"],
    downloadSizeBytes: 147_052_523,
    sha256: "259c9c8bc906d6078e4e0570421885dabb68b539c2f970fcbb890a58eeaf3e9c",
    ...releaseArchive("tts-models", "kokoro-int8-multi-lang-v1_1"),
    engine: {
      family: "kokoro",
      model: "model.int8.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
      lexicons: ["lexicon-us-en.txt", "lexicon-zh.txt"],
      dictDir: "dict",
      ruleFsts: ["date-zh.fst", "phone-zh.fst", "number-zh.fst"],
    },
  },
  // Kitten v0.8 needs a newer sherpa-onnx than we pin; v0.2 loads on 1.12.28.
  "kitten-nano-en-v0_2-fp16": {
    kind: "tts",
    label: "Kitten Nano (English)",
    description: "Tiny, very fast English voice.",
    languages: ["en"],
    downloadSizeBytes: 26_586_708,
    sha256: "0345a8a2f4a710cb8f7912c9a731ded8b3e1e69b33a871efa95c2e64651518fe",
    ...releaseArchive("tts-models", "kitten-nano-en-v0_2-fp16"),
    engine: {
      family: "kitten",
      model: "model.fp16.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
    },
  },
  "piper-en-us-libritts-r": {
    kind: "tts",
    label: "Piper LibriTTS (US English)",
    description: "Lightweight American English voice.",
    languages: ["en-US"],
    downloadSizeBytes: 23_398_348,
    sha256: "7e4552e239988f4896872822b56e99e0e9e00958164e3f6bdf5ee14391fbe829",
    ...releaseArchive("tts-models", "vits-piper-en_US-libritts_r-medium-int8"),
    engine: piperEngine("en_US-libritts_r-medium"),
  },
  "piper-en-gb-alba": {
    kind: "tts",
    label: "Piper Alba (British English)",
    description: "Lightweight British English voice.",
    languages: ["en-GB"],
    downloadSizeBytes: 21_104_326,
    sha256: "f7581d123ae977f64f3032bb247d4deeac8440e881d918d36fdd36d8f1030fb7",
    ...releaseArchive("tts-models", "vits-piper-en_GB-alba-medium-int8"),
    engine: piperEngine("en_GB-alba-medium"),
  },
  "piper-de-thorsten": {
    kind: "tts",
    label: "Piper Thorsten (German)",
    description: "Lightweight German voice.",
    languages: ["de"],
    downloadSizeBytes: 20_949_833,
    sha256: "07e240b7b9c1fc9211d5a69512f8cbe11b3286c2ed79c15c076ac6ed427fdf13",
    ...releaseArchive("tts-models", "vits-piper-de_DE-thorsten-medium-int8"),
    engine: piperEngine("de_DE-thorsten-medium"),
  },
  "piper-fr-siwis": {
    kind: "tts",
    label: "Piper Siwis (French)",
    description: "Lightweight French voice.",
    languages: ["fr"],
    downloadSizeBytes: 20_914_888,
    sha256: "3909cff9b3cfd4820c66aa13bf554315c82e34899c161f0b446ece372bc4b5ec",
    ...releaseArchive("tts-models", "vits-piper-fr_FR-siwis-medium-int8"),
    engine: piperEngine("fr_FR-siwis-medium"),
  },
  "piper-es-davefx": {
    kind: "tts",
    label: "Piper Davefx (Spanish)",
    description: "Lightweight Spanish voice.",
    languages: ["es"],
    downloadSizeBytes: 21_171_632,
    sha256: "8bb8ac1cefb727caec9bd9c6c3185c673c8b42c53bd29bb25d5a7715dac37125",
    ...releaseArchive("tts-models", "vits-piper-es_ES-davefx-medium-int8"),
    engine: piperEngine("es_ES-davefx-medium"),
  },
} as const satisfies Record<string, SherpaOnnxCatalogEntry>;

export type SherpaOnnxModelId = keyof typeof SHERPA_ONNX_MODEL_CATALOG;
export type LocalSpeechModelId = SherpaOnnxModelId;

type ModelIdByKind<K extends SherpaOnnxModelKind> = {
  [Id in SherpaOnnxModelId]: (typeof SHERPA_ONNX_MODEL_CATALOG)[Id]["kind"] extends K ? Id : never;
}[SherpaOnnxModelId];

export type LocalSttModelId = ModelIdByKind<"stt-offline">;
export type LocalTtsModelId = ModelIdByKind<"tts">;

const ALL_MODEL_IDS: SherpaOnnxModelId[] = Object.keys(SHERPA_ONNX_MODEL_CATALOG).filter(
  (k): k is SherpaOnnxModelId => k in SHERPA_ONNX_MODEL_CATALOG,
);

function isLocalSttModelId(id: SherpaOnnxModelId): id is LocalSttModelId {
  return SHERPA_ONNX_MODEL_CATALOG[id].kind !== "tts";
}

function isLocalTtsModelId(id: SherpaOnnxModelId): id is LocalTtsModelId {
  return SHERPA_ONNX_MODEL_CATALOG[id].kind === "tts";
}

export const LOCAL_STT_MODEL_IDS: LocalSttModelId[] = ALL_MODEL_IDS.filter(isLocalSttModelId);

export const LOCAL_TTS_MODEL_IDS: LocalTtsModelId[] = ALL_MODEL_IDS.filter(isLocalTtsModelId);

function resolveDefaultModelId(role: "stt"): LocalSttModelId;
function resolveDefaultModelId(role: "tts"): LocalTtsModelId;
function resolveDefaultModelId(role: DefaultModelRole): SherpaOnnxModelId {
  const match = ALL_MODEL_IDS.find((id) => {
    const entry: SherpaOnnxCatalogEntry = SHERPA_ONNX_MODEL_CATALOG[id];
    return entry.defaultFor === role;
  });
  if (!match) {
    throw new Error(`No default model configured for role '${role}'`);
  }
  return match;
}

export const DEFAULT_LOCAL_STT_MODEL = resolveDefaultModelId("stt");
export const DEFAULT_LOCAL_TTS_MODEL = resolveDefaultModelId("tts");

function createModelIdSchema<T extends string>(modelIds: readonly T[]): z.ZodType<T, string> {
  const validIds = new Set<string>(modelIds);
  return z
    .string()
    .trim()
    .toLowerCase()
    .refine((value) => validIds.has(value), {
      message: "Invalid model id",
    })
    .transform((value) => value as T);
}

export const LocalSpeechModelIdSchema = createModelIdSchema(ALL_MODEL_IDS);
export const LocalSttModelIdSchema = createModelIdSchema(LOCAL_STT_MODEL_IDS);
export const LocalTtsModelIdSchema = createModelIdSchema(LOCAL_TTS_MODEL_IDS);

export type SherpaOnnxModelSpec = SherpaOnnxCatalogEntry & {
  id: SherpaOnnxModelId;
  runtime: LocalSpeechRuntime;
  // Every file and directory that must exist for the model to count as installed.
  requiredFiles: string[];
};

export function listSherpaOnnxModels(): SherpaOnnxModelSpec[] {
  return ALL_MODEL_IDS.map(getSherpaOnnxModelSpec);
}

export function getSherpaOnnxModelSpec(id: SherpaOnnxModelId): SherpaOnnxModelSpec {
  const spec: SherpaOnnxCatalogEntry | undefined = SHERPA_ONNX_MODEL_CATALOG[id];
  if (!spec) {
    throw new Error(`Unknown local speech model id: ${id}`);
  }
  return {
    id,
    ...spec,
    runtime: spec.engine.family === "transcribe_cpp" ? "transcribe-cpp" : "sherpa-onnx",
    requiredFiles: engineFiles(spec.engine),
  };
}

// Every path an engine names, so the downloader can verify an install.
export function engineFiles(engine: SttEngine | TtsEngine): string[] {
  return Object.entries(engine).flatMap(([key, value]) => {
    if (key === "family") return [];
    if (typeof value === "string") return [value];
    if (Array.isArray(value)) return value as readonly string[];
    return [];
  });
}

export function getLocalSttEngine(id: LocalSttModelId): SttEngine {
  return SHERPA_ONNX_MODEL_CATALOG[id].engine;
}

export function getLocalTtsEngine(id: LocalTtsModelId): TtsEngine {
  return SHERPA_ONNX_MODEL_CATALOG[id].engine;
}
