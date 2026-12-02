import { describe, expect, it } from "vitest";

import { createSttModelCache } from "./stt-model-cache.js";

function createCache() {
  const loads: Array<{ modelId: string; language: string | undefined }> = [];
  const cache = createSttModelCache({
    load: ({ modelId, language }) => {
      loads.push({ modelId, language });
      return { modelId, language, id: loads.length };
    },
  });
  return { cache, loads };
}

const MODELS_DIR = "/models";

describe("createSttModelCache", () => {
  it("reuses the loaded model while the language stays the same", () => {
    const { cache, loads } = createCache();

    const first = cache.get({ modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ja" });
    const second = cache.get({ modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ja" });

    expect(second).toBe(first);
    expect(loads).toHaveLength(1);
  });

  it("replaces the model when the language changes instead of keeping both", () => {
    const { cache, loads } = createCache();

    cache.get({ modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ja" });
    const ko = cache.get({ modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ko" });
    const jaAgain = cache.get({ modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ja" });

    expect(ko.language).toBe("ko");
    expect(jaAgain.language).toBe("ja");
    // The first "ja" model was dropped, so returning to "ja" loads again.
    expect(loads.map((load) => load.language)).toEqual(["ja", "ko", "ja"]);
    expect(cache.size()).toBe(1);
  });

  it("keeps one model per model id", () => {
    const { cache } = createCache();

    cache.get({ modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ja" });
    cache.get({ modelsDir: MODELS_DIR, modelId: "sense-voice-int8", language: "ja" });
    cache.get({ modelsDir: "/other", modelId: "whisper-base", language: "ja" });

    expect(cache.size()).toBe(3);
  });

  it("loads with auto-detect and does not reload when the language is unsupported by the model", () => {
    const { cache, loads } = createCache();

    cache.get({ modelsDir: MODELS_DIR, modelId: "sense-voice-int8", language: "fr" });
    cache.get({ modelsDir: MODELS_DIR, modelId: "sense-voice-int8", language: "jp" });
    cache.get({ modelsDir: MODELS_DIR, modelId: "sense-voice-int8", language: undefined });

    expect(loads).toEqual([{ modelId: "sense-voice-int8", language: undefined }]);
  });

  it("does not reload a model that takes no language when the language changes", () => {
    const { cache, loads } = createCache();

    cache.get({ modelsDir: MODELS_DIR, modelId: "parakeet-tdt-0.6b-v2-int8", language: "ja" });
    cache.get({ modelsDir: MODELS_DIR, modelId: "parakeet-tdt-0.6b-v2-int8", language: "ko" });

    expect(loads).toHaveLength(1);
  });
});
