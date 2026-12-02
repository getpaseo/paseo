import { resolveRecognizerLanguage } from "./sherpa/model-catalog.js";
import type { LocalSttModelId } from "./models.js";

export interface SttModelRequest {
  /** Who is asking: "voice", "dictation", or a one-off such as batch transcription. */
  owner: string;
  modelsDir: string;
  modelId: LocalSttModelId;
  language: string | undefined;
}

export interface SttModelLoadRequest {
  modelsDir: string;
  modelId: LocalSttModelId;
  /** Already resolved against what the model supports; `undefined` means auto-detect. */
  language: string | undefined;
}

/**
 * Holds the loaded STT models. A recognizer is built for one language, so each owner keeps the
 * one it last asked for: a changed language loads a new model and drops the old one once no
 * owner uses it. Owners that resolve to the same model and language share it. Voice and
 * dictation alternating with different languages therefore never reload, and the worker holds at
 * most one model per owner (up to ~560 MB each) instead of one per language ever used. Sessions
 * already running keep the model they started with until they close.
 */
export function createSttModelCache<Model>(params: {
  load: (request: SttModelLoadRequest) => Model;
}) {
  const loaded = new Map<string, Model>();
  const keyByOwner = new Map<string, string>();

  return {
    get(request: SttModelRequest): Model {
      const language = resolveRecognizerLanguage({
        modelId: request.modelId,
        language: request.language,
      });
      const key = `${request.modelsDir}:${request.modelId}:${language ?? ""}`;
      let model = loaded.get(key);
      if (model === undefined) {
        model = params.load({
          modelsDir: request.modelsDir,
          modelId: request.modelId,
          language,
        });
        loaded.set(key, model);
      }
      keyByOwner.set(request.owner, key);
      const inUse = new Set(keyByOwner.values());
      for (const loadedKey of loaded.keys()) {
        if (!inUse.has(loadedKey)) {
          loaded.delete(loadedKey);
        }
      }
      return model;
    },
    size: () => loaded.size,
    models: (): Model[] => Array.from(loaded.values()),
  };
}
