import type {
  AgentModelDefinition,
  AgentOptionControl,
  AgentOptionToggleControl,
} from "../../agent-sdk-types.js";
import { resolveClaudeModelCapabilities } from "./models.js";

export const CLAUDE_FAST_MODE_CONTROL: AgentOptionToggleControl = {
  type: "toggle",
  key: "fast_mode",
  label: "Fast",
  description: "Lower latency responses at higher token cost",
  tooltip: "Toggle fast mode",
  icon: "zap",
};

const CLAUDE_ULTRACODE_CONTROL: AgentOptionToggleControl = {
  type: "toggle",
  key: "ultracode",
  label: "Ultracode",
  description: "Let Claude plan workflows for substantive tasks",
  icon: "Workflow",
};

export function claudeModelSupportsFastMode(
  modelId: string | null | undefined,
  catalogModels?: readonly AgentModelDefinition[] | null,
): boolean {
  return resolveClaudeModelCapabilities(modelId, { catalogModels }).supportsFastMode;
}

export function buildClaudeControls(
  modelId: string | null | undefined,
  independentUltracode: boolean,
  catalogModels?: readonly AgentModelDefinition[] | null,
): AgentOptionControl[] {
  const capabilities = resolveClaudeModelCapabilities(modelId, { catalogModels });
  return [
    ...(capabilities.supportsFastMode ? [{ ...CLAUDE_FAST_MODE_CONTROL }] : []),
    ...(independentUltracode && capabilities.supportsUltracode
      ? [{ ...CLAUDE_ULTRACODE_CONTROL }]
      : []),
  ];
}
