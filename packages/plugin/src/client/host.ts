import type { PluginText } from "../text.js";
import { PluginAttachmentSearchPayloadSchema } from "../attachments.js";
export {
  PluginClientStateProvider,
  usePaseoSelector,
  type PluginClientStateSource,
  type PluginClientSnapshot,
} from "./client-state.js";
export {
  PluginComposerProvider,
  PluginComposersProvider,
  type PluginComposersSource,
} from "./composer.js";
export { PluginNewWorkspaceProvider } from "./new-workspace.js";
export {
  PluginWorkspaceLayoutProvider,
  type PluginWorkspaceLayoutSource,
} from "./workspace-layout.js";
export {
  usePluginRuntimeContextBridge,
  type PluginRuntimeContextBridge,
} from "./runtime-context-bridge.js";
import type { PluginAttachmentSourceContribution } from "../contracts.js";
import { PluginRpcProvider } from "./rpc-context.js";
import { PaseoApiProvider } from "./paseo-context.js";
import { callPluginRpc, subscribePluginRpc, type PluginSubscriptionObserver } from "../rpc.js";

export async function searchPluginAttachments(
  source: PluginAttachmentSourceContribution<PluginText>,
  invoke: (method: string, input: unknown) => Promise<unknown>,
  query: string,
) {
  const output = await callPluginRpc(source.search, invoke, { query });
  return PluginAttachmentSearchPayloadSchema.parseAsync(output);
}

export { callPluginRpc, subscribePluginRpc, PaseoApiProvider, PluginRpcProvider };
export type { PluginSubscriptionObserver };
export type { PluginSubscribe } from "./rpc-context.js";
export { PLUGIN_FILE_MAX_BYTES, PLUGIN_FILE_HEADER_MAX_BYTES } from "./file-transfer.js";

export {
  PluginTranslationRuntime,
  PluginTranslationProvider,
  usePluginTranslationRuntime,
  requirePluginText,
  isPluginMessage,
} from "./translations.js";
export type { PluginLocaleSource } from "./translations.js";

export { createEntityRefs } from "./refs.js";

export { createPluginReferenceApi } from "./reference-api.js";
