import {
  runAcpProvider,
  type AcpModeMetadata,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import {
  DOUBAO_INSTALL_URL,
  DOUBAO_STARTUP_TIMEOUT_MS,
  checkDoubaoStatus,
  inspectDoubaoInstallation,
} from "./health.js";

// Built-in ACP commands reported alongside installed skills in available_commands_update.
const builtInCommands = new Set(["init", "review", "compact"]);

const modeMetadata: Readonly<Record<string, AcpModeMetadata>> = {
  default: { permissionTier: "safe", colorTier: "safe", icon: "Shield" },
  plan: { permissionTier: "safe", colorTier: "safe", icon: "ShieldEllipsis" },
  auto: { permissionTier: "moderate", colorTier: "moderate", icon: "ShieldCheck" },
  bypass_permissions: {
    permissionTier: "dangerous",
    colorTier: "dangerous",
    isUnattended: true,
    icon: "ShieldOff",
  },
};

const doubaoTransformer: AcpTransformer = {
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
};

export interface DoubaoProviderOptions {
  initialCommandsTimeoutMs?: number;
}

export function createDoubaoProvider(options?: DoubaoProviderOptions): ProviderRegistration {
  const provider = runAcpProvider({
    id: "doubao-acp",
    label: "Doubao CLI (ACP)",
    description: "ByteDance's official Doubao CLI via `doubao acp serve`",
    icon: "icon.svg",
    command: ["doubao", "acp", "serve"],
    catalogRefresh: "on_demand",
    acpOptions: {
      startupTimeoutMs: DOUBAO_STARTUP_TIMEOUT_MS,
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      initialCommandsTimeoutMs: options?.initialCommandsTimeoutMs,
      modeMetadata,
    },
    transformers: [doubaoTransformer],
  });

  return {
    ...provider,
    installation: {
      installUrl: DOUBAO_INSTALL_URL,
      inspect: inspectDoubaoInstallation,
    },
    status: checkDoubaoStatus,
  };
}
