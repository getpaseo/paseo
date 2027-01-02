export {
  classifyAssistantFileLink,
  normalizeInlinePathTarget,
  normalizePathToken,
  type InlinePathTarget,
} from "./parse";
export {
  AssistantFileLinkResolverProvider,
  useAssistantFileLinkEnvironment,
  useAssistantFileLinkEnvironmentBridge,
  type AssistantFileLinkResolverProviderProps,
} from "./provider";
export type { AssistantFileLinkSource } from "./resolver";
export {
  useAssistantFileLinkActions,
  useFileLink,
  type AssistantFileLinkInspection,
  type AssistantFileLinkPath,
} from "./use-file-link";

export { createInlinePathOpener } from "./path-open";
