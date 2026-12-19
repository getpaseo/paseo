import type pino from "pino";

import { assertSherpaModelFileExists, joinSherpaModelPath } from "../worker-paths.js";
import { engineFiles, type SttEngine } from "./model-catalog.js";
import { loadSherpaOnnxNode } from "./sherpa-onnx-node-loader.js";

// Dolphin's two unpadded 3x3 stride-2 subsampling convolutions require >= 7 10ms fbank frames
// (1040 samples / 65ms at 16kHz) and abort ONNX Runtime below that; 80ms keeps >= 8 frames across rates.
const MIN_DOLPHIN_AUDIO_MS = 80;

function padSamples(samples: Float32Array, minSamples: number): Float32Array {
  const padded = new Float32Array(minSamples);
  padded.set(samples);
  return padded;
}

// Each engine family takes its own block under sherpa's modelConfig.
function buildModelConfig(modelDir: string, engine: SttEngine): Record<string, unknown> {
  const file = (name: string) => joinSherpaModelPath(modelDir, name);
  switch (engine.family) {
    case "transducer":
      return {
        transducer: {
          encoder: file(engine.encoder),
          decoder: file(engine.decoder),
          joiner: file(engine.joiner),
        },
        modelType: "nemo_transducer",
      };
    case "whisper":
      // An empty language makes Whisper detect the spoken language.
      return {
        whisper: {
          encoder: file(engine.encoder),
          decoder: file(engine.decoder),
          language: "",
          task: "transcribe",
        },
      };
    case "sense_voice":
      return {
        senseVoice: { model: file(engine.model), language: "", useInverseTextNormalization: 1 },
      };
    case "dolphin":
      return { dolphin: { model: file(engine.model) } };
    case "nemo_ctc":
      return { nemoCtc: { model: file(engine.model) } };
  }
}

export interface SherpaOfflineRecognizerConfig {
  modelDir: string;
  engine: SttEngine;
  numThreads?: number;
  provider?: "cpu";
  debug?: 0 | 1;
  sampleRate?: number;
  featureDim?: number;
  decodingMethod?: "greedy_search";
  maxActivePaths?: number;
  loadNative?: () => Pick<ReturnType<typeof loadSherpaOnnxNode>, "OfflineRecognizer">;
  fileExists?: (filePath: string) => boolean;
}

interface SherpaOfflineRecognizerNative {
  config?: { featConfig?: { sampleRate?: number } };
  createStream: () => unknown;
  decode: (stream: unknown) => void;
  getResult: (stream: unknown) => { text?: string } | string | undefined;
  free?: () => void;
}

interface SherpaOfflineStreamNative {
  acceptWaveform: ((arg: { samples: Float32Array; sampleRate: number }) => void) &
    ((sampleRate: number, samples: Float32Array) => void);
  free?: () => void;
}

export class SherpaOfflineRecognizerEngine {
  public readonly recognizer: SherpaOfflineRecognizerNative;
  public readonly sampleRate: number;
  public readonly minDecodeSamples: number;
  private readonly minAudioMs: number;
  private readonly logger: pino.Logger;

  constructor(config: SherpaOfflineRecognizerConfig, logger: pino.Logger) {
    this.logger = logger.child({
      module: "speech",
      provider: "local",
      component: "offline-recognizer",
    });

    for (const name of engineFiles(config.engine)) {
      assertSherpaModelFileExists(
        joinSherpaModelPath(config.modelDir, name),
        `${config.engine.family} model file`,
        config.fileExists,
      );
    }

    const sherpa = (config.loadNative ?? loadSherpaOnnxNode)();

    const recognizerConfig = {
      featConfig: {
        sampleRate: config.sampleRate ?? 16000,
        featureDim: config.featureDim ?? 80,
      },
      modelConfig: {
        ...buildModelConfig(config.modelDir, config.engine),
        tokens: joinSherpaModelPath(config.modelDir, config.engine.tokens),
        numThreads: config.numThreads ?? 1,
        provider: config.provider ?? "cpu",
        debug: config.debug ?? 0,
      },
      decodingMethod: config.decodingMethod ?? "greedy_search",
      maxActivePaths: config.maxActivePaths ?? 4,
    };

    this.recognizer = new (
      sherpa as unknown as {
        OfflineRecognizer: new (config: unknown) => SherpaOfflineRecognizerNative;
      }
    ).OfflineRecognizer(recognizerConfig);
    const sr = this.recognizer?.config?.featConfig?.sampleRate;
    this.sampleRate =
      typeof sr === "number" && Number.isFinite(sr) && sr > 0
        ? sr
        : recognizerConfig.featConfig.sampleRate;
    this.minAudioMs = config.engine.family === "dolphin" ? MIN_DOLPHIN_AUDIO_MS : 0;
    this.minDecodeSamples = this.minSamplesForSampleRate(this.sampleRate);

    this.logger.info(
      { sampleRate: this.sampleRate, numThreads: recognizerConfig.modelConfig.numThreads },
      "Sherpa offline recognizer initialized",
    );
  }

  createStream(): SherpaOfflineStreamNative {
    return this.recognizer.createStream() as SherpaOfflineStreamNative;
  }

  acceptWaveform(
    stream: SherpaOfflineStreamNative,
    sampleRate: number,
    samples: Float32Array,
  ): void {
    if (!stream || typeof stream.acceptWaveform !== "function") {
      throw new Error("Unexpected sherpa offline stream: missing acceptWaveform()");
    }

    const minSamples = this.minSamplesForSampleRate(sampleRate);
    const inputSamples =
      minSamples > 0 && samples.length < minSamples ? padSamples(samples, minSamples) : samples;

    // sherpa-onnx-node expects: acceptWaveform({ samples, sampleRate })
    // sherpa-onnx (WASM) expects: acceptWaveform(sampleRate, samples)
    if (stream.acceptWaveform.length <= 1) {
      stream.acceptWaveform({ samples: inputSamples, sampleRate });
    } else {
      stream.acceptWaveform(sampleRate, inputSamples);
    }
  }

  private minSamplesForSampleRate(sampleRate: number): number {
    if (this.minAudioMs <= 0) {
      return 0;
    }
    const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : this.sampleRate;
    return Math.ceil((rate * this.minAudioMs) / 1000);
  }

  free(): void {
    try {
      this.recognizer?.free?.();
    } catch (err) {
      this.logger.warn({ err }, "Failed to free sherpa offline recognizer");
    }
  }
}
