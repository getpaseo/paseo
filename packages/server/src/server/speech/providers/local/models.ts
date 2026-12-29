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
import { hasTinyAsr, installTinyAsr, tinyAsrDir, tinyAsrModel } from "./tinyasr-model.js";

export {
  DEFAULT_LOCAL_STT_MODEL,
  DEFAULT_LOCAL_TTS_MODEL,
  LocalTtsModelIdSchema,
  type LocalTtsModelId,
} from "./sherpa/model-catalog.js";

const tinyId = z.string().trim().toLowerCase().pipe(z.literal(tinyAsrModel.id));
export const LocalSpeechModelIdSchema = sherpaId.or(tinyId);
export const LocalSttModelIdSchema = sherpaSttId.or(tinyId);
export type LocalSpeechModelId = z.infer<typeof LocalSpeechModelIdSchema>;
export type LocalSttModelId = z.infer<typeof LocalSttModelIdSchema>;
export type LocalSpeechModelSpec = SherpaOnnxModelSpec | typeof tinyAsrModel;

export function listLocalSpeechModels(): LocalSpeechModelSpec[] {
  return [...listSherpaOnnxModels(), tinyAsrModel];
}

export function getLocalSpeechModelDir(modelsDir: string, modelId: LocalSpeechModelId): string {
  return modelId === tinyAsrModel.id
    ? tinyAsrDir(modelsDir)
    : getSherpaOnnxModelDir(modelsDir, modelId);
}

export function isLocalModelInstalled(root: string, id: LocalSpeechModelId) {
  return id === tinyAsrModel.id ? hasTinyAsr(root) : isSherpaOnnxModelInstalled(root, id);
}

export function deleteLocalModel(root: string, id: LocalSpeechModelId) {
  return id === tinyAsrModel.id
    ? rm(tinyAsrDir(root), { recursive: true, force: true })
    : deleteSherpaOnnxModel(root, id);
}

export function ensureLocalModel(
  options: Omit<EnsureSherpaOnnxModelOptions, "modelId"> & { modelId: LocalSpeechModelId },
) {
  const { modelId } = options;
  return modelId === tinyAsrModel.id
    ? installTinyAsr(options)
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
