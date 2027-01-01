// Shared SDK entry. Keep runtime-specific imports and re-exports on /client or /server.
export type {
  PluginFontSizes,
  PluginTheme,
  PluginWorkspaceSnapshot,
  PluginAgentSnapshot,
  PluginProjectSnapshot,
  PluginTerminalSnapshot,
  WorkspaceIndicator,
  PluginThemeColors,
  PluginThemeContribution,
  PluginAttachmentSourceContribution,
  PluginTimelineData,
  PluginTimelineItem,
  PluginTimelineTransformResult,
  PluginCleanup,
} from "./contracts.js";
export {
  defineSettings,
  settingsRpc,
  type DeepReadonly,
  type PluginSettingsDecision,
  type PluginSettingsErrorCode,
  type SettingsDefinition,
} from "./settings.js";
export {
  defineAttachmentSource,
  PluginAttachmentItemSchema,
  PluginAttachmentSearchPayloadSchema,
  type PluginAttachmentItem,
  type PluginAttachmentSearchPayload,
} from "./attachments.js";
export {
  defineRpc,
  defineSubscription,
  type PluginRpcContract,
  type PluginSubscriptionContract,
  type RpcInput,
  type RpcOutput,
  type SubscriptionEvent,
  type SubscriptionInput,
} from "./rpc.js";

export type { PluginText, PluginMessage } from "./text.js";
export {
  findSvgIconProblem,
  PLUGIN_SVG_ICON_MAX_BYTES,
  type PluginIconProps,
  type PluginSerializableIcon,
  type PluginSvgIcon,
} from "./icons.js";
export {
  defineForgeClientProvider,
  defineForgeFacts,
  GITHUB_LINE_ANCHOR,
  GITLAB_LINE_ANCHOR,
  renderForgeLineAnchor,
  type PluginForgeClientProviderContribution,
  type PluginForgeClientView,
  type PluginForgeDefinition,
  type PluginForgeFactsRegistration,
  type PluginForgeFactsContribution,
  type PluginForgeLineAnchor,
  type PluginForgeMergeCapability,
  type PluginForgeMergeMethod,
  type PluginForgeReferencePath,
  type PluginForgeSetupSurface,
  type PluginForgeSignInCommand,
  type PluginForgeSpecificEnvelope,
  type PluginForgeSvgPathIcon,
  type PluginForgeUrlGrammar,
} from "./forge.js";
export type { SessionScope } from "@getpaseo/protocol/session-scope";
export type {
  AgentMetric,
  AgentMetricTone,
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentUsage,
} from "@getpaseo/protocol/agent-types";

export {
  DirectoryFieldValueSchema,
  type DirectoryFieldValue,
} from "@getpaseo/protocol/provider-config";
