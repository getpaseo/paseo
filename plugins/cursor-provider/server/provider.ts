import {
  runAcpProvider,
  type AcpRequestContext,
  type AcpRequestResult,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { configureCursorOption, discoverCursorModels, toCursorConfigState } from "./models.js";
import { approveCursorPlan } from "./plan.js";
import { askCursorQuestions } from "./questions.js";
import { checkCursorStatus, createCursorInstallation } from "./status.js";

const CURSOR_INITIAL_COMMANDS_TIMEOUT_MS = 10_000;
const CURSOR_DOCS_URL = "https://docs.cursor.com/en/cli/overview";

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

export const cursorTransformer: AcpTransformer = {
  discover(catalog, { request }) {
    return discoverCursorModels(catalog, request);
  },
  configure(change, context) {
    return configureCursorOption(change, context);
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

export function createCursorProvider(): ProviderRegistration {
  return {
    requiresConfiguration: true,
    docsUrl: CURSOR_DOCS_URL,
    installation: createCursorInstallation(),
    status: checkCursorStatus,
    ...runAcpProvider({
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
      },
      transformers: [cursorTransformer],
    }),
  };
}
