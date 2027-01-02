import { rm } from "node:fs/promises";
import { z } from "zod";
import {
  deleteSherpaOnnxModel,
  ensureSherpaOnnxModel,
  getSherpaOnnxModelDir,
  isSherpaOnnxModelInstalled,
  type EnsureSherpaOnnxModelOptions,
} from "./sherpa/model-downloader.js";
import {
  LocalSpeechModelIdSchema as sherpaId,
  LocalSttModelIdSchema as sherpaSttId,
  listSherpaOnnxModels,
  type SherpaOnnxModelSpec,
} from "./sherpa/model-catalog.js";
import {
  hasTinyAsr,
  installTinyAsr,
  tinyAsrDir,
  tinyAsrModels,
  isTinyAsrId,
  type TinyAsrModel,
} from "./tinyasr-model.js";

export {
  DEFAULT_LOCAL_STT_MODEL,
  DEFAULT_LOCAL_TTS_MODEL,
  LocalTtsModelIdSchema,
  type LocalTtsModelId,
} from "./sherpa/model-catalog.js";

const tinyId = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(tinyAsrModels.map((model) => model.id)));
export const LocalSpeechModelIdSchema = sherpaId.or(tinyId);
export const LocalSttModelIdSchema = sherpaSttId.or(tinyId);
export type LocalSpeechModelId = z.infer<typeof LocalSpeechModelIdSchema>;
export type LocalSttModelId = z.infer<typeof LocalSttModelIdSchema>;
export type LocalSpeechModelSpec = SherpaOnnxModelSpec | TinyAsrModel;

export function listLocalSpeechModels(): LocalSpeechModelSpec[] {
  return [...listSherpaOnnxModels(), ...tinyAsrModels];
}

export function getLocalSpeechModelDir(modelsDir: string, modelId: LocalSpeechModelId): string {
  return isTinyAsrId(modelId)
    ? tinyAsrDir(modelsDir, modelId)
    : getSherpaOnnxModelDir(modelsDir, modelId);
}

export function isLocalModelInstalled(root: string, id: LocalSpeechModelId) {
  return isTinyAsrId(id) ? hasTinyAsr(root, id) : isSherpaOnnxModelInstalled(root, id);
}

export function deleteLocalModel(root: string, id: LocalSpeechModelId) {
  return isTinyAsrId(id)
    ? rm(tinyAsrDir(root, id), { recursive: true, force: true })
    : deleteSherpaOnnxModel(root, id);
}

export function ensureLocalModel(
  options: Omit<EnsureSherpaOnnxModelOptions, "modelId"> & { modelId: LocalSpeechModelId },
) {
  const { modelId } = options;
  return isTinyAsrId(modelId)
    ? installTinyAsr({ ...options, modelId })
    : ensureSherpaOnnxModel({ ...options, modelId });
}

export async function ensureLocalSpeechModels(options: {
  modelsDir: string;
  modelIds: LocalSpeechModelId[];
  logger: import("pino").Logger;
  signal?: AbortSignal;
}) {
  const entries = await Promise.all(
    [...new Set(options.modelIds)].map(
      async (modelId) => [modelId, await ensureLocalModel({ ...options, modelId })] as const,
    ),
  );
  return Object.fromEntries(entries);
}
