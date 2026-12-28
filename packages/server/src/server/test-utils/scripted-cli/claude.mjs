// Claude Code's stream-json protocol for `steps.mjs`.
import { randomUUID } from "node:crypto";
import { parsePrompt, print, readMessages, runSteps } from "./steps.mjs";

const argument = (name) => {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
};
const session_id = argument("--session-id") ?? argument("--resume") ?? randomUUID();
const emit = (message) => print({ ...message, session_id, uuid: randomUUID() });
const answers = new Map();
let turn = Promise.resolve();
let interrupt = new AbortController();
let total_cost_usd = 0;

const content = (role, block) =>
  emit({
    type: role,
    parent_tool_use_id: null,
    message: {
      id: `msg_${randomUUID()}`,
      type: "message",
      role,
      model: "claude-haiku-5-5",
      content: [block],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });

const agent = {
  say: (text) => content("assistant", { type: "text", text }),
  startTool: (id, command) =>
    content("assistant", { type: "tool_use", id, name: "Bash", input: { command } }),
  finishTool: (tool_use_id, command) =>
    content("user", { type: "tool_result", tool_use_id, content: `ran ${command}` }),
  ask: (tool_use_id, command) => {
    const request_id = randomUUID();
    print({
      type: "control_request",
      request_id,
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command }, tool_use_id },
    });
    return new Promise((resolve) => answers.set(request_id, resolve));
  },
};

async function runTurn(message) {
  interrupt = new AbortController();
  const text = [message.message.content]
    .flat()
    .map((block) => block.text ?? block)
    .join("");
  emit({ type: "system", subtype: "session_state_changed", state: "running" });
  emit({
    type: "system",
    subtype: "init",
    cwd: process.cwd(),
    tools: ["Bash"],
    mcp_servers: [],
    model: "claude-haiku-5-5",
    permissionMode: "default",
    slash_commands: [],
  });
  print({ ...message, session_id, isReplay: true });
  const finished = await runSteps(parsePrompt(text), agent, interrupt.signal);
  total_cost_usd += 1;
  emit({
    type: "result",
    subtype: finished ? "success" : "error_during_execution",
    is_error: !finished,
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    result: "",
    total_cost_usd,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  });
  emit({ type: "system", subtype: "session_state_changed", state: "idle" });
}

if (process.argv.includes("--version")) {
  console.log("2.1.358 (Claude Code)");
  process.exit(0);
}

await readMessages((message) => {
  if (message.type === "user") turn = turn.then(() => runTurn(message));
  if (message.type === "control_response") {
    const { request_id, response } = message.response;
    answers.get(request_id)?.(response?.behavior === "allow");
  }
  if (message.type === "control_request") {
    if (message.request.subtype === "interrupt") interrupt.abort();
    print({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response: { commands: [], agents: [], models: [], account: {} },
      },
    });
  }
});
