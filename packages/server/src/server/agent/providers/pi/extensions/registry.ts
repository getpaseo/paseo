import { piCodemode } from "./codemode/index.js";
import { piAskUser } from "./pi-ask-user/index.js";
import { piQuestionnaire } from "./pi-questionnaire/index.js";
import { piSubagents } from "./pi-subagents/index.js";
import { edxethPiSubagents } from "./edxeth-pi-subagents/index.js";
import { piMcpAdapter } from "./pi-mcp-adapter/index.js";
import { rpivTodo } from "./rpiv-todo/index.js";
import { piExampleTodo } from "./pi-example-todo/index.js";
import { piGoalX } from "./pi-goal-x/index.js";
import { tintinwebPiSubagents } from "./tintinweb-pi-subagents/index.js";
import { gotgenesPiSubagents } from "./gotgenes-pi-subagents/index.js";
import { rpivAskUserQuestion } from "./rpiv-ask-user-question/index.js";

export const piExtensions = [
  piQuestionnaire, // Versioned native questionnaire transport
  piAskUser, // Dialog correlation
  edxethPiSubagents, // Structured results before the generic subagent tool matcher
  piSubagents, // Delegation calls
  tintinwebPiSubagents,
  gotgenesPiSubagents,
  piMcpAdapter, // MCP tool identity and proxy names
  piCodemode, // Script source, nested calls and output on one card
  rpivTodo,
  piExampleTodo,
  piGoalX,
  rpivAskUserQuestion,
];
