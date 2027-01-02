import {
  runAcpProvider,
  type AcpModeMetadata,
  type AcpRequestContext,
  type AcpRequestResult,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnectRequest,
  ProviderConnection,
  ProviderLaunch,
  ProviderModel,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { selectGrokAuthMethod } from "./auth.js";
import { grokEnv } from "./cli.js";
import { grokElicitRequest } from "./elicit.js";
import { mapGrokError } from "./errors.js";
import { createGrokInstallation } from "./installation.js";
import {
  expandGrokModel,
  projectGrokModelId,
  readGrokModelList,
  reportedGrokContextWindow,
  resolveGrokContextWindow,
  resolveGrokModelSelection,
} from "./models.js";
import { grokPlanRequest, grokPlanTimeline } from "./plan.js";
import { grokQuestionRequest } from "./questions.js";
import { createGrokSessionState } from "./session-state.js";
import { checkGrokStatus } from "./status.js";
import { steerGrokPrompt } from "./steer.js";
import { createGrokSubagentObserver } from "./subagents.js";
import { grokTodoTimeline, includeGrokToolCall, mapGrokToolCall } from "./tool-calls.js";
import { createGrokTurnUsage } from "./turn-usage.js";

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
  "workflow",
  "deep-research",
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

type ExtensionReply = Extract<AcpRequestResult, { handled: true }>["result"];

interface ExtensionRequest {
  answer(params: unknown, context: AcpRequestContext): Promise<ExtensionReply>;
  /** The reply when the request names another session. */
  refusal: ExtensionReply;
}

// What Grok asks the client, under either spelling of its extension prefix.
const extensionRequests = new Map<string, ExtensionRequest>([
  ["_x.ai/ask_user_question", grokQuestionRequest],
  ["x.ai/ask_user_question", grokQuestionRequest],
  ["_x.ai/exit_plan_mode", grokPlanRequest],
  ["x.ai/exit_plan_mode", grokPlanRequest],
  ["_x.ai/mcp/elicit", grokElicitRequest],
  ["x.ai/mcp/elicit", grokElicitRequest],
]);

const requestOwnerSchema = z.object({ sessionId: z.string().optional() });

// Another session's request, such as a subagent's, must not be asked in this one.
function namesThisSession(params: unknown, context: AcpRequestContext): boolean {
  const owner = requestOwnerSchema.safeParse(params);
  if (!owner.success) return false;
  const { sessionId } = owner.data;
  return sessionId === undefined || sessionId === context.nativeSessionId;
}

// Grok answers extension requests with the payload under a second `result`.
const extensionResultSchema = z.object({ result: z.json() });

/** One connection's view of Grok. It keeps the model `_meta` that config options leave out. */
function createGrokTransformer() {
  const metadata = new Map<string, ProviderModel["metadata"]>();
  function remember(models: readonly ProviderModel[]): void {
    for (const model of models) {
      if (model.metadata !== undefined) metadata.set(model.id, model.metadata);
    }
  }
  function withKnownMetadata(models: readonly ProviderModel[]): ProviderModel[] {
    return models.map((model) => ({
      ...model,
      metadata: model.metadata ?? metadata.get(model.id),
    }));
  }
  function knownModels(): ProviderModel[] {
    return [...metadata.entries()].map(([id, modelMeta]) => ({
      id,
      label: id,
      metadata: modelMeta,
    }));
  }
  function contextWindowFor(modelId: string | undefined): number | undefined {
    if (!modelId) return undefined;
    return resolveGrokContextWindow(modelId, knownModels());
  }
  async function fetchModelList(
    request: (method: string, params: Record<string, never>) => Promise<unknown>,
  ) {
    const listed = await request("_x.ai/models/list", {})
      .then((response) => readGrokModelList(extensionResultSchema.parse(response).result))
      // The session's own model list stands in when the extension fails.
      .catch(() => null);
    if (listed?.length) remember(listed);
    return listed;
  }
  const turnUsage = createGrokTurnUsage(contextWindowFor);
  const sessionState = createGrokSessionState();

  const transformer: AcpTransformer = {
    sessionOpen: ({ persistence, systemPrompt }) =>
      !persistence && systemPrompt?.trim() ? { metadata: { rules: systemPrompt } } : {},
    async discover(catalog, { request }) {
      const listed = await fetchModelList(request);
      for (const model of listed ?? []) model.isDefault = model.id === catalog.defaultModel;
      const available = listed?.length ? listed : catalog.models;
      const models = withKnownMetadata(available).flatMap(expandGrokModel);
      return { ...catalog, models };
    },
    async configure(change, context) {
      if (change.target !== "model" || !change.value) return "pass";
      const sessionCatalog = withKnownMetadata(context.catalog().models);
      let target =
        resolveGrokModelSelection(change.value, sessionCatalog) ??
        resolveGrokModelSelection(change.value, knownModels());
      if (!target && change.value.includes("[")) {
        await fetchModelList(context.request);
        target = resolveGrokModelSelection(change.value, knownModels());
      }
      if (!target) {
        turnUsage.clearPendingModel(context.sessionId);
        return "pass";
      }
      const selection = turnUsage.beginModelSelection(
        context.sessionId,
        target.baseModelId,
        target.contextWindow,
      );
      try {
        await context.request("session/set_model", {
          sessionId: context.nativeSessionId,
          modelId: target.baseModelId,
          _meta: { contextWindow: target.contextWindow },
        });
      } catch (error) {
        selection.rollback();
        throw error;
      }
      selection.commit();
      return "handled";
    },
    async request({ method, params }, context) {
      const extension = extensionRequests.get(method);
      if (!extension) return { handled: false };
      if (!namesThisSession(params, context)) return { handled: true, result: extension.refusal };
      return { handled: true, result: await extension.answer(params, context) };
    },
    steer: steerGrokPrompt,
    notification(notification, context) {
      if (notification.method === "_x.ai/models/update") {
        remember(readGrokModelList(notification.params) ?? []);
        return null;
      }
      // Usage first: a turn's totals belong before the state that ends it.
      return [
        turnUsage.notification(notification, context),
        sessionState.notification(notification, context),
      ].filter((update) => update !== null);
    },
    config: (state, context) => {
      const rawModels = withKnownMetadata(state.models);
      const models = rawModels.flatMap(expandGrokModel);
      // Only trust a live larger `_meta.totalContextTokens` when reported inline on this session.
      const usageModels = [
        ...models,
        ...state.models.flatMap((entry) => {
          const reported = reportedGrokContextWindow(entry);
          return reported === undefined
            ? []
            : [{ id: entry.id, label: entry.label, contextWindowMaxTokens: reported }];
        }),
      ];
      // Keep session model metadata local so sibling sessions sharing a model ID never collide.
      const { modelId, activeContextWindow } = turnUsage.recordSessionConfig(
        context.sessionId,
        state.model,
        usageModels,
      );
      const inlineModel = state.models.find((entry) => entry.id === modelId);
      const inlineReported = inlineModel ? reportedGrokContextWindow(inlineModel) : undefined;
      const model = projectGrokModelId(modelId, activeContextWindow ?? inlineReported, rawModels);
      return { ...state, model, models };
    },
    command: (command) => {
      const kind = builtInCommands.has(command.name) ? "command" : "skill";
      return { ...command, kind };
    },
    toolCall: mapGrokToolCall,
    toolCallTimeline: (call) => grokPlanTimeline(call) ?? grokTodoTimeline(call),
    createSessionObserver: createGrokSubagentObserver,
    turnEnd: turnUsage.turnEnd,
    error: mapGrokError,
  };

  return {
    transformer,
    forgetSession(sessionId: string) {
      turnUsage.forgetSession(sessionId);
      sessionState.forgetSession(sessionId);
    },
    clear() {
      turnUsage.clear();
      sessionState.clear();
    },
  };
}

function toGrokLaunch(launch: ProviderLaunch): ProviderLaunch {
  const env = grokEnv(launch.env);
  return { ...launch, env };
}

/** Releases per-session state when ACP retires a session, fails an open, or closes the connection. */
export function attachGrokSessionCleanup(
  connection: ProviderConnection,
  cleanup: { forgetSession(sessionId: string): void; clear(): void },
): ProviderConnection {
  const openingSessions = new Map<string, string>();
  const liveSessions = new Set<string>();
  const stopWatching = connection.onEvent((event) => {
    if (event.type === "session.closed") {
      liveSessions.delete(event.sessionId);
      cleanup.forgetSession(event.sessionId);
    } else if (event.type === "session.ready") {
      liveSessions.add(event.sessionId);
      if (event.requestId !== undefined) openingSessions.delete(event.requestId);
    } else if (event.type === "request.failed") {
      const sessionId = openingSessions.get(event.requestId);
      if (sessionId !== undefined) {
        openingSessions.delete(event.requestId);
        if (!liveSessions.has(sessionId)) cleanup.forgetSession(sessionId);
      }
    }
  });
  return {
    ...connection,
    async send(input) {
      const tracksOpen = input.type === "session.open" && !liveSessions.has(input.sessionId);
      if (tracksOpen) openingSessions.set(input.requestId, input.sessionId);
      try {
        await connection.send(input);
      } catch (error) {
        if (tracksOpen) {
          openingSessions.delete(input.requestId);
          if (!liveSessions.has(input.sessionId)) cleanup.forgetSession(input.sessionId);
        }
        throw error;
      }
    },
    async close() {
      stopWatching();
      openingSessions.clear();
      liveSessions.clear();
      cleanup.clear();
      await connection.close();
    },
  };
}

export function createGrokProvider(): ProviderRegistration {
  // Built per connection: sign-in depends on that launch's environment.
  function acpProvider(
    env: Readonly<Record<string, string | undefined>>,
    transformer: AcpTransformer,
  ): ProviderRegistration {
    return runAcpProvider({
      id: "grok",
      label: "Grok Build",
      description: "xAI's agentic coding CLI",
      icon: "icon.svg",
      command: ["grok", "--no-auto-update", "agent", "--no-leader", "stdio"],
      acpOptions: {
        selectAuthMethod: (context) => selectGrokAuthMethod(env, context),
        waitForInitialCommands: true,
        clientCapabilities: { meta: { "x.ai/bashOutputNoColor": true } },
        includeToolCall: includeGrokToolCall,
        autoAcceptMode: { mode: fullAccessMode, nativeMode: "default" },
        modeMetadata,
      },
      transformers: [transformer],
    });
  }

  return {
    ...acpProvider(process.env, createGrokTransformer().transformer),
    docsUrl: GROK_DOCS_URL,
    installation: createGrokInstallation(),
    status: checkGrokStatus,
    async connect(request: ProviderConnectRequest) {
      const launch = request.launch && toGrokLaunch(request.launch);
      const grok = createGrokTransformer();
      const connection = await acpProvider(launch?.env ?? process.env, grok.transformer).connect({
        ...request,
        launch,
      });
      return attachGrokSessionCleanup(connection, grok);
    },
  };
}
