import { describe, expect, it } from "vitest";

import { resolveRecognizerLanguage } from "./model-catalog.js";

describe("resolveRecognizerLanguage", () => {
  it.each([
    ["sense-voice-int8", "ja", "ja"],
    ["sense-voice-int8", "ko", "ko"],
    ["sense-voice-int8", "yue", "yue"],
    ["whisper-base", "ja", "ja"],
    ["whisper-base", "ko", "ko"],
    ["whisper-turbo", "yue", "yue"],
    ["whisper-tiny-en", "en", "en"],
  ] as const)("forwards %s language %j", (modelId, language, expected) => {
    expect(resolveRecognizerLanguage({ modelId, language })).toBe(expected);
  });

  it.each([
    // SenseVoice throws "Invalid sense-voice-language" while building the recognizer.
    ["sense-voice-int8", "fr"],
    ["sense-voice-int8", "jp"],
    // Whisper exits the whole process at decode time on a language outside its vocabulary.
    ["whisper-base", "jp"],
    ["whisper-base", "yue"],
    ["whisper-base", "auto"],
    ["whisper-tiny-en", "ja"],
  ] as const)("falls back to auto-detect for %s language %j", (modelId, language) => {
    expect(resolveRecognizerLanguage({ modelId, language })).toBeUndefined();
  });

  it("uses Whisper's own code for Javanese, since sherpa-onnx exits on ISO jv", () => {
    expect(resolveRecognizerLanguage({ modelId: "whisper-base", language: "jw" })).toBe("jw");
    expect(resolveRecognizerLanguage({ modelId: "whisper-base", language: "jv" })).toBeUndefined();
  });

  it("leaves language unset when none is configured", () => {
    expect(resolveRecognizerLanguage({ modelId: "whisper-base", language: undefined })).toBe(
      undefined,
    );
  });

  it.each(["parakeet-tdt-0.6b-v2-int8", "parakeet-tdt-0.6b-v3-int8", "dolphin-base-int8"] as const)(
    "ignores the language for %s, which takes none at build time",
    (modelId) => {
      expect(resolveRecognizerLanguage({ modelId, language: "ja" })).toBeUndefined();
    },
  );
});
