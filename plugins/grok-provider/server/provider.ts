import {
  runAcpProvider,
  type AcpModeMetadata,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnectRequest,
  ProviderModel,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { selectGrokAuthMethod } from "./auth.js";
import { grokEnv } from "./cli.js";
import { mapGrokError } from "./errors.js";
import { createGrokInstallation, type GrokInstallationOptions } from "./installation.js";
import { decorateGrokModel, readGrokModelList } from "./models.js";
import { checkGrokStatus } from "./status.js";
import { mapGrokToolCall } from "./tool-calls.js";

const GROK_DOCS_URL = "https://paseo.sh/docs/providers/grok";

// Built into Grok; everything else in available_commands_update is a skill.
const builtInCommands = new Set([
  "compact",
  "always-approve",
  "memory",
  "flush",
  "dream",
  "context",
  "session-info",
  "feedback",
]);

const unrestricted: AcpModeMetadata = {
  permissionTier: "dangerous",
  colorTier: "dangerous",
  isUnattended: true,
  icon: "ShieldOff",
};

const modeMetadata: Readonly<Record<string, AcpModeMetadata>> = {
  default: { permissionTier: "safe", colorTier: "safe", icon: "Shield" },
  plan: { permissionTier: "safe", colorTier: "safe", icon: "ShieldEllipsis" },
  ask: { permissionTier: "safe", colorTier: "safe", icon: "ShieldQuestionMark" },
  acceptEdits: { permissionTier: "moderate", colorTier: "moderate", icon: "ShieldPlus" },
  auto: { permissionTier: "moderate", colorTier: "moderate", icon: "ShieldCheck" },
  // Never prompts: it refuses what no rule already allows.
  dontAsk: { permissionTier: "safe", colorTier: "safe", isUnattended: true, icon: "ShieldCheck" },
  bypassPermissions: unrestricted,
  "always-approve": unrestricted,
};

const fullAccessMode = {
  id: "full-access",
  label: "Full access",
  description: "Approve tool requests without asking.",
  icon: "ShieldOff",
  colorTier: "dangerous",
  permissionTier: "dangerous",
} as const;

// Grok answers extension requests with the payload under a second `result`.
const extensionResultSchema = z.object({ result: z.json() });

/** One connection's view of Grok. It keeps the model `_meta` that config options leave out. */
function createGrokTransformer(): AcpTransformer {
  const metadata = new Map<string, ProviderModel["metadata"]>();
  function remember(models: readonly ProviderModel[]): void {
    for (const model of models) metadata.set(model.id, model.metadata);
  }
  function decorate(model: ProviderModel): ProviderModel {
    return decorateGrokModel({ ...model, metadata: model.metadata ?? metadata.get(model.id) });
  }

  return {
    async discover(catalog, { request }) {
      const listed = await request("_x.ai/models/list", {})
        .then((response) => readGrokModelList(extensionResultSchema.parse(response).result))
        // The session's own model list stands in when the extension fails.
        .catch(() => null);
      if (listed?.length) remember(listed);
      const models = listed?.length
        ? listed.map((model) =>
            Object.assign(model, { isDefault: model.id === catalog.defaultModel }),
          )
        : catalog.models;
      return { ...catalog, models: models.map(decorate) };
    },
    notification({ method, params }) {
      if (method === "_x.ai/models/update") remember(readGrokModelList(params) ?? []);
      return null;
    },
    config: (state) => ({ ...state, models: state.models.map(decorate) }),
    command: (command) => ({
      ...command,
      kind: builtInCommands.has(command.name) ? "command" : "skill",
    }),
    toolCall: mapGrokToolCall,
    error: mapGrokError,
  };
}

export interface GrokProviderOptions extends GrokInstallationOptions {
  initialCommandsTimeoutMs?: number;
}

export function createGrokProvider(options: GrokProviderOptions = {}): ProviderRegistration {
  // Built per connection: sign-in depends on that launch's environment.
  function acpProvider(env: Readonly<Record<string, string | undefined>>): ProviderRegistration {
    return runAcpProvider({
      id: "grok",
      label: "Grok Build",
      description: "xAI's agentic coding CLI",
      icon: "icon.svg",
      command: ["grok", "--no-auto-update", "agent", "--no-leader", "stdio"],
      acpOptions: {
        selectAuthMethod: (context) => selectGrokAuthMethod(env, context),
        waitForInitialCommands: true,
        initialCommandsTimeoutMs: options.initialCommandsTimeoutMs,
        autoAcceptMode: { mode: fullAccessMode, nativeMode: "default", default: true },
        modeMetadata,
      },
      transformers: [createGrokTransformer()],
    });
  }

  return {
    ...acpProvider(process.env),
    docsUrl: GROK_DOCS_URL,
    installation: createGrokInstallation(options),
    status: checkGrokStatus,
    connect(request: ProviderConnectRequest) {
      const launch = request.launch && {
        ...request.launch,
        env: grokEnv(request.launch.env),
      };
      return acpProvider(launch?.env ?? process.env).connect({ ...request, launch });
    },
  };
}
