import type pino from "pino";
import { v4 as uuidv4 } from "uuid";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import { getErrorMessage, getErrorMessageOr } from "@getpaseo/protocol/error-utils";
import type { AgentConfigApply } from "@getpaseo/protocol/messages";
import type { AgentProviderNotice } from "../../agent/agent-sdk-types.js";
import type { ProviderOptionsPatch } from "../../agent/option-controls.js";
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

/**
 * The per-agent config mutations this subsystem drives. The shell adapts these
 * onto the AgentManager and loads a closed agent before mutation (mode still
 * routes through setAgentModeCommand); tests wire an in-memory fake. Mode and
 * thinking yield a provider notice; model and options do not.
 */
export interface AgentConfigMutationOptions {
  expectedProvider?: AgentProvider;
}

export interface AgentConfigOperations {
  ensureLoaded(agentId: string, options?: AgentConfigMutationOptions): Promise<void>;
  setMode(
    agentId: string,
    modeId: string,
    options?: AgentConfigMutationOptions,
  ): Promise<AgentProviderNotice | null>;
  setModel(
    agentId: string,
    modelId: string | null,
    options?: AgentConfigMutationOptions,
  ): Promise<void>;
  setOptions(
    agentId: string,
    patch: ProviderOptionsPatch,
    options?: AgentConfigMutationOptions,
  ): Promise<void>;
  setThinking(
    agentId: string,
    thinkingOptionId: string | null,
    options?: AgentConfigMutationOptions,
  ): Promise<AgentProviderNotice | null>;
  adoptProfile?(
    agentId: string,
    profileId: string,
    options?: AgentConfigMutationOptions,
  ): Promise<void>;
}

export interface AgentConfigSessionOptions {
  host: AgentConfigSessionHost;
  operations: AgentConfigOperations;
  logger: pino.Logger;
}

interface ConfigChange {
  agentId: string;
  requestId: string;
  options?: AgentConfigMutationOptions;
  logLabel: string;
  logFields: Record<string, unknown>;
  failureText: string;
  run: () => Promise<AgentProviderNotice | null | undefined>;
  emitResponse: (payload: AgentActionResponsePayload) => void;
}

/**
 * A client's per-agent config surface: set mode, model, feature, or thinking
 * option one at a time, or apply all of them together. Each request shares one
 * envelope — log, run the mutation, then emit the accepted response, or on
 * failure emit an activity_log error frame followed by the rejected response.
 * Reaches no state beyond the injected operations and the outbound channel.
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
      options,
      logLabel: "set_agent_mode_request",
      logFields: { agentId, modeId, requestId },
      failureText: "Failed to set agent mode",
      run: () => this.operations.setMode(agentId, modeId, options),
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
      options,
      logLabel: "set_agent_model_request",
      logFields: { agentId, modelId, requestId },
      failureText: "Failed to set agent model",
      run: async () => {
        await this.operations.setModel(agentId, modelId, options);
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
      options,
      logLabel: "set_agent_feature_request",
      logFields: { agentId, featureId, value, requestId },
      failureText: "Failed to set agent feature",
      // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. A feature is a one-key options patch.
      run: async () => {
        await this.operations.setOptions(agentId, { [featureId]: value }, options);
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
      options,
      logLabel: "set_agent_thinking_request",
      logFields: { agentId, thinkingOptionId, requestId },
      failureText: "Failed to set agent thinking option",
      run: () => this.operations.setThinking(agentId, thinkingOptionId, options),
      emitResponse: (payload) => this.host.emit({ type: "set_agent_thinking_response", payload }),
    });
  }

  handleAgentConfigApplyRequest(
    msg: Extract<SessionInboundMessage, { type: "agent.config.apply.request" }>,
  ): Promise<void> {
    const { agentId, config, expectedProvider, requestId } = msg;
    const options = expectedProvider ? { expectedProvider } : undefined;
    return this.applyConfigChange({
      agentId,
      requestId,
      options,
      logLabel: "agent.config.apply.request",
      logFields: { agentId, requestId, config },
      failureText: "Failed to apply agent config",
      run: () => this.applyBundle(agentId, config, options),
      emitResponse: (payload) => this.host.emit({ type: "agent.config.apply.response", payload }),
    });
  }

  /**
   * Model first, because a thinking option only means anything against the model
   * that offers it; options last so they settle on top of the rest. An omitted
   * field is left alone. The first notice produced is the one the client sees —
   * later steps still run, so a notice never truncates the bundle.
   *
   * This is not a transaction. A step that rejects aborts the rest, and steps
   * that already applied stay applied — provider setters validate against the
   * agent's live model, so a bundle that omits `modelId` can have its mode land
   * and its feature rejected. Nothing is hidden by that: every AgentManager
   * setter emits agent state before returning, so what applied is already
   * streamed to the client alongside the rejected response and the error frame.
   *
   * Rolling back would re-invoke the setters that just failed, most often
   * against a session that is already gone. Pre-flight validation would restate
   * each provider's model-dependent checks somewhere they would drift from the
   * setters that own them. What sending the bundle in one request does remove is
   * the multi-round-trip failure class: interruption between hops, and
   * interleaving with another client's mutation.
   */
  private async applyBundle(
    agentId: string,
    config: AgentConfigApply,
    options?: AgentConfigMutationOptions,
  ): Promise<AgentProviderNotice | null> {
    let notice: AgentProviderNotice | null = null;

    if (config.modelId !== undefined) {
      await this.operations.setModel(agentId, config.modelId, options);
    }
    if (config.modeId !== undefined) {
      // Await first, assign second: `notice ??= await ...` would skip the call
      // entirely once an earlier step produced a notice.
      const modeNotice = await this.operations.setMode(agentId, config.modeId, options);
      notice ??= modeNotice;
    }
    if (config.thinkingOptionId !== undefined) {
      const thinkingNotice = await this.operations.setThinking(
        agentId,
        config.thinkingOptionId,
        options,
      );
      notice ??= thinkingNotice;
    }
    // COMPAT(featureValues): added in v0.15.0, remove after 2027-05-01. `featureValues` is an options patch.
    const optionsPatch = { ...config.featureValues, ...config.options };
    if (Object.keys(optionsPatch).length > 0) {
      await this.operations.setOptions(agentId, optionsPatch, options);
    }
    // Set profile attribution last so a rejected bundle step never claims the new profile.
    if (config.profileId && this.operations.adoptProfile) {
      await this.operations.adoptProfile(agentId, config.profileId, options);
    }

    return notice;
  }

  private async emitAfterAgentUpdates(agentId: string, action: () => void): Promise<void> {
    if (this.host.runAfterAgentUpdates) {
      await this.host.runAfterAgentUpdates(agentId, action);
      return;
    }
    action();
  }

  private async applyConfigChange(change: ConfigChange): Promise<void> {
    const { agentId, requestId, options, logLabel, logFields, failureText, run, emitResponse } =
      change;
    this.logger.info(logFields, `session: ${logLabel}`);

    try {
      await this.operations.ensureLoaded(agentId, options);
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
