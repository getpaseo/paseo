import type { ComponentType } from "react";
import Bot from "lucide-react-native/icons/bot";
import Brain from "lucide-react-native/icons/brain";
import ListTodo from "lucide-react-native/icons/list-todo";
import Settings2 from "lucide-react-native/icons/settings-2";
import Shield from "lucide-react-native/icons/shield";
import ShieldAlert from "lucide-react-native/icons/shield-alert";
import ShieldCheck from "lucide-react-native/icons/shield-check";
import ShieldEllipsis from "lucide-react-native/icons/shield-ellipsis";
import ShieldOff from "lucide-react-native/icons/shield-off";
import ShieldPlus from "lucide-react-native/icons/shield-plus";
import ShieldQuestionMark from "lucide-react-native/icons/shield-question-mark";
import Workflow from "lucide-react-native/icons/workflow";
import Zap from "lucide-react-native/icons/zap";
import { isLucideIconName, pluginIconComponent } from "@/plugins/icons";
import { getModeVisuals, type AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";

export interface AgentControlIconProps {
  size: number;
  color: string;
  strokeWidth?: number;
}

export type AgentControlIcon = ComponentType<AgentControlIconProps>;

export const ThinkingIcon = Brain;
export const PlanModeIcon = ListTodo;

const MODE_ICONS: Record<string, AgentControlIcon> = {
  Bot,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldEllipsis,
  ShieldOff,
  ShieldPlus,
  ShieldQuestionMark,
};

// Built-in controls list their icon here; any other name loads the whole Lucide catalog.
const FEATURE_ICONS: Record<string, AgentControlIcon> = {
  "list-todo": ListTodo,
  "shield-check": ShieldCheck,
  Workflow,
  zap: Zap,
};

export function getAgentModeIcon(
  provider: string,
  modeId: string,
  providerDefinitions: AgentProviderDefinition[],
): AgentControlIcon {
  const icon = getModeVisuals(provider, modeId, providerDefinitions)?.icon;
  return (icon ? MODE_ICONS[icon] : undefined) ?? Bot;
}

export function getAgentModeOptionIcon(
  provider: string,
  modeId: string,
  providerDefinitions: AgentProviderDefinition[],
): AgentControlIcon | undefined {
  const icon = getModeVisuals(provider, modeId, providerDefinitions)?.icon;
  return icon ? MODE_ICONS[icon] : undefined;
}

/** A built-in control names its icon in kebab case; a plugin provider names a Lucide icon. */
export function getAgentFeatureIcon(icon?: string): AgentControlIcon {
  if (!icon) return Settings2;
  if (FEATURE_ICONS[icon]) return FEATURE_ICONS[icon];
  return isLucideIconName(icon) ? pluginIconComponent(icon) : Settings2;
}
