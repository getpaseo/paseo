import type { ProviderModel, ProviderThinkingOption } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

// `_x.ai/models/list` and `_x.ai/models/update` share this shape.
const modelListSchema = z.object({
  availableModels: z.array(
    z.object({
      modelId: z.string().min(1),
      name: z.string().min(1),
      description: z.string().nullish(),
      _meta: z.record(z.string(), z.json()).nullish(),
    }),
  ),
});

const effortObjectSchema = z.object({
  id: z.string().min(1).optional(),
  value: z.string().min(1).optional(),
  label: z.string().optional(),
  description: z.string().optional(),
  default: z.boolean().optional(),
});

const effortSchema = z.union([z.string().min(1), effortObjectSchema]);

const tokens = z.number().int().positive();

// Each field falls back on its own, so one unexpected value does not hide the others.
const metadataSchema = z.object({
  supportsReasoningEffort: z.boolean().optional().catch(undefined),
  reasoningEffort: z.string().optional().catch(undefined),
  reasoningEfforts: z.array(effortSchema).optional().catch(undefined),
  contextWindow: tokens.optional().catch(undefined),
  totalContextTokens: tokens.optional().catch(undefined),
  contextWindows: z.array(tokens).nonempty().optional().catch(undefined),
});

type Effort = z.infer<typeof effortSchema>;

interface GrokEffort {
  id: string;
  label: string;
  description?: string;
  markedDefault: boolean;
}

function toEffortEntry(effort: Effort): z.infer<typeof effortObjectSchema> {
  if (typeof effort === "string") return { id: effort };
  return effort;
}

function readEffort(effort: Effort): GrokEffort | null {
  const entry = toEffortEntry(effort);
  const id = entry.id ?? entry.value;
  if (!id) return null;
  const label = entry.label || id.charAt(0).toUpperCase() + id.slice(1);
  const markedDefault = entry.default === true;
  return { id, label, description: entry.description, markedDefault };
}

function toThinkingOption(
  effort: GrokEffort,
  defaultId: string | undefined,
): ProviderThinkingOption {
  const option: ProviderThinkingOption = { id: effort.id, label: effort.label };
  if (effort.description) option.description = effort.description;
  if (effort.id === defaultId) option.isDefault = true;
  return option;
}

function listedEfforts(metadata: z.infer<typeof metadataSchema>): Effort[] {
  if (!metadata.supportsReasoningEffort) return [];
  return metadata.reasoningEfforts ?? [];
}

function withThinking(
  model: ProviderModel,
  metadata: z.infer<typeof metadataSchema>,
): ProviderModel {
  if (metadata.supportsReasoningEffort === undefined) return model;
  const efforts = listedEfforts(metadata).flatMap((effort) => readEffort(effort) ?? []);
  const configured = efforts.find((effort) => effort.id === metadata.reasoningEffort);
  const defaultId = (configured ?? efforts.find((effort) => effort.markedDefault))?.id;
  const thinkingOptions = efforts.map((effort) => toThinkingOption(effort, defaultId));
  return { ...model, thinkingOptions, defaultThinkingOptionId: defaultId };
}

function defaultContextWindow(metadata: z.infer<typeof metadataSchema>): number | undefined {
  const { contextWindows, contextWindow, totalContextTokens } = metadata;
  return contextWindow ?? totalContextTokens ?? contextWindows?.[0];
}

function formatContextWindowLabel(windowTokens: number): string {
  if (windowTokens >= 1_000_000 && windowTokens % 100_000 === 0) {
    return `${windowTokens / 1_000_000}M`;
  }
  if (windowTokens % 1_000 === 0) return `${windowTokens / 1_000}k`;
  return `${windowTokens}`;
}

function contextWindowVariantId(baseId: string, windowTokens: number): string {
  return `${baseId}[${formatContextWindowLabel(windowTokens).toLowerCase()}]`;
}

function contextWindowOptions(
  metadata: z.infer<typeof metadataSchema>,
): { baseWindow: number; larger: number[]; reportedWindow: number | undefined } | null {
  const sorted = [...new Set(metadata.contextWindows ?? [])].sort((left, right) => left - right);
  const baseWindow = metadata.contextWindow ?? sorted[0] ?? metadata.totalContextTokens;
  if (!baseWindow) return null;
  const larger = sorted.filter((size) => size > baseWindow);
  if (larger.length === 0) return null;
  const reportedWindow =
    metadata.totalContextTokens && larger.includes(metadata.totalContextTokens)
      ? metadata.totalContextTokens
      : undefined;
  return { baseWindow, larger, reportedWindow };
}

function toWindowVariant(base: ProviderModel, windowTokens: number): ProviderModel {
  const windowLabel = formatContextWindowLabel(windowTokens);
  const variant: ProviderModel = {
    id: contextWindowVariantId(base.id, windowTokens),
    label: `${base.label} ${windowLabel}`,
    description: `${base.label} with ${windowLabel} context window`,
    contextWindowMaxTokens: windowTokens,
  };
  if (base.thinkingOptions !== undefined) variant.thinkingOptions = base.thinkingOptions;
  if (base.defaultThinkingOptionId !== undefined) {
    variant.defaultThinkingOptionId = base.defaultThinkingOptionId;
  }
  return variant;
}

export interface GrokModelSelection {
  /** The wire model ID Grok expects in `session/set_model`. */
  baseModelId: string;
  /** The `contextWindow` value Grok expects in `_meta.contextWindow`. */
  contextWindow: number;
  /** The model ID exposed in Paseo's picker. */
  modelId: string;
}

/** Adds the reasoning efforts and context window a Grok model's `_meta` describes. */
export function decorateGrokModel(model: ProviderModel): ProviderModel {
  const parsed = metadataSchema.safeParse(model.metadata ?? {});
  if (!parsed.success) return model;
  const contextWindowMaxTokens = defaultContextWindow(parsed.data);
  const decorated = withThinking(model, parsed.data);
  if (!contextWindowMaxTokens) return decorated;
  return { ...decorated, contextWindowMaxTokens };
}

/** Expands a Grok model into its default entry plus synthetic entries for larger context windows. */
export function expandGrokModel(model: ProviderModel): ProviderModel[] {
  const base = decorateGrokModel(model);
  const parsed = metadataSchema.safeParse(model.metadata ?? {});
  if (!parsed.success) return [base];
  const windows = contextWindowOptions(parsed.data);
  if (!windows) return [base];
  const baseEntry: ProviderModel = { ...base, contextWindowMaxTokens: windows.baseWindow };
  return [baseEntry, ...windows.larger.map((windowTokens) => toWindowVariant(base, windowTokens))];
}

/** Resolves a model selection to its wire model and context window when the model offers multiple windows. */
export function resolveGrokModelSelection(
  modelId: string,
  models: readonly ProviderModel[],
): GrokModelSelection | null {
  for (const model of models) {
    const parsed = metadataSchema.safeParse(model.metadata ?? {});
    if (!parsed.success) continue;
    const windows = contextWindowOptions(parsed.data);
    if (!windows) continue;
    if (model.id === modelId) {
      return { baseModelId: model.id, contextWindow: windows.baseWindow, modelId: model.id };
    }
    for (const windowTokens of windows.larger) {
      const variantId = contextWindowVariantId(model.id, windowTokens);
      if (variantId === modelId) {
        return { baseModelId: model.id, contextWindow: windowTokens, modelId: variantId };
      }
    }
  }
  return null;
}

/** Returns the active larger window a model's `_meta.totalContextTokens` reports, if any. */
export function reportedGrokContextWindow(model: ProviderModel): number | undefined {
  const parsed = metadataSchema.safeParse(model.metadata ?? {});
  if (!parsed.success) return undefined;
  return contextWindowOptions(parsed.data)?.reportedWindow;
}

/** Maps a base model ID and active context window back to its synthetic picker entry, when one matches. */
export function projectGrokModelId(
  baseModelId: string | undefined,
  activeContextWindow: number | undefined,
  models: readonly ProviderModel[],
): string | undefined {
  if (!baseModelId) return baseModelId;
  const model = models.find((entry) => entry.id === baseModelId);
  if (!model) return baseModelId;
  const parsed = metadataSchema.safeParse(model.metadata ?? {});
  if (!parsed.success) return baseModelId;
  const windows = contextWindowOptions(parsed.data);
  if (!windows) return baseModelId;
  const effectiveWindow = activeContextWindow ?? windows.reportedWindow;
  if (!effectiveWindow || !windows.larger.includes(effectiveWindow)) return baseModelId;
  return contextWindowVariantId(baseModelId, effectiveWindow);
}

/** Resolves the context window size for either a base model ID or a synthetic window variant ID. */
export function resolveGrokContextWindow(
  modelId: string,
  models: readonly ProviderModel[],
): number | undefined {
  const variant = resolveGrokModelSelection(modelId, models);
  if (variant) return variant.contextWindow;
  const model = models.find((entry) => entry.id === modelId);
  if (!model) return undefined;
  return decorateGrokModel(model).contextWindowMaxTokens;
}

/** The models in a Grok model list, or null when `payload` is not one. */
export function readGrokModelList(payload: unknown): ProviderModel[] | null {
  const parsed = modelListSchema.safeParse(payload);
  if (!parsed.success) return null;
  return parsed.data.availableModels.map((entry) => {
    const model: ProviderModel = { id: entry.modelId, label: entry.name };
    if (entry.description) model.description = entry.description;
    if (entry._meta) model.metadata = entry._meta;
    return model;
  });
}
