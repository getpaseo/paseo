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

    const first = cache.get({
      owner: "voice",
      modelsDir: MODELS_DIR,
      modelId: "whisper-base",
      language: "ja",
    });
    const second = cache.get({
      owner: "voice",
      modelsDir: MODELS_DIR,
      modelId: "whisper-base",
      language: "ja",
    });

    expect(second).toBe(first);
    expect(loads).toHaveLength(1);
  });

  it("replaces an owner's model when its language changes instead of keeping both", () => {
    const { cache, loads } = createCache();
    const request = { owner: "voice", modelsDir: MODELS_DIR, modelId: "whisper-base" } as const;

    cache.get({ ...request, language: "ja" });
    const ko = cache.get({ ...request, language: "ko" });
    const jaAgain = cache.get({ ...request, language: "ja" });

    expect(ko.language).toBe("ko");
    expect(jaAgain.language).toBe("ja");
    // The first "ja" model was dropped, so returning to "ja" loads again.
    expect(loads.map((load) => load.language)).toEqual(["ja", "ko", "ja"]);
    expect(cache.size()).toBe(1);
  });

  it("keeps one model per owner, so voice and dictation alternating never reload", () => {
    const { cache, loads } = createCache();
    const request = { modelsDir: MODELS_DIR, modelId: "whisper-base" } as const;

    for (let round = 0; round < 3; round += 1) {
      cache.get({ ...request, owner: "voice", language: "en" });
      cache.get({ ...request, owner: "dictation", language: "ja" });
    }

    expect(loads.map((load) => load.language)).toEqual(["en", "ja"]);
    expect(cache.size()).toBe(2);
  });

  it("shares one model between owners that resolve to the same language", () => {
    const { cache, loads } = createCache();
    const request = { modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ja" } as const;

    const voice = cache.get({ ...request, owner: "voice" });
    const dictation = cache.get({ ...request, owner: "dictation" });

    expect(dictation).toBe(voice);
    expect(loads).toHaveLength(1);
    expect(cache.size()).toBe(1);
  });

  it("drops a model once no owner uses it", () => {
    const { cache } = createCache();

    cache.get({ owner: "voice", modelsDir: MODELS_DIR, modelId: "whisper-base", language: "ja" });
    cache.get({
      owner: "voice",
      modelsDir: MODELS_DIR,
      modelId: "sense-voice-int8",
      language: "ja",
    });
    cache.get({ owner: "voice", modelsDir: "/other", modelId: "whisper-base", language: "ja" });

    expect(cache.size()).toBe(1);
  });

  it("loads with auto-detect and does not reload when the language is unsupported by the model", () => {
    const { cache, loads } = createCache();
    const request = { owner: "voice", modelsDir: MODELS_DIR, modelId: "sense-voice-int8" } as const;

    cache.get({ ...request, language: "fr" });
    cache.get({ ...request, language: "jp" });
    cache.get({ ...request, language: undefined });

    expect(loads).toEqual([{ modelId: "sense-voice-int8", language: undefined }]);
  });

  it("does not reload a model that takes no language when the language changes", () => {
    const { cache, loads } = createCache();
    const request = {
      owner: "voice",
      modelsDir: MODELS_DIR,
      modelId: "parakeet-tdt-0.6b-v2-int8",
    } as const;

    cache.get({ ...request, language: "ja" });
    cache.get({ ...request, language: "ko" });

    expect(loads).toHaveLength(1);
  });
});
