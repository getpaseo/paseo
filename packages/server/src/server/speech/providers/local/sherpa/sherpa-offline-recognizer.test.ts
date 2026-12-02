import { describe, expect, it } from "vitest";

import { buildModelConfig } from "./sherpa-offline-recognizer.js";

const whisper = {
  family: "whisper",
  encoder: "enc.onnx",
  decoder: "dec.onnx",
  tokens: "tokens.txt",
} as const;
const senseVoice = { family: "sense_voice", model: "model.onnx", tokens: "tokens.txt" } as const;

describe("buildModelConfig language", () => {
  it("passes the configured language to whisper and sense_voice", () => {
    expect(buildModelConfig({ modelDir: "/m", engine: whisper, language: "ja" })).toMatchObject({
      whisper: { language: "ja" },
    });
    expect(buildModelConfig({ modelDir: "/m", engine: senseVoice, language: "ko" })).toMatchObject({
      senseVoice: { language: "ko" },
    });
  });

  it("leaves the language empty so the model detects it when none is configured", () => {
    expect(
      buildModelConfig({ modelDir: "/m", engine: whisper, language: undefined }),
    ).toMatchObject({ whisper: { language: "" } });
    expect(
      buildModelConfig({ modelDir: "/m", engine: senseVoice, language: undefined }),
    ).toMatchObject({
      senseVoice: { language: "" },
    });
  });
});
