import type { Logger } from "pino";

export interface ResumeModelReference {
  provider: string;
  id: string;
}

export interface ResumeModelSession<TState extends { model?: ResumeModelReference | null }> {
  getState(): Promise<TState>;
  getAvailableModels(): Promise<readonly ResumeModelReference[]>;
  setModel(provider: string, modelId: string): Promise<unknown>;
}

export function parseResumeModelReference(modelId: string | null): {
  provider?: string;
  id: string;
} | null {
  if (!modelId) {
    return null;
  }
  if (modelId.includes("/")) {
    const [provider, ...rest] = modelId.split("/");
    const id = rest.join("/");
    if (provider && id) {
      return { provider, id };
    }
  }
  if (modelId.includes(":")) {
    const [provider, ...rest] = modelId.split(":");
    const id = rest.join(":");
    if (provider && id) {
      return { provider, id };
    }
  }
  return { id: modelId };
}

export function formatResumeModelId(model: ResumeModelReference | null | undefined): string | null {
  return model?.provider && model.id ? `${model.provider}/${model.id}` : null;
}

// Resumes on the requested model (or the runtime's default probe when cleared),
// switching only when the target differs and is available in the active runtime.
export async function reconcileResumedModel<
  TState extends { model?: ResumeModelReference | null },
>(input: {
  providerLabel: string;
  runtimeSession: ResumeModelSession<TState>;
  requestedModel: string | undefined;
  initialState?: TState;
  resolveDefaultModel?: () => Promise<string | null>;
  logger: Logger;
}): Promise<TState> {
  const state = input.initialState ?? (await input.runtimeSession.getState());
  let targetModel = input.requestedModel;
  if (!targetModel && input.resolveDefaultModel) {
    targetModel = (await input.resolveDefaultModel()) ?? undefined;
  }
  const reference = parseResumeModelReference(targetModel ?? null);
  if (!reference?.provider) {
    return state;
  }
  const { provider, id } = reference;
  const isRequested = (model: ResumeModelReference | null | undefined) =>
    model?.provider === provider && model.id === id;
  if (isRequested(state.model)) {
    return state;
  }
  const availableModels = await input.runtimeSession.getAvailableModels();
  if (!availableModels.some(isRequested)) {
    input.logger.warn(
      { requestedModel: targetModel, sessionModel: formatResumeModelId(state.model) },
      `${input.providerLabel} resumed on the session's model because the requested model is unavailable`,
    );
    return state;
  }
  await input.runtimeSession.setModel(provider, id);
  return input.runtimeSession.getState();
}
