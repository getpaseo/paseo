import type { Logger } from "pino";

import type {
  AgentCapabilityFlags,
  AgentClientInstallation,
  AgentMode,
} from "../agent-sdk-types.js";
import {
  checkProviderLaunchAvailable,
  resolveProviderLaunch,
  type ProviderRuntimeSettings,
} from "../provider-launch-config.js";
import { ACPAgentClient } from "./acp-agent.js";
import {
  formatProviderDiagnostic,
  formatProviderDiagnosticError,
  buildBinaryDiagnosticRows,
  buildCommandResolutionDiagnosticRows,
} from "./diagnostic-utils.js";
import { createCliInstallation } from "./cli-installation.js";
import { updatedForNewAgents } from "./update-command.js";

const ATOMCODE_INSTALL_URL = "https://atomgit.com/atomgit_atomcode/atomcode#installation";
const ATOMCODE_UPDATE_URL = "https://atomgit.com/atomgit_atomcode/atomcode#installation";

const ATOMCODE_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

// Wire ids come from atomcode-coding's RuntimeMode (crates/atomcode-coding/src/runtime.rs).
export const ATOMCODE_BUILD_MODE_ID = "build";
export const ATOMCODE_ACCEPT_EDITS_MODE_ID = "accept_edits";
export const ATOMCODE_BYPASS_MODE_ID = "bypass";
export const ATOMCODE_PLAN_MODE_ID = "plan";

export const ATOMCODE_MODES: AgentMode[] = [
  {
    id: ATOMCODE_BUILD_MODE_ID,
    label: "Build",
    description: "Standard mode; approves each tool request",
  },
  {
    id: ATOMCODE_ACCEPT_EDITS_MODE_ID,
    label: "AcceptEdits",
    description: "Automatically approves file edits within the working directory",
  },
  {
    id: ATOMCODE_BYPASS_MODE_ID,
    label: "Auto",
    description: "Runs without approval prompts",
  },
  {
    id: ATOMCODE_PLAN_MODE_ID,
    label: "Plan",
    description: "Read-only planning mode",
  },
];

interface AtomCodeACPAgentClientOptions {
  logger: Logger;
  runtimeSettings?: ProviderRuntimeSettings;
}

export class AtomCodeACPAgentClient extends ACPAgentClient {
  readonly installation: AgentClientInstallation;

  constructor(options: AtomCodeACPAgentClientOptions) {
    super({
      provider: "atomcode",
      logger: options.logger,
      runtimeSettings: options.runtimeSettings,
      defaultCommand: ["atomcode", "acp"],
      defaultModes: ATOMCODE_MODES,
      capabilities: ATOMCODE_CAPABILITIES,
    });
    this.installation = createCliInstallation({
      name: "AtomCode",
      defaultBinary: "atomcode",
      runtimeSettings: options.runtimeSettings,
      installUrl: ATOMCODE_INSTALL_URL,
      updateUrl: ATOMCODE_UPDATE_URL,
      update: { args: ["upgrade"], successMessage: updatedForNewAgents("AtomCode") },
    });
  }

  override async isAvailable(): Promise<boolean> {
    return super.isAvailable();
  }

  async getDiagnostic(): Promise<{ diagnostic: string }> {
    try {
      const launch = await resolveProviderLaunch({
        commandConfig: this.runtimeSettings?.command,
        defaultBinary: "atomcode",
      });
      const availability = await checkProviderLaunchAvailable(launch);

      return {
        diagnostic: formatProviderDiagnostic("AtomCode", [
          ...(await buildCommandResolutionDiagnosticRows(launch, {
            knownBinaryNames: ["atomcode"],
          })),
          ...(await buildBinaryDiagnosticRows(launch, availability)),
        ]),
      };
    } catch (error) {
      return {
        diagnostic: formatProviderDiagnosticError("AtomCode", error),
      };
    }
  }
}
