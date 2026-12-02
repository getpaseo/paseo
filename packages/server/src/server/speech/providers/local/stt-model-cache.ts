import { resolveRecognizerLanguage } from "./sherpa/model-catalog.js";
import type { LocalSttModelId } from "./models.js";

export interface SttModelRequest {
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
 * Holds the one loaded STT model per model id. A recognizer is built for one language, so a
 * changed language loads a new model and drops the old one; keeping both would hold a second
 * copy of up to ~560 MB for as long as the worker lives. Sessions already running keep the
 * model they started with until they close.
 */
export function createSttModelCache<Model>(params: {
  load: (request: SttModelLoadRequest) => Model;
}) {
  const loaded = new Map<string, { language: string | undefined; model: Model }>();

  return {
    get(request: SttModelRequest): Model {
      const language = resolveRecognizerLanguage({
        modelId: request.modelId,
        language: request.language,
      });
      const key = `${request.modelsDir}:${request.modelId}`;
      const existing = loaded.get(key);
      if (existing && existing.language === language) {
        return existing.model;
      }
      const model = params.load({
        modelsDir: request.modelsDir,
        modelId: request.modelId,
        language,
      });
      loaded.set(key, { language, model });
      return model;
    },
    size: () => loaded.size,
    models: (): Model[] => Array.from(loaded.values(), (entry) => entry.model),
  };
}
