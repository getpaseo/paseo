import type { AgentCapabilityFlags } from "../../../agent-sdk-types.js";
export const V2_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsAppendSystemPrompt: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindBoth: true,
  supportsRewindConversation: true,
  supportsRewindFiles: false,
};
