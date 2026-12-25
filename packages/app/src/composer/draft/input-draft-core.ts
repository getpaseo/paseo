import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { UserComposerAttachment } from "@/attachments/types";
import type { DraftAgentControlsProps } from "@/composer/agent-controls";
import type { UseAgentFormStateResult } from "@/hooks/use-agent-form-state";

export interface DraftKeyContext {
  selectedServerId: string | null;
}

export type DraftKeyInput = string | ((context: DraftKeyContext) => string);

export function resolveDraftKey(input: {
  draftKey: DraftKeyInput;
  selectedServerId: string | null;
}): string {
  if (typeof input.draftKey === "function") {
    return input.draftKey({ selectedServerId: input.selectedServerId });
  }
  return input.draftKey;
}

export function buildDraftAgentControls(input: {
  formState: UseAgentFormStateResult;
  effectiveModelId: string;
  optionControls?: DraftAgentControlsProps["optionControls"];
  options: DraftAgentControlsProps["options"];
  onSetOption: DraftAgentControlsProps["onSetOption"];
  onApplyAgentProfile: DraftAgentControlsProps["onApplyAgentProfile"];
  onDropdownClose?: DraftAgentControlsProps["onDropdownClose"];
  context: NonNullable<DraftAgentControlsProps["context"]>;
  metadata: Record<string, JsonValue>;
  onSetMetadata: (patch: Record<string, JsonValue>) => void;
}): DraftAgentControlsProps {
  const {
    formState,
    optionControls,
    options,
    onSetOption,
    onApplyAgentProfile,
    onDropdownClose,
    context,
    metadata,
    onSetMetadata,
  } = input;
  return {
    providerDefinitions: formState.providerDefinitions,
    selectedProvider: formState.selectedProvider,
    modeOptions: formState.modeOptions,
    selectedMode: formState.selectedMode,
    onSelectMode: formState.setModeFromUser,
    models: formState.availableModels,
    selectedModel: formState.selectedModel,
    effectiveModelId: input.effectiveModelId,
    onSelectModel: formState.setModelFromUser,
    isModelLoading: formState.isModelLoading,
    modelSelectorProviders: formState.modelSelectorProviders,
    isAllModelsLoading: formState.isAllModelsLoading,
    onSelectProviderAndModel: formState.setProviderAndModelFromUser,
    thinkingOptions: formState.availableThinkingOptions,
    selectedThinkingOptionId: formState.selectedThinkingOptionId,
    onSelectThinkingOption: formState.setThinkingOptionFromUser,
    onApplyAgentProfile,
    optionControls,
    options,
    onSetOption,
    onDropdownClose,
    onModelSelectorOpen: formState.refetchProviderModelsIfStale,
    onRetryModelProvider: formState.refreshProviderModels,
    isRetryingModelProvider: formState.isProviderModelsRefreshing,
    modelSelectorServerId: formState.selectedServerId,
    context,
    metadata,
    onSetMetadata,
  };
}

export function hasDraftContent(input: {
  text: string;
  attachments: UserComposerAttachment[];
}): boolean {
  return input.text.length > 0 || input.attachments.length > 0;
}

function areJsonCompatibleValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      if (!areJsonCompatibleValuesEqual(left[i], right[i])) {
        return false;
      }
    }
    return true;
  }
  if (Array.isArray(right)) {
    return false;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  let leftDefinedCount = 0;
  for (const key in leftObj) {
    if (!Object.prototype.hasOwnProperty.call(leftObj, key)) continue;
    const leftVal = leftObj[key];
    if (leftVal === undefined) continue;
    leftDefinedCount += 1;
    if (!Object.prototype.hasOwnProperty.call(rightObj, key)) return false;
    if (!areJsonCompatibleValuesEqual(leftVal, rightObj[key])) return false;
  }
  let rightDefinedCount = 0;
  for (const key in rightObj) {
    if (!Object.prototype.hasOwnProperty.call(rightObj, key)) continue;
    if (rightObj[key] !== undefined) rightDefinedCount += 1;
  }
  return leftDefinedCount === rightDefinedCount;
}

export function areAttachmentsEqual(input: {
  left: UserComposerAttachment[];
  right: UserComposerAttachment[];
}): boolean {
  const { left, right } = input;
  if (left === right) {
    return true;
  }
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (!areJsonCompatibleValuesEqual(left[i], right[i])) {
      return false;
    }
  }
  return true;
}
