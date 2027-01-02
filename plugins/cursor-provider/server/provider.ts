import {
  runAcpProvider,
  type AcpRequestContext,
  type AcpRequestResult,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { discoverCursorModels, toCursorConfigState } from "./models.js";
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

export const cursorTransformer: AcpTransformer = {
  discover(catalog, { request }) {
    return discoverCursorModels(catalog, request);
  },
  async configure(change) {
    // Clearing saved model or thinking preferences drops the override without a native write.
    if ((change.target === "model" || change.target === "thinking") && change.value === null) {
      return "handled";
    }
    return "pass";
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
        // Preserve saved Auto Accept sessions migrated from the legacy ACP provider.
        autoAcceptMode: { mode: fullAccessMode, nativeMode: "agent" },
        // A saved Fast setting may not exist on the model selected for a new session.
        optionalInitialSettings: ["fast"],
      },
      transformers: [cursorTransformer],
    }),
  };
}
