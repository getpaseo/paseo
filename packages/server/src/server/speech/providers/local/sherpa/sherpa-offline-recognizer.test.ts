import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { engineFiles, type SttEngine } from "./model-catalog.js";
import { SherpaOfflineRecognizerEngine } from "./sherpa-offline-recognizer.js";

const whisper: SttEngine = {
  family: "whisper",
  encoder: "enc.onnx",
  decoder: "dec.onnx",
  tokens: "tokens.txt",
};
const senseVoice: SttEngine = { family: "sense_voice", model: "model.onnx", tokens: "tokens.txt" };
const transducer: SttEngine = {
  family: "transducer",
  encoder: "enc.onnx",
  decoder: "dec.onnx",
  joiner: "join.onnx",
  tokens: "tokens.txt",
};

// Stands in for sherpa-onnx-node: records the config the engine hands to OfflineRecognizer.
function createFakeNative() {
  const received: Array<Record<string, unknown>> = [];
  class FakeOfflineRecognizer {
    constructor(config: Record<string, unknown>) {
      received.push(config);
    }
    createStream = () => ({});
    decode = () => {};
    getResult = () => ({ text: "" });
  }
  return { received, loadNative: () => ({ OfflineRecognizer: FakeOfflineRecognizer }) };
}

describe("SherpaOfflineRecognizerEngine language", () => {
  let modelDir: string;

  beforeEach(() => {
    modelDir = mkdtempSync(path.join(tmpdir(), "paseo-recognizer-"));
  });

  afterEach(() => {
    rmSync(modelDir, { recursive: true, force: true });
  });

  function modelConfigFor(input: { engine: SttEngine; language?: string }) {
    for (const name of engineFiles(input.engine)) {
      writeFileSync(path.join(modelDir, name), "");
    }
    const native = createFakeNative();
    const engine = new SherpaOfflineRecognizerEngine(
      { modelDir, engine: input.engine, language: input.language, loadNative: native.loadNative },
      pino({ level: "silent" }),
    );
    expect(engine.recognizer).toBeDefined();
    return native.received[0]?.modelConfig;
  }

  it("passes the configured language to whisper and sense_voice", () => {
    expect(modelConfigFor({ engine: whisper, language: "ja" })).toMatchObject({
      whisper: { language: "ja" },
    });
    expect(modelConfigFor({ engine: senseVoice, language: "ko" })).toMatchObject({
      senseVoice: { language: "ko" },
    });
  });

  it("leaves the language empty so the model detects it when none is configured", () => {
    expect(modelConfigFor({ engine: whisper })).toMatchObject({ whisper: { language: "" } });
    expect(modelConfigFor({ engine: senseVoice })).toMatchObject({ senseVoice: { language: "" } });
  });

  it("sends no language to engines that do not take one", () => {
    expect(modelConfigFor({ engine: transducer, language: "ja" })).not.toHaveProperty("whisper");
    expect(modelConfigFor({ engine: transducer, language: "ja" })).not.toHaveProperty("senseVoice");
  });
});
