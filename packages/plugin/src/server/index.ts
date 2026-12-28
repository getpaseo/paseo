export type {
  UsageSourceRegistration,
  UsageReport,
  UsageWindow,
  UsageBalance,
  UsageDetail,
} from "./usage.js";
export type {
  AccessAuthenticatorContext,
  AccessAuthenticatorRegistration,
  PluginAccessAdmitDecision,
  PluginAccessAdmitRequest,
  PluginAccessAuthMethod,
  PluginAccessAuthResult,
  PluginAccessConnection,
  PluginAccessIdentity,
  PluginAccessInvitationRequest,
  PluginAccessPolicyChangeRequest,
  PluginAccessPolicyDecision,
  PluginAccessRefusalAction,
  PluginAccessRequirement,
  PluginAccessSessionCloseReason,
  PluginAccessTransport,
  PluginAccount,
  PluginAgentMessageBeforeRequest,
  PluginAgentPermissionDecision,
  PluginCallOrigin,
  SessionScope,
} from "./access.js";
export type {
  PluginHandlerContext,
  PluginServerContext,
  PluginServerContribution,
  PluginServerHost,
  PluginSettings,
  PluginSettingsState,
  PluginSubscriptionContext,
} from "./contracts.js";
export type {
  PluginHooks,
  PluginHookEvents,
  PluginHookRequests,
  PluginHookPayload,
  PluginHookResult,
  PluginHookContext,
  PluginHookChecks,
  PluginArchiveWarning,
  PluginHookWorkspace,
  PluginHookWorktree,
  PluginWorktreeCreateRequest,
  PluginLaunchWrap,
  PluginTerminalCreateRequest,
  PluginCommandRunRequest,
  PluginHookAgent,
  PluginSessionOpenCapabilities,
  PluginSessionOpenRequest,
  PluginTurnOutcome,
  PluginLifecycleEvents,
  PluginBeforeRequests,
  PluginLifecycleRegistration,
} from "./lifecycle.js";

export { spawnProcess, execCommand, terminateProcess } from "./process.js";
export type { SpawnProcessOptions } from "./process.js";

export {
  definePluginCommand,
  registerPluginCommands,
  type PluginCommandDefinition,
} from "./commands.js";
export { defineAgentTool } from "./agent-tools.js";
export type { AgentToolDefinition, AgentToolResult, AgentToolContext } from "./agent-tools.js";
export type {
  PluginNotifications,
  PluginNotificationSendInput,
  PluginNotificationSendResult,
  PluginNotificationOpenTarget,
} from "./notifications.js";
export type {
  TunnelEvent,
  TunnelOpenContext,
  TunnelProviderRegistration,
  TunnelProviderStatus,
  TunnelStability,
  TunnelStatusContext,
  TunnelTarget,
} from "./tunnel.js";
export type {
  PluginWorktreeContext,
  PluginWorktreeCreateInput,
  PluginWorktreeCreateResult,
  PluginWorktreeRemoveRequest,
  PluginWorktreeRemoveResult,
  PluginWorktreeRestoreTarget,
  PluginWorktreeRestoreRequest,
  PluginWorktreeRestoreResult,
  WorktreeManagerRegistration,
} from "./worktree.js";

export type {
  CredentialType,
  CredentialResult,
  AuthProblem,
  AuthStatus,
  AuthAction,
  AuthStep,
  AuthContext,
  AuthFlowContext,
  AuthenticationSource,
  PluginAuthentication,
} from "./authentication.js";

export { AuthenticationError } from "./authentication.js";
