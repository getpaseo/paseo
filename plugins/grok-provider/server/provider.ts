import {
  runAcpProvider,
  type AcpModeMetadata,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnectRequest,
  ProviderLaunch,
  ProviderModel,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { selectGrokAuthMethod } from "./auth.js";
import { grokEnv } from "./cli.js";
import { mapGrokError } from "./errors.js";
import { createGrokInstallation } from "./installation.js";
import { decorateGrokModel, readGrokModelList } from "./models.js";
import { checkGrokStatus } from "./status.js";
import { createGrokRequestHandler } from "./requests.js";
import { steerGrokPrompt } from "./steer.js";
import { createGrokSubagentObserver } from "./subagents.js";
import { mapGrokToolCall } from "./tool-calls.js";
import { handleGrokTurnEnd, mapGrokSessionNotification } from "./usage.js";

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
  const contextWindows = new Map<string, number>();
  const retryCounter = { value: 0 };
  let activeModelId: string | undefined;

  function remember(models: readonly ProviderModel[]): void {
    for (const model of models) {
      metadata.set(model.id, model.metadata);
      const maxTokens = decorateGrokModel(model).contextWindowMaxTokens;
      if (maxTokens) contextWindows.set(model.id, maxTokens);
    }
  }
  function decorate(model: ProviderModel): ProviderModel {
    const known = model.metadata ?? metadata.get(model.id);
    const decorated = decorateGrokModel({ ...model, metadata: known });
    if (decorated.contextWindowMaxTokens) {
      contextWindows.set(decorated.id, decorated.contextWindowMaxTokens);
    }
    return decorated;
  }
  function getActiveContextWindow(): number | undefined {
    if (activeModelId && contextWindows.has(activeModelId)) {
      return contextWindows.get(activeModelId);
    }
    return undefined;
  }

  return {
    createSessionObserver: createGrokSubagentObserver,
    request: createGrokRequestHandler(),
    steer: steerGrokPrompt,
    async discover(catalog, { request }) {
      const listed = await request("_x.ai/models/list", {})
        .then((response) => readGrokModelList(extensionResultSchema.parse(response).result))
        // The session's own model list stands in when the extension fails.
        .catch(() => null);
      if (listed?.length) remember(listed);
      for (const model of listed ?? []) model.isDefault = model.id === catalog.defaultModel;
      const available = listed?.length ? listed : catalog.models;
      const models = available.map(decorate);
      activeModelId ??= catalog.defaultModel;
      return { ...catalog, models };
    },
    notification({ method, params }) {
      if (method === "_x.ai/models/update") {
        remember(readGrokModelList(params) ?? []);
        return null;
      }
      return mapGrokSessionNotification(method, params, retryCounter);
    },
    config: (state) => {
      if (state.model) activeModelId = state.model;
      const models = state.models.map(decorate);
      return { ...state, models };
    },
    command: (command) => {
      const kind = builtInCommands.has(command.name) ? "command" : "skill";
      return { ...command, kind };
    },
    toolCall: mapGrokToolCall,
    turnEnd: (context) => handleGrokTurnEnd(context, getActiveContextWindow),
    error: mapGrokError,
  };
}

function toGrokLaunch(launch: ProviderLaunch): ProviderLaunch {
  const env = grokEnv(launch.env);
  return { ...launch, env };
}

export function createGrokProvider(): ProviderRegistration {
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
        autoAcceptMode: { mode: fullAccessMode, nativeMode: "default" },
        modeMetadata,
      },
      transformers: [createGrokTransformer()],
    });
  }

  return {
    ...acpProvider(process.env),
    docsUrl: GROK_DOCS_URL,
    installation: createGrokInstallation(),
    status: checkGrokStatus,
    connect(request: ProviderConnectRequest) {
      const launch = request.launch && toGrokLaunch(request.launch);
      return acpProvider(launch?.env ?? process.env).connect({ ...request, launch });
    },
  };
}
