import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bufferToWorkerBytes } from "./worker-bytes.js";

import { getLocalSpeechModelDir, type LocalSpeechModelId } from "./models.js";
import { engineFiles, getSherpaOnnxModelSpec } from "./sherpa/model-catalog.js";
import type { SherpaOnnxNodeModule } from "./sherpa/sherpa-onnx-node-loader.js";
import { LocalSpeechWorkerRuntime } from "./worker-runtime.js";
import type {
  LocalSpeechWorkerConfig,
  LocalSpeechWorkerToParentMessage,
} from "./worker-protocol.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRootWithKoreanSegment(): string {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-worker-runtime-"));
  tempDirs.push(root);
  return root;
}

function populateDummyModel(modelsDir: string, modelId: LocalSpeechModelId): void {
  const spec = getSherpaOnnxModelSpec(modelId);
  const modelDir = getLocalSpeechModelDir(modelsDir, modelId);
  mkdirSync(modelDir, { recursive: true });
  for (const rel of engineFiles(spec.engine)) {
    const target = path.join(modelDir, rel);
    if (rel.includes(".")) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, "dummy");
    } else {
      mkdirSync(target, { recursive: true });
    }
  }
}

function collectStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value && typeof value === "object") {
    return Object.values(value).flatMap(collectStrings);
  }
  return [];
}

function createVirtualRuntimeFixture(params: {
  native: SherpaOnnxNodeModule;
  restrictToRoot?: string;
  mkdirSync?: (target: string, options: { recursive: boolean }) => void;
  ensureVadModel?: (modelsDir: string, logger: pino.Logger) => Promise<string>;
  sttThreads?: number;
}) {
  let virtualCwd = process.cwd();
  const observedChdirs: string[] = [];
  const events: LocalSpeechWorkerToParentMessage[] = [];
  const runtime = new LocalSpeechWorkerRuntime({
    logger: pino({ level: "silent" }),
    sendToParent: (msg) => events.push(msg),
    loadNative: () => params.native,
    fileExists: (filePath) => {
      const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(virtualCwd, filePath);
      if (params.restrictToRoot && !resolved.startsWith(params.restrictToRoot)) {
        return false;
      }
      return existsSync(resolved);
    },
    chdir: (dir) => {
      observedChdirs.push(dir);
      virtualCwd = dir;
    },
    ...(params.mkdirSync ? { mkdirSync: params.mkdirSync } : {}),
    ...(params.ensureVadModel ? { ensureVadModel: params.ensureVadModel } : {}),
    ...(params.sttThreads ? { sttThreads: params.sttThreads } : {}),
  });
  return { runtime, events, observedChdirs };
}

describe("LocalSpeechWorkerRuntime", () => {
  it("chdirs into non-ASCII modelsDir and passes pure ASCII relative paths for STT, VAD, and TTS", async () => {
    const parentCwdBefore = process.cwd();
    const root = makeRootWithKoreanSegment();
    const modelsDir = path.join(root, "한글사용자", ".paseo", "models", "local-speech");
    populateDummyModel(modelsDir, "parakeet-tdt-0.6b-v2-int8");
    populateDummyModel(modelsDir, "piper-en-us-libritts-r");

    const capturedRecognizerConfigs: unknown[] = [];
    const recognizerCwds: string[] = [];
    const capturedTtsConfigs: unknown[] = [];
    const capturedVadConfigs: unknown[] = [];

    const fakeNative: SherpaOnnxNodeModule = {
      OfflineRecognizer: class {
        config = { featConfig: { sampleRate: 16000 } };
        constructor(config: unknown) {
          capturedRecognizerConfigs.push(config);
          recognizerCwds.push(observedChdirs.at(-1) ?? "");
        }
        createStream() {
          return { acceptWaveform() {}, free() {} };
        }
        decode() {}
        getResult() {
          return { text: "" };
        }
        free() {}
      },
      OfflineTts: class {
        sampleRate = 22050;
        constructor(config: unknown) {
          capturedTtsConfigs.push(config);
        }
        async generateAsync() {
          return { samples: Float32Array.from([0, 0.25]), sampleRate: 22050 };
        }
        free() {}
      },
      Vad: class {
        constructor(config: unknown) {
          capturedVadConfigs.push(config);
        }
        acceptWaveform() {}
        isDetected() {
          return false;
        }
        isEmpty() {
          return true;
        }
        flush() {}
        reset() {}
      },
      CircularBuffer: class {
        push() {}
        get() {
          return new Float32Array(0);
        }
        pop() {}
        size() {
          return 0;
        }
        head() {
          return 0;
        }
        reset() {}
      },
    };

    const { runtime, observedChdirs } = createVirtualRuntimeFixture({
      native: fakeNative,
      restrictToRoot: modelsDir,
      ensureVadModel: async (dir) => path.join(dir, "silero-vad", "silero_vad.onnx"),
      sttThreads: 3,
    });

    const config: LocalSpeechWorkerConfig = {
      modelsDir,
      voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
      dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
      voiceTtsModel: "piper-en-us-libritts-r",
    };

    await runtime.handleRequest({
      type: "session.create",
      requestId: "req-stt",
      config,
      sessionId: "s-stt",
      kind: "dictationStt",
    });

    await runtime.handleRequest({
      type: "session.create",
      requestId: "req-vad",
      config,
      sessionId: "s-vad",
      kind: "vad",
    });

    await runtime.handleRequest({
      type: "tts.synthesize",
      requestId: "req-tts",
      config,
      text: "Hello world",
    });

    const sttModelDir = getLocalSpeechModelDir(modelsDir, "parakeet-tdt-0.6b-v2-int8");
    expect(recognizerCwds).toEqual([sttModelDir]);
    expect(observedChdirs).toEqual([modelsDir, sttModelDir, modelsDir]);

    expect(capturedRecognizerConfigs[0]).toMatchObject({
      modelConfig: {
        transducer: {
          encoder: "encoder.int8.onnx",
          decoder: "decoder.int8.onnx",
          joiner: "joiner.int8.onnx",
        },
        tokens: "tokens.txt",
        numThreads: 3,
      },
    });

    expect(capturedVadConfigs[0]).toMatchObject({
      sileroVad: {
        model: "silero-vad/silero_vad.onnx",
      },
    });

    expect(capturedTtsConfigs[0]).toMatchObject({
      model: {
        vits: {
          model: "vits-piper-en_US-libritts_r-medium-int8/en_US-libritts_r-medium.onnx",
          tokens: "vits-piper-en_US-libritts_r-medium-int8/tokens.txt",
          dataDir: "vits-piper-en_US-libritts_r-medium-int8/espeak-ng-data",
        },
      },
    });

    for (const cfg of [
      ...capturedRecognizerConfigs,
      ...capturedVadConfigs,
      ...capturedTtsConfigs,
    ]) {
      for (const str of collectStrings(cfg)) {
        expect(str).not.toContain("한글사용자");
      }
    }

    expect(process.cwd()).toBe(parentCwdBefore);
    runtime.dispose();
  });

  it("creates missing modelsDir before chdir, handles multi-lang Kokoro ruleFsts, and falls back when VAD provisioning fails", async () => {
    const root = makeRootWithKoreanSegment();
    const missingModelsDir = path.join(root, "한글사용자", "custom-missing-models");
    const customModelsDirB = path.join(root, "한글사용자", "custom-models-b");
    populateDummyModel(customModelsDirB, "kokoro-int8-multi-lang-v1_1");

    const chdirCalls: string[] = [];
    const mkdirCalls: string[] = [];
    const vadConfigs: unknown[] = [];
    const ttsConfigs: unknown[] = [];
    let virtualCwd = process.cwd();

    const fakeNative: SherpaOnnxNodeModule = {
      OfflineRecognizer: class {
        free() {}
      } as unknown as SherpaOnnxNodeModule["OfflineRecognizer"],
      OfflineTts: class {
        sampleRate = 24000;
        constructor(config: unknown) {
          ttsConfigs.push(config);
        }
        async generateAsync() {
          return { samples: Float32Array.from([0.1, -0.1]), sampleRate: 24000 };
        }
        free() {}
      } as unknown as SherpaOnnxNodeModule["OfflineTts"],
      Vad: class {
        constructor(config: unknown) {
          vadConfigs.push(config);
        }
        acceptWaveform() {}
        isDetected() {
          return false;
        }
        isEmpty() {
          return true;
        }
        flush() {}
        reset() {}
      } as unknown as SherpaOnnxNodeModule["Vad"],
      CircularBuffer: class {
        push() {}
        get() {
          return new Float32Array(0);
        }
        pop() {}
        size() {
          return 0;
        }
        head() {
          return 0;
        }
        reset() {}
      } as unknown as SherpaOnnxNodeModule["CircularBuffer"],
    };

    const runtime = new LocalSpeechWorkerRuntime({
      logger: pino({ level: "silent" }),
      sendToParent: () => {},
      loadNative: () => fakeNative,
      mkdirSync: (dir, opts) => {
        mkdirCalls.push(dir);
        mkdirSync(dir, opts);
      },
      chdir: (dir) => {
        chdirCalls.push(dir);
        virtualCwd = dir;
      },
      fileExists: (filePath) => {
        const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(virtualCwd, filePath);
        return existsSync(resolved);
      },
      ensureVadModel: async () => {
        throw new Error("read-only modelsDir");
      },
    });

    const configA: LocalSpeechWorkerConfig = {
      modelsDir: missingModelsDir,
      voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
      dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
      voiceTtsModel: "kokoro-en-v0_19",
    };

    // VAD provisioning fails -> falls back to bundled asset without throwing out-of-root error
    await runtime.handleRequest({
      type: "session.create",
      requestId: "req-vad-fallback",
      config: configA,
      sessionId: "s-vad-fallback",
      kind: "vad",
    });

    expect(mkdirCalls).toEqual([missingModelsDir]);
    expect(chdirCalls).toEqual([missingModelsDir]);
    expect((vadConfigs[0] as { sileroVad: { model: string } }).sileroVad.model).toMatch(
      /silero_vad\.onnx$/,
    );

    // Switching to a second custom modelsDir re-chdirs and resolves multi-lang Kokoro relative paths
    await runtime.handleRequest({
      type: "tts.synthesize",
      requestId: "req-tts-b",
      config: {
        ...configA,
        modelsDir: customModelsDirB,
        voiceTtsModel: "kokoro-int8-multi-lang-v1_1",
      },
      text: "Hello",
    });

    expect(chdirCalls).toEqual([missingModelsDir, customModelsDirB]);
    expect(ttsConfigs[0]).toMatchObject({
      model: {
        kokoro: {
          model: "kokoro-int8-multi-lang-v1_1/model.int8.onnx",
          voices: "kokoro-int8-multi-lang-v1_1/voices.bin",
          tokens: "kokoro-int8-multi-lang-v1_1/tokens.txt",
          dataDir: "kokoro-int8-multi-lang-v1_1/espeak-ng-data",
          lexicon:
            "kokoro-int8-multi-lang-v1_1/lexicon-us-en.txt,kokoro-int8-multi-lang-v1_1/lexicon-zh.txt",
          dictDir: "kokoro-int8-multi-lang-v1_1/dict",
        },
      },
      ruleFsts:
        "kokoro-int8-multi-lang-v1_1/date-zh.fst,kokoro-int8-multi-lang-v1_1/phone-zh.fst,kokoro-int8-multi-lang-v1_1/number-zh.fst",
    });

    runtime.dispose();
  });

  it("falls back to bundled Silero VAD when modelsDir cannot be created or entered", async () => {
    const vadConfigs: unknown[] = [];
    const fakeNative: SherpaOnnxNodeModule = {
      OfflineRecognizer: class {
        free() {}
      } as unknown as SherpaOnnxNodeModule["OfflineRecognizer"],
      Vad: class {
        constructor(config: unknown) {
          vadConfigs.push(config);
        }
        acceptWaveform() {}
        isDetected() {
          return false;
        }
        isEmpty() {
          return true;
        }
        flush() {}
        reset() {}
      } as unknown as SherpaOnnxNodeModule["Vad"],
      CircularBuffer: class {
        push() {}
        get() {
          return new Float32Array(0);
        }
        pop() {}
        size() {
          return 0;
        }
        head() {
          return 0;
        }
        reset() {}
      } as unknown as SherpaOnnxNodeModule["CircularBuffer"],
    };

    const responses: LocalSpeechWorkerToParentMessage[] = [];
    const runtime = new LocalSpeechWorkerRuntime({
      logger: pino({ level: "silent" }),
      sendToParent: (msg) => responses.push(msg),
      loadNative: () => fakeNative,
      mkdirSync: () => {
        throw new Error("EROFS: read-only file system");
      },
      chdir: () => {
        throw new Error("should not chdir when mkdir fails");
      },
    });

    await runtime.handleMessage({
      type: "session.create",
      requestId: "req-vad-ro",
      config: {
        modelsDir: "/readonly/한글사용자/models",
        voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
        dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
        voiceTtsModel: "kokoro-en-v0_19",
      },
      sessionId: "s-vad-ro",
      kind: "vad",
    });

    expect(responses).toContainEqual({
      type: "response",
      requestId: "req-vad-ro",
      ok: true,
      result: { requiredSampleRate: 16000 },
    });
    expect((vadConfigs[0] as { sileroVad: { model: string } }).sileroVad.model).toMatch(
      /silero_vad\.onnx$/,
    );

    runtime.dispose();
  });

  it("does not run mid-segment partial decodes on dictationStt appendPcm16 and decodes once per commit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const root = makeRootWithKoreanSegment();
    const modelsDir = path.join(root, "models");
    populateDummyModel(modelsDir, "parakeet-tdt-0.6b-v2-int8");

    let decodeCalls = 0;
    let lastSampleCount = 0;

    class FakeOfflineRecognizer {
      config = { featConfig: { sampleRate: 16000 } };
      createStream() {
        return {
          sampleCount: 0,
          acceptWaveform({ samples }: { samples: Float32Array }) {
            this.sampleCount = samples.length;
          },
          free() {},
        };
      }
      decode(stream: { sampleCount: number }) {
        decodeCalls += 1;
        lastSampleCount = stream.sampleCount;
      }
      getResult() {
        return { text: `decoded-${decodeCalls}` };
      }
      free() {}
    }

    const { runtime, events } = createVirtualRuntimeFixture({
      native: { OfflineRecognizer: FakeOfflineRecognizer },
    });
    const transcriptEvents = () => events.filter((e) => e.type === "session.transcript");

    try {
      const config: LocalSpeechWorkerConfig = {
        modelsDir,
        voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
        dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
        voiceTtsModel: "kokoro-en-v0_19",
      };

      await runtime.handleRequest({
        type: "session.create",
        requestId: "req-create",
        config,
        sessionId: "s-dictation",
        kind: "dictationStt",
      });

      const speechChunk = Buffer.from(new Int16Array([4000, -4000, 4000, -4000]).buffer);
      for (let i = 0; i < 5; i += 1) {
        vi.setSystemTime(Date.now() + 500);
        await runtime.handleRequest({
          type: "session.append",
          requestId: `req-append-${i}`,
          sessionId: "s-dictation",
          audio: bufferToWorkerBytes(speechChunk),
        });
      }

      // Zero mid-segment decodes or partial transcripts on appendPcm16
      expect(decodeCalls).toBe(0);
      expect(transcriptEvents()).toEqual([]);

      await runtime.handleRequest({
        type: "session.commit",
        requestId: "req-commit-1",
        sessionId: "s-dictation",
      });
      await vi.waitFor(() => {
        expect(transcriptEvents()).toHaveLength(1);
      });

      expect(decodeCalls).toBe(1);
      expect(lastSampleCount).toBe(20);
      expect(events.filter((e) => e.type === "session.committed")).toHaveLength(1);
      expect(transcriptEvents()).toEqual([
        expect.objectContaining({
          type: "session.transcript",
          sessionId: "s-dictation",
          payload: expect.objectContaining({
            transcript: "decoded-1",
            isFinal: true,
          }),
        }),
      ]);

      // Quiet non-empty segment still decodes (silence gating belongs to DictationStreamManager)
      const quietChunk = Buffer.from(new Int16Array([100, -100]).buffer);
      await runtime.handleRequest({
        type: "session.append",
        requestId: "req-append-quiet",
        sessionId: "s-dictation",
        audio: bufferToWorkerBytes(quietChunk),
      });
      await runtime.handleRequest({
        type: "session.commit",
        requestId: "req-commit-2",
        sessionId: "s-dictation",
      });
      await vi.waitFor(() => {
        expect(transcriptEvents()).toHaveLength(2);
      });

      expect(decodeCalls).toBe(2);

      // Empty commit does not invoke native decode and still emits empty final transcript
      await runtime.handleRequest({
        type: "session.commit",
        requestId: "req-commit-empty",
        sessionId: "s-dictation",
      });
      await vi.waitFor(() => {
        expect(transcriptEvents()).toHaveLength(3);
      });

      expect(decodeCalls).toBe(2);
      expect(transcriptEvents().at(-1)).toEqual(
        expect.objectContaining({
          type: "session.transcript",
          sessionId: "s-dictation",
          payload: expect.objectContaining({
            transcript: "",
            isFinal: true,
          }),
        }),
      );
    } finally {
      runtime.dispose();
      vi.useRealTimers();
    }
  });
});
