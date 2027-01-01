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

function largestContextWindow(metadata: z.infer<typeof metadataSchema>): number | undefined {
  const { contextWindows, contextWindow, totalContextTokens } = metadata;
  if (contextWindows) return Math.max(...contextWindows);
  return contextWindow ?? totalContextTokens;
}

/** Adds the reasoning efforts and context window a Grok model's `_meta` describes. */
export function decorateGrokModel(model: ProviderModel): ProviderModel {
  const parsed = metadataSchema.safeParse(model.metadata ?? {});
  if (!parsed.success) return model;
  const contextWindowMaxTokens = largestContextWindow(parsed.data);
  const decorated = withThinking(model, parsed.data);
  if (!contextWindowMaxTokens) return decorated;
  return { ...decorated, contextWindowMaxTokens };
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
