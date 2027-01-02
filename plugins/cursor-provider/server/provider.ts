import {
  runAcpProvider,
  type AcpRequestContext,
  type AcpRequestResult,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnectRequest,
  ProviderConnection,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { configureCursorOption, discoverCursorModels, toCursorConfigState } from "./models.js";
import { approveCursorPlan } from "./plan.js";
import { askCursorQuestions } from "./questions.js";
import { checkCursorStatus, createCursorInstallation } from "./status.js";

const CURSOR_INITIAL_COMMANDS_TIMEOUT_MS = 10_000;
const CURSOR_DOCS_URL = "https://docs.cursor.com/en/cli/overview";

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

const extensionRequests = new Map<string, ExtensionAnswer>([
  ["cursor/ask_question", askCursorQuestions],
  ["cursor/create_plan", approveCursorPlan],
]);

// Informational callbacks Cursor sends as JSON-RPC requests; reply with {} instead of -32601.
const informationalRequests = new Set([
  "cursor/update_todos",
  "cursor/task",
  "cursor/generate_image",
]);

function createCursorTransformer(isOpeningSession: (sessionId: string) => boolean): AcpTransformer {
  return {
    discover(catalog, { request }) {
      return discoverCursorModels(catalog, request);
    },
    configure(change, context) {
      return configureCursorOption(change, context, isOpeningSession(context.sessionId));
    },
    config(state) {
      return toCursorConfigState(state);
    },
    async request({ method, params }, context) {
      if (informationalRequests.has(method)) {
        return { handled: true, result: {} };
      }
      const answer = extensionRequests.get(method);
      if (!answer) return { handled: false };
      return { handled: true, result: await answer(params, context) };
    },
  };
}

export const cursorTransformer: AcpTransformer = createCursorTransformer(() => false);

function trackLiveSessions(
  connection: ProviderConnection,
  liveSessions: Set<string>,
): ProviderConnection {
  const stopWatching = connection.onEvent((event) => {
    if (event.type === "session.ready") {
      liveSessions.add(event.sessionId);
    } else if (event.type === "session.closed") {
      liveSessions.delete(event.sessionId);
    }
  });
  return {
    ...connection,
    async close() {
      stopWatching();
      liveSessions.clear();
      await connection.close();
    },
  };
}

export function createCursorProvider(): ProviderRegistration {
  function acpProvider(transformer: AcpTransformer): ProviderRegistration {
    return runAcpProvider({
      id: "cursor",
      label: "Cursor",
      description: "Cursor's coding agent",
      icon: "icon.svg",
      command: ["cursor-agent", "acp"],
      acpOptions: {
        clientCapabilities: { meta: { parameterizedModelPicker: true } },
        // cursor-agent publishes slash commands asynchronously via available_commands_update.
        waitForInitialCommands: true,
        initialCommandsTimeoutMs: CURSOR_INITIAL_COMMANDS_TIMEOUT_MS,
        // Preserve saved Auto Accept sessions migrated from the legacy ACP provider.
        autoAcceptMode: { mode: fullAccessMode, nativeMode: "agent" },
      },
      transformers: [transformer],
    });
  }

  return {
    ...acpProvider(cursorTransformer),
    requiresConfiguration: true,
    docsUrl: CURSOR_DOCS_URL,
    installation: createCursorInstallation(),
    status: checkCursorStatus,
    async connect(request: ProviderConnectRequest) {
      const liveSessions = new Set<string>();
      const transformer = createCursorTransformer((sessionId) => !liveSessions.has(sessionId));
      const connection = await acpProvider(transformer).connect(request);
      return trackLiveSessions(connection, liveSessions);
    },
  };
}
