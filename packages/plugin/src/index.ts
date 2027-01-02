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
export { defineSettings, settingsRpc, type SettingsDefinition } from "./settings.js";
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
export { CONTRIBUTION_ID, assertContributionId } from "./contribution-id.js";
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
