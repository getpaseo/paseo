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

const effortSchema = z.union([
  z.string().min(1),
  z.object({
    id: z.string().min(1).optional(),
    value: z.string().min(1).optional(),
    label: z.string().optional(),
    description: z.string().optional(),
    default: z.boolean().optional(),
  }),
]);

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

function toThinkingOption(effort: Effort): (ProviderThinkingOption & { marked: boolean }) | null {
  const entry = typeof effort === "string" ? { id: effort } : effort;
  const id = entry.id ?? ("value" in entry ? entry.value : undefined);
  if (!id) return null;
  const option = {
    id,
    label: ("label" in entry && entry.label) || id.charAt(0).toUpperCase() + id.slice(1),
    marked: "default" in entry && entry.default === true,
  };
  return "description" in entry && entry.description
    ? { ...option, description: entry.description }
    : option;
}

function withThinking(
  model: ProviderModel,
  metadata: z.infer<typeof metadataSchema>,
): ProviderModel {
  if (metadata.supportsReasoningEffort === undefined) return model;
  const efforts = metadata.supportsReasoningEffort ? (metadata.reasoningEfforts ?? []) : [];
  const options = efforts.flatMap((effort) => toThinkingOption(effort) ?? []);
  const defaultId = (
    options.find((option) => option.id === metadata.reasoningEffort) ??
    options.find((option) => option.marked)
  )?.id;
  return {
    ...model,
    thinkingOptions: options.map(({ marked: _marked, ...option }) =>
      Object.assign(option, option.id === defaultId ? { isDefault: true } : undefined),
    ),
    defaultThinkingOptionId: defaultId,
  };
}

/** Adds the reasoning efforts and context window a Grok model's `_meta` describes. */
export function decorateGrokModel(model: ProviderModel): ProviderModel {
  const parsed = metadataSchema.safeParse(model.metadata ?? {});
  if (!parsed.success) return model;
  const { contextWindows, contextWindow, totalContextTokens } = parsed.data;
  const contextWindowMaxTokens = contextWindows
    ? Math.max(...contextWindows)
    : (contextWindow ?? totalContextTokens);
  const decorated = withThinking(model, parsed.data);
  return contextWindowMaxTokens ? { ...decorated, contextWindowMaxTokens } : decorated;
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
