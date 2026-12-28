// The Agent Client Protocol for `steps.mjs`. "no-load" as the first argument makes it advertise
// no way to reopen a session.
import { randomUUID } from "node:crypto";
import { parsePrompt, print, readMessages, runSteps } from "./steps.mjs";

const agentCapabilities = process.argv[2] === "no-load" ? {} : { loadSession: true };
const send = (message) => print({ jsonrpc: "2.0", ...message });
const answers = new Map();
let interrupt = new AbortController();

function request(method, params) {
  const id = randomUUID();
  send({ id, method, params });
  return new Promise((resolve) => answers.set(id, resolve));
}

function agentFor(sessionId) {
  const update = (value) =>
    send({ method: "session/update", params: { sessionId, update: value } });
  return {
    say: (text) =>
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${text}\n` },
      }),
    startTool: (toolCallId, command) =>
      update({
        sessionUpdate: "tool_call",
        toolCallId,
        title: command,
        kind: "execute",
        status: "in_progress",
        rawInput: { command },
      }),
    finishTool: (toolCallId, command) =>
      update({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: `ran ${command}` } }],
      }),
    endReply: () => update({ sessionUpdate: "usage_update", used: 1, size: 100 }),
    ask: async (toolCallId, command) => {
      const { outcome } = await request("session/request_permission", {
        sessionId,
        toolCall: { toolCallId, title: command, kind: "execute", rawInput: { command } },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      return outcome.optionId === "allow";
    },
    runInTerminal: async (command) => {
      const { terminalId } = await request("terminal/create", { sessionId, command });
      const terminal = { sessionId, terminalId };
      const { exitCode } = await request("terminal/wait_for_exit", terminal);
      const { output } = await request("terminal/output", terminal);
      await request("terminal/release", terminal);
      return `${output}exit ${exitCode}`;
    },
  };
}

async function prompt(id, params) {
  interrupt = new AbortController();
  const text = params.prompt.map((block) => block.text ?? "").join("");
  const finished = await runSteps(parsePrompt(text), agentFor(params.sessionId), interrupt.signal);
  send({ id, result: { stopReason: finished ? "end_turn" : "cancelled" } });
}

await readMessages(({ id, method, params, result }) => {
  if (method === undefined) {
    answers.get(id)?.(result);
    return;
  }
  if (method === "session/cancel") interrupt.abort();
  if (id === undefined) return;
  if (method === "session/prompt") {
    void prompt(id, params);
    return;
  }
  const results = {
    initialize: { protocolVersion: 1, agentCapabilities, authMethods: [] },
    "session/new": { sessionId: randomUUID() },
  };
  send({ id, result: results[method] ?? {} });
});
