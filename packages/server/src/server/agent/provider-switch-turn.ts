import type { QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import { AgentAlreadyOnProviderError, type AgentManager } from "./agent-manager.js";
import {
  AgentTurnBusyError,
  AgentTurnStartRejectedError,
  sendPreparedPromptToAgent,
  type PromptDispatchResult,
  type SendPromptToAgentParams,
} from "./agent-prompt.js";

type ProviderSwitchPrompt = Omit<
  SendPromptToAgentParams,
  "source" | "messageId" | "sessionMode" | "runOptions" | "replaceRunning"
> & {
  providerSwitch: QueuedProviderSwitch;
  messageId: string;
  /** Leave a running turn alone and fail. Otherwise the switch replaces it. */
  idleOnly: boolean;
};

/**
 * Move a chat to another provider, then send it a prompt. A chat that is already on the target
 * takes the chosen settings and the prompt.
 */
export async function switchProviderAndSend(
  input: ProviderSwitchPrompt,
): Promise<PromptDispatchResult> {
  const { providerSwitch, messageId, beforeDispatch, ...send } = input;
  const { agentManager, agentId, idleOnly } = input;
  let alreadyOnTarget = false;
  try {
    await agentManager.switchAgentProvider(agentId, {
      toProvider: providerSwitch.provider,
      model: providerSwitch.model,
      modeId: providerSwitch.modeId,
      thinkingOptionId: providerSwitch.thinkingOptionId,
      providerOptions: providerSwitch.providerOptions,
      ...(providerSwitch.profileId ? { profileId: providerSwitch.profileId } : {}),
      caller: input.caller,
      interruptRunning: !idleOnly,
      clearPendingPermissions: !idleOnly,
    });
  } catch (error) {
    if (!(error instanceof AgentAlreadyOnProviderError)) throw error;
    alreadyOnTarget = true;
  }
  return sendPreparedPromptToAgent({
    ...send,
    runOptions: { clientMessageId: messageId },
    beforeDispatch: async () => {
      if (alreadyOnTarget) await applySettings(agentManager, agentId, providerSwitch);
      await beforeDispatch?.();
    },
  });
}

/**
 * Run a provider switch that waited in the message queue. A switch that fails is a rejected turn
 * start, so the queue keeps the message and holds.
 */
export async function runQueuedProviderSwitch(
  queued: ProviderSwitchPrompt,
): Promise<PromptDispatchResult> {
  try {
    return await switchProviderAndSend(queued);
  } catch (error) {
    if (error instanceof AgentTurnBusyError && queued.idleOnly) throw error;
    throw new AgentTurnStartRejectedError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

async function applySettings(
  agentManager: AgentManager,
  agentId: string,
  { model, modeId, thinkingOptionId, providerOptions, profileId }: QueuedProviderSwitch,
): Promise<void> {
  const patch = {
    ...(model ? { modelId: model } : {}),
    ...(modeId ? { modeId } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
    ...(providerOptions && Object.keys(providerOptions).length > 0
      ? { options: providerOptions }
      : {}),
    ...(profileId ? { profileId } : {}),
  };
  if (Object.keys(patch).length === 0) return;
  await agentManager.applyAgentConfig(agentId, patch);
}
