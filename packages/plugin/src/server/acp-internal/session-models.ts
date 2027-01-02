import { z } from "zod";

// The model list ACP agents sent on session setup before `category: "model"` config options.
const sessionModelsSchema = z.object({
  currentModelId: z.string(),
  availableModels: z.array(
    z.object({
      modelId: z.string(),
      name: z.string(),
      description: z.string().nullish(),
      _meta: z.record(z.string(), z.unknown()).nullish(),
    }),
  ),
});

export type AcpSessionModels = z.infer<typeof sessionModelsSchema>;

const sessionSetupSchema = z.object({ models: sessionModelsSchema });

/** Reads `models` from a `session/new`, `session/load` or `session/resume` response. */
export function readSessionModels(response: unknown): AcpSessionModels | null {
  const parsed = sessionSetupSchema.safeParse(response);
  return parsed.success ? parsed.data.models : null;
}
