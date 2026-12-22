import type pino from "pino";
import { v4 as uuidv4 } from "uuid";
import { getErrorMessage, getErrorMessageOr } from "@getpaseo/protocol/error-utils";
import type { AgentConfigPatch, ApplyAgentConfigOptions } from "../../agent/agent-manager.js";
import type { AgentProviderNotice } from "../../agent/agent-sdk-types.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";

/**
 * The agent-config response messages share one payload shape; deriving the type
 * keeps it pinned to the protocol schema instead of restating it.
 */
type AgentActionResponsePayload = Extract<
  SessionOutboundMessage,
  { type: "set_agent_mode_response" }
>["payload"];

export interface AgentConfigSessionHost {
  emit(msg: SessionOutboundMessage): void;
  /** Runs after any queued live `agent_update` for `agentId` has been emitted on the socket. */
  runAfterAgentUpdates?(agentId: string, action: () => void): void | Promise<void>;
}

export type AgentConfigMutationOptions = ApplyAgentConfigOptions;

export interface AgentConfigOperations {
  applyConfig(
    agentId: string,
    patch: AgentConfigPatch,
    options?: AgentConfigMutationOptions,
  ): Promise<AgentProviderNotice | null>;
}

export interface AgentConfigSessionOptions {
  host: AgentConfigSessionHost;
  operations: AgentConfigOperations;
  logger: pino.Logger;
}

interface ConfigChange {
  agentId: string;
  requestId: string;
  logLabel: string;
  logFields: Record<string, unknown>;
  failureText: string;
  run: () => Promise<AgentProviderNotice | null | undefined>;
  emitResponse: (payload: AgentActionResponsePayload) => void;
}

/**
 * A client's per-agent config surface: set mode, model, feature, or thinking
 * option one at a time, or apply all of them together. Each request shares one
 * envelope — log, delegate to `applyConfig`, then emit the accepted response, or
 * on failure emit an activity_log error frame followed by the rejected response.
 */
export class AgentConfigSession {
  private readonly host: AgentConfigSessionHost;
  private readonly operations: AgentConfigOperations;
  private readonly logger: pino.Logger;

  constructor(options: AgentConfigSessionOptions) {
    this.host = options.host;
    this.operations = options.operations;
    this.logger = options.logger;
  }

  handleSetAgentModeRequest(
    msg: Extract<SessionInboundMessage, { type: "set_agent_mode_request" }>,
  ): Promise<void> {
    const { agentId, modeId, expectedProvider, requestId } = msg;
    const options = expectedProvider ? { expectedProvider } : undefined;
    return this.applyConfigChange({
      agentId,
      requestId,
      logLabel: "set_agent_mode_request",
      logFields: { agentId, modeId, requestId },
      failureText: "Failed to set agent mode",
      run: () => this.operations.applyConfig(agentId, { modeId }, options),
      emitResponse: (payload) => this.host.emit({ type: "set_agent_mode_response", payload }),
    });
  }

  handleSetAgentModelRequest(
    msg: Extract<SessionInboundMessage, { type: "set_agent_model_request" }>,
  ): Promise<void> {
    const { agentId, modelId, expectedProvider, requestId } = msg;
    const options = expectedProvider ? { expectedProvider } : undefined;
    return this.applyConfigChange({
      agentId,
      requestId,
      logLabel: "set_agent_model_request",
      logFields: { agentId, modelId, requestId },
      failureText: "Failed to set agent model",
      run: async () => {
        await this.operations.applyConfig(agentId, { modelId }, options);
        return undefined;
      },
      emitResponse: (payload) => this.host.emit({ type: "set_agent_model_response", payload }),
    });
  }

  handleSetAgentFeatureRequest(
    msg: Extract<SessionInboundMessage, { type: "set_agent_feature_request" }>,
  ): Promise<void> {
    const { agentId, featureId, value, expectedProvider, requestId } = msg;
    const options = expectedProvider ? { expectedProvider } : undefined;
    return this.applyConfigChange({
      agentId,
      requestId,
      logLabel: "set_agent_feature_request",
      logFields: { agentId, featureId, value, requestId },
      failureText: "Failed to set agent feature",
      // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. A feature is a one-key options patch.
      run: async () => {
        await this.operations.applyConfig(agentId, { options: { [featureId]: value } }, options);
        return undefined;
      },
      emitResponse: (payload) => this.host.emit({ type: "set_agent_feature_response", payload }),
    });
  }

  handleSetAgentThinkingRequest(
    msg: Extract<SessionInboundMessage, { type: "set_agent_thinking_request" }>,
  ): Promise<void> {
    const { agentId, thinkingOptionId, expectedProvider, requestId } = msg;
    const options = expectedProvider ? { expectedProvider } : undefined;
    return this.applyConfigChange({
      agentId,
      requestId,
      logLabel: "set_agent_thinking_request",
      logFields: { agentId, thinkingOptionId, requestId },
      failureText: "Failed to set agent thinking option",
      run: () => this.operations.applyConfig(agentId, { thinkingOptionId }, options),
      emitResponse: (payload) => this.host.emit({ type: "set_agent_thinking_response", payload }),
    });
  }

  handleAgentConfigApplyRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.config.apply.request" }>,
  ): Promise<void> {
    const { agentId, config, expectedProvider, requestId } = msg;
    const options = expectedProvider ? { expectedProvider } : undefined;
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. `featureValues` is an options patch.
    const optionsPatch = { ...config.featureValues, ...config.options };
    const patch: AgentConfigPatch = {
      ...(config.modelId !== undefined ? { modelId: config.modelId } : {}),
      ...(config.modeId !== undefined ? { modeId: config.modeId } : {}),
      ...(config.thinkingOptionId !== undefined
        ? { thinkingOptionId: config.thinkingOptionId }
        : {}),
      ...(Object.keys(optionsPatch).length > 0 ? { options: optionsPatch } : {}),
      ...(config.profileId ? { profileId: config.profileId } : {}),
    };
    return this.applyConfigChange({
      agentId,
      requestId,
      logLabel: "agent.config.apply.request",
      logFields: { agentId, requestId, config },
      failureText: "Failed to apply agent config",
      run: () => this.operations.applyConfig(agentId, patch, options),
      emitResponse: (payload) => this.host.emit({ type: "agent.config.apply.response", payload }),
    });
  }

  private async emitAfterAgentUpdates(agentId: string, action: () => void): Promise<void> {
    if (this.host.runAfterAgentUpdates) {
      await this.host.runAfterAgentUpdates(agentId, action);
      return;
    }
    action();
  }

  private async applyConfigChange(change: ConfigChange): Promise<void> {
    const { agentId, requestId, logLabel, logFields, failureText, run, emitResponse } = change;
    this.logger.info(logFields, `session: ${logLabel}`);

    try {
      const notice = await run();
      this.logger.info(logFields, `session: ${logLabel} success`);
      await this.emitAfterAgentUpdates(agentId, () => {
        emitResponse({ requestId, agentId, accepted: true, error: null, notice });
      });
    } catch (error) {
      this.logger.error({ err: error, ...logFields }, `session: ${logLabel} error`);
      await this.emitAfterAgentUpdates(agentId, () => {
        this.host.emit({
          type: "activity_log",
          payload: {
            id: uuidv4(),
            timestamp: new Date(),
            type: "error",
            content: `${failureText}: ${getErrorMessage(error)}`,
          },
        });
        emitResponse({
          requestId,
          agentId,
          accepted: false,
          error: getErrorMessageOr(error, failureText),
        });
      });
    }
  }
}
