import type { Logger } from "pino";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";

import type {
  AgentCapabilityFlags,
  AgentClientInstallation,
  AgentMode,
} from "../agent-sdk-types.js";
import {
  checkProviderLaunchAvailable,
  createProviderEnv,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
} from "../provider-launch-config.js";
import {
  ACPAgentClient,
  type ACPConfigFeatureOption,
  type ACPBeforeModeWriteResult,
  type ACPProcessSpawner,
  type ACPProviderModeWriteResult,
  type ACPProviderModeWriterContext,
  type ACPToolSnapshot,
  type ACPToolSnapshotTransformer,
  type SessionStateResponse,
} from "./acp-agent.js";
import {
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
  buildBinaryDiagnosticRows,
  buildCommandResolutionDiagnosticRows,
} from "./diagnostic-utils.js";
import { createCliInstallation } from "./cli-installation.js";
import { updatedForNewAgents } from "./update-command.js";

const COPILOT_INSTALL_URL =
  "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli";
// The command reference documents `copilot update`.
const COPILOT_UPDATE_URL =
  "https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference";

const COPILOT_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsAppendSystemPrompt: false,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

const COPILOT_AGENT_MODE_ID = "https://agentclientprotocol.com/protocol/session-modes#agent";
const COPILOT_PLAN_MODE_ID = "https://agentclientprotocol.com/protocol/session-modes#plan";
const COPILOT_AUTOPILOT_MODE_ID =
  "https://agentclientprotocol.com/protocol/session-modes#autopilot";
export const COPILOT_ALLOW_ALL_MODE_ID = "allow-all";
const COPILOT_ALLOW_ALL_CONFIG_ID = "allow_all";
const COPILOT_ALLOW_ALL_ON = "on";
const COPILOT_ALLOW_ALL_OFF = "off";
type SelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;

export const COPILOT_AGENT_FEATURE_OPTION: ACPConfigFeatureOption = {
  id: "agent",
  configId: "agent",
  category: "_agent",
  label: "Agent",
  description: "Use a Copilot custom agent profile",
  tooltip: "Select Copilot agent",
  emptyOptionLabel: "Default",
};

export const COPILOT_MODES: AgentMode[] = [
  {
    id: COPILOT_AGENT_MODE_ID,
    label: "Agent",
    description: "Default agent mode for conversational interactions",
  },
  {
    id: COPILOT_PLAN_MODE_ID,
    label: "Plan",
    description: "Plan mode for creating and executing multi-step plans",
  },
  {
    id: COPILOT_ALLOW_ALL_MODE_ID,
    label: "Allow All",
    description: "Automatically approves all Copilot tool, path, and URL requests.",
  },
];

interface CopilotACPAgentClientOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
  spawnProcess?: ACPProcessSpawner;
}

/** `copilot --version` prints `GitHub Copilot CLI <version>.` and a hint; report the version. */
function readCopilotVersionLabel(output: string): string | undefined {
  const line = output.split("\n")[0]?.trim() ?? "";
  return line.replace(/^GitHub Copilot CLI\s+/i, "").replace(/\.$/, "") || undefined;
}

export class CopilotACPAgentClient extends ACPAgentClient {
  readonly installation: AgentClientInstallation;

  constructor(options: CopilotACPAgentClientOptions) {
    super({
      provider: "copilot",
      logger: options.logger,
      runtimeSettings: options.runtimeSettings,
      defaultCommand: ["copilot", "--acp"],
      defaultModes: COPILOT_MODES,
      sessionResponseTransformer: transformCopilotSessionResponse,
      configOptionsTransformer: transformCopilotConfigOptions,
      configFeatureOptions: [COPILOT_AGENT_FEATURE_OPTION],
      modeIdTransformer: transformCopilotModeId,
      toolSnapshotTransformer: transformCopilotToolSnapshot,
      providerModeWriter: writeCopilotProviderMode,
      // Copilot can pick another model on the first prompt unless explicitly set.
      selectInitialModelExplicitly: true,
      beforeModeWriter: beforeCopilotModeWriter,
      capabilities: COPILOT_CAPABILITIES,
      spawnProcess: options.spawnProcess,
    });
    // Copilot's updater lives in its native binary, so there is no known release source to check.
    this.installation = createCliInstallation({
      name: "Copilot",
      defaultBinary: "copilot",
      runtimeSettings: options.runtimeSettings,
      installUrl: COPILOT_INSTALL_URL,
      updateUrl: COPILOT_UPDATE_URL,
      versionLabel: readCopilotVersionLabel,
      update: { args: ["update"], successMessage: updatedForNewAgents("Copilot") },
    });
  }

  override async isAvailable(): Promise<boolean> {
    return super.isAvailable();
  }

  async getDiagnostic(): Promise<{ diagnostic: string }> {
    try {
      const launch = await resolveProviderLaunch({
        commandConfig: this.runtimeSettings?.command,
        defaultBinary: "copilot",
      });
      const availability = await checkProviderLaunchAvailable({
        ...launch,
        env: createProviderEnv({ runtimeSettings: this.runtimeSettings }),
      });

      return {
        diagnostic: formatProviderDiagnostic("Copilot", [
          ...(await buildCommandResolutionDiagnosticRows(launch, {
            knownBinaryNames: ["copilot"],
          })),
          ...(await buildBinaryDiagnosticRows(launch, availability, {
            versionCommand: {
              command: availability.resolvedPath ?? launch.command,
              args: [...launch.args, "--version"],
              env: this.runtimeSettings?.env,
            },
          })),
        ]),
      };
    } catch (error) {
      return {
        diagnostic: formatProviderDiagnosticError("Copilot", error),
      };
    }
  }
}

/**
 * Copilot sends no tool name. It titles the first update of an MCP call `<server>-<tool>`, and
 * later updates keep the identity read from that one.
 */
export const transformCopilotToolSnapshot: ACPToolSnapshotTransformer = (
  snapshot,
  { mcpServerNames },
): ACPToolSnapshot => {
  if (snapshot.mcp || snapshot.kind !== "other") return snapshot;
  const matches = mcpServerNames.flatMap((server) => {
    const tool = snapshot.title.slice(server.length + 1);
    return snapshot.title.startsWith(`${server}-`) && tool ? [{ server, tool }] : [];
  });
  return matches.length === 1 ? { ...snapshot, mcp: matches[0] } : snapshot;
};

export function transformCopilotSessionResponse(
  response: SessionStateResponse,
): SessionStateResponse {
  if (!response.modes) {
    return response;
  }
  const allowAllEnabled = isCopilotAllowAllEnabled(response.configOptions ?? []);
  return {
    ...response,
    modes: {
      ...response.modes,
      availableModes: response.modes.availableModes
        ?.filter(
          (mode) => mode.id !== COPILOT_AUTOPILOT_MODE_ID && mode.id !== COPILOT_ALLOW_ALL_MODE_ID,
        )
        .concat({
          id: COPILOT_ALLOW_ALL_MODE_ID,
          name: "Allow All",
          description: "Automatically approves all Copilot tool, path, and URL requests.",
        }),
      currentModeId: allowAllEnabled
        ? COPILOT_ALLOW_ALL_MODE_ID
        : (transformCopilotModeId(response.modes.currentModeId ?? COPILOT_AGENT_MODE_ID) ??
          COPILOT_AGENT_MODE_ID),
    },
  };
}

export function transformCopilotConfigOptions(
  configOptions: SessionConfigOption[],
): SessionConfigOption[] {
  const allowAllEnabled = isCopilotAllowAllEnabled(configOptions);
  return configOptions.map((option) => {
    if (option.type !== "select" || option.category !== "mode") {
      return option;
    }
    // Trust Copilot's allow_all config value as the source of truth when it changes in-process.
    const options = flattenCopilotModeOptions(option.options)
      .filter(
        (choice) =>
          choice.value !== COPILOT_AUTOPILOT_MODE_ID && choice.value !== COPILOT_ALLOW_ALL_MODE_ID,
      )
      .concat({
        value: COPILOT_ALLOW_ALL_MODE_ID,
        name: "Allow All",
        description: "Automatically approves all Copilot tool, path, and URL requests.",
      });
    return {
      ...option,
      currentValue: allowAllEnabled
        ? COPILOT_ALLOW_ALL_MODE_ID
        : (transformCopilotModeId(option.currentValue) ?? COPILOT_AGENT_MODE_ID),
      options,
    };
  });
}

function flattenCopilotModeOptions(
  options: SelectConfigOption["options"],
): Array<{ value: string; name: string; description?: string | null }> {
  const flattened: Array<{ value: string; name: string; description?: string | null }> = [];
  for (const option of options) {
    if ("value" in option) {
      flattened.push(option);
      continue;
    }
    flattened.push(...option.options);
  }
  return flattened;
}

export function transformCopilotModeId(modeId: string): string | null {
  return modeId === COPILOT_AUTOPILOT_MODE_ID ? COPILOT_AGENT_MODE_ID : modeId;
}

export async function writeCopilotProviderMode(
  context: ACPProviderModeWriterContext,
): Promise<ACPProviderModeWriteResult> {
  // COMPAT(copilotAutopilotMode): added in v0.1.75, remove after 2026-11-12 once old clients no longer send Copilot's old ACP autopilot mode ID.
  const requestsAllowAll =
    context.requestedModeId === COPILOT_ALLOW_ALL_MODE_ID ||
    context.requestedModeId === COPILOT_AUTOPILOT_MODE_ID;
  if (!requestsAllowAll) {
    return { handled: false };
  }
  await context.connection.setSessionMode({
    sessionId: context.sessionId,
    modeId: COPILOT_AGENT_MODE_ID,
  });
  const response = await context.connection.setSessionConfigOption({
    sessionId: context.sessionId,
    configId: COPILOT_ALLOW_ALL_CONFIG_ID,
    value: COPILOT_ALLOW_ALL_ON,
  });
  return {
    handled: true,
    currentModeId: COPILOT_ALLOW_ALL_MODE_ID,
    configOptions: response.configOptions,
  };
}

export async function beforeCopilotModeWriter(
  context: ACPProviderModeWriterContext,
): Promise<ACPBeforeModeWriteResult> {
  if (
    context.currentModeId !== COPILOT_ALLOW_ALL_MODE_ID ||
    context.requestedModeId === COPILOT_ALLOW_ALL_MODE_ID
  ) {
    return {};
  }
  const response = await context.connection.setSessionConfigOption({
    sessionId: context.sessionId,
    configId: COPILOT_ALLOW_ALL_CONFIG_ID,
    value: COPILOT_ALLOW_ALL_OFF,
  });
  return { configOptions: response.configOptions };
}

function isCopilotAllowAllEnabled(configOptions: SessionConfigOption[]): boolean {
  return configOptions.some(
    (option) =>
      option.type === "select" &&
      option.id === COPILOT_ALLOW_ALL_CONFIG_ID &&
      option.currentValue === COPILOT_ALLOW_ALL_ON,
  );
}
