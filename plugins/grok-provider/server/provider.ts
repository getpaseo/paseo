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
import { mapGrokError } from "./errors.js";
import { createGrokInstallation } from "./installation.js";
import { decorateGrokModel, readGrokModelList } from "./models.js";
import { approveGrokPlan } from "./plan.js";
import { askGrokQuestions } from "./questions.js";
import { checkGrokStatus } from "./status.js";
import { steerGrokPrompt } from "./steer.js";
import { createGrokSubagentObserver } from "./subagents.js";
import {
  buildCompletedBackgroundShellItem,
  grokToolCallTimeline,
  mapGrokToolCall,
} from "./tool-calls.js";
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

type ExtensionAnswer = (
  params: unknown,
  context: AcpRequestContext,
) => Promise<Extract<AcpRequestResult, { handled: true }>["result"]>;

// What Grok asks the client, under either spelling of its extension prefix.
const extensionRequests = new Map<string, ExtensionAnswer>([
  ["_x.ai/ask_user_question", askGrokQuestions],
  ["x.ai/ask_user_question", askGrokQuestions],
  ["_x.ai/exit_plan_mode", approveGrokPlan],
  ["x.ai/exit_plan_mode", approveGrokPlan],
]);

// Grok answers extension requests with the payload under a second `result`.
const extensionResultSchema = z.object({ result: z.json() });

const TASK_NOTIFICATION_METHODS = new Set([
  "_x.ai/task_backgrounded",
  "_x.ai/task_completed",
  "_x.ai/session_notification",
  "_x.ai/session/update",
]);

const taskNotificationSchema = z.object({
  update: z.object({
    sessionUpdate: z.string(),
    task_id: z.string().optional().catch(undefined),
    tool_call_id: z.string().optional().catch(undefined),
    command: z.string().optional().catch(undefined),
    cwd: z.string().optional().catch(undefined),
    task_snapshot: z
      .object({
        task_id: z.string(),
        command: z.string().optional().catch(undefined),
        cwd: z.string().optional().catch(undefined),
        output: z.string().optional().catch(undefined),
        exit_code: z.number().int().optional().catch(undefined),
        signal: z.string().nullish().catch(undefined),
      })
      .optional()
      .catch(undefined),
  }),
});

/** One connection's view of Grok. It keeps the model `_meta` that config options leave out. */
function createGrokTransformer() {
  const metadata = new Map<string, ProviderModel["metadata"]>();
  const backgroundTasks = new Map<
    string,
    Map<string, { toolCallId: string; command: string; cwd?: string }>
  >();
  function handleTaskNotification(sessionId: string, method: string, params: unknown) {
    if (!TASK_NOTIFICATION_METHODS.has(method)) return undefined;
    const update = taskNotificationSchema.safeParse(params).data?.update;
    if (update?.sessionUpdate === "task_backgrounded" && update.task_id && update.command) {
      const tasks = backgroundTasks.get(sessionId) ?? new Map();
      tasks.set(update.task_id, {
        toolCallId: update.tool_call_id ?? update.task_id,
        command: update.command,
        cwd: update.cwd,
      });
      backgroundTasks.set(sessionId, tasks);
      return null;
    }
    if (update?.sessionUpdate === "task_completed" && update.task_snapshot) {
      const snap = update.task_snapshot;
      const tasks = backgroundTasks.get(sessionId);
      const tracked = tasks?.get(snap.task_id);
      if (!tracked) return null;
      tasks?.delete(snap.task_id);
      return {
        type: "timeline" as const,
        item: buildCompletedBackgroundShellItem({
          toolCallId: tracked.toolCallId,
          command: snap.command || tracked.command,
          cwd: snap.cwd || tracked.cwd,
          output: snap.output || undefined,
          exitCode: snap.exit_code,
          signal: snap.signal ?? null,
        }),
      };
    }
    return undefined;
  }
  function remember(models: readonly ProviderModel[]): void {
    for (const model of models) {
      if (model.metadata !== undefined) metadata.set(model.id, model.metadata);
    }
  }
  function decorate(model: ProviderModel): ProviderModel {
    const known = model.metadata ?? metadata.get(model.id);
    return decorateGrokModel({ ...model, metadata: known });
  }
  function contextWindowFor(modelId: string | undefined): number | undefined {
    if (!modelId) return undefined;
    const known = metadata.get(modelId);
    if (!known) return undefined;
    return decorateGrokModel({ id: modelId, label: modelId, metadata: known })
      .contextWindowMaxTokens;
  }
  const turnUsage = createGrokTurnUsage(contextWindowFor);

  const transformer: AcpTransformer = {
    sessionOpen: ({ persistence, systemPrompt }) =>
      !persistence && systemPrompt?.trim() ? { metadata: { rules: systemPrompt } } : {},
    async discover(catalog, { request }) {
      const listed = await request("_x.ai/models/list", {})
        .then((response) => readGrokModelList(extensionResultSchema.parse(response).result))
        // The session's own model list stands in when the extension fails.
        .catch(() => null);
      if (listed?.length) remember(listed);
      for (const model of listed ?? []) model.isDefault = model.id === catalog.defaultModel;
      const available = listed?.length ? listed : catalog.models;
      const models = available.map(decorate);
      return { ...catalog, models };
    },
    async request({ method, params }, context) {
      const answer = extensionRequests.get(method);
      if (!answer) return { handled: false };
      return { handled: true, result: await answer(params, context) };
    },
    steer: steerGrokPrompt,
    notification(notification, context) {
      if (notification.method === "_x.ai/models/update") {
        remember(readGrokModelList(notification.params) ?? []);
        return null;
      }
      const taskUpdate = handleTaskNotification(
        context.sessionId,
        notification.method,
        notification.params,
      );
      if (taskUpdate !== undefined) return taskUpdate;
      return turnUsage.notification(notification, context);
    },
    config: (state, context) => {
      const models = state.models.map(decorate);
      // Keep session model metadata local so sibling sessions sharing a model ID never collide.
      turnUsage.recordSessionConfig(context.sessionId, state.model, models);
      return { ...state, models };
    },
    command: (command) => {
      const kind = builtInCommands.has(command.name) ? "command" : "skill";
      return { ...command, kind };
    },
    toolCall: mapGrokToolCall,
    toolCallTimeline: grokToolCallTimeline,
    createSessionObserver: createGrokSubagentObserver,
    turnEnd: turnUsage.turnEnd,
    error: mapGrokError,
  };

  return {
    transformer,
    forgetSession(sessionId: string) {
      backgroundTasks.delete(sessionId);
      turnUsage.forgetSession(sessionId);
    },
    clear() {
      backgroundTasks.clear();
      turnUsage.clear();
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
