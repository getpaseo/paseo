// The Codex app-server protocol for `steps.mjs`.
import { randomUUID } from "node:crypto";
import { parsePrompt, print, readMessages, runSteps } from "./steps.mjs";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.160.0");
  process.exit(0);
}

const threadId = randomUUID();
const notify = (method, params) => print({ method, params: { threadId, ...params } });
const answers = new Map();
let nextRequestId = 0;
let interrupt = new AbortController();
let initialized = false;

function agentFor(turnId) {
  const item = (state, value) => notify(`item/${state}`, { turnId, item: value });
  const command = (id, value, rest) => ({
    type: "commandExecution",
    id,
    command: value,
    cwd: process.cwd(),
    ...rest,
  });
  return {
    say: (text) => {
      const id = randomUUID();
      item("started", { type: "agentMessage", id, text: "" });
      item("completed", { type: "agentMessage", id, text });
    },
    startTool: (id, value) =>
      item("started", command(`${turnId}-${id}`, value, { status: "inProgress" })),
    finishTool: (id, value) =>
      item(
        "completed",
        command(`${turnId}-${id}`, value, {
          status: "completed",
          aggregatedOutput: `ran ${value}`,
          exitCode: 0,
        }),
      ),
    ask: (itemId, value) => {
      const id = nextRequestId++;
      print({
        id,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId, command: value, cwd: process.cwd() },
      });
      return new Promise((resolve) => answers.set(id, resolve));
    },
  };
}

async function runTurn(id, { input }) {
  const turnId = randomUUID();
  interrupt = new AbortController();
  print({ id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null } } });
  notify("turn/started", { turn: { id: turnId, status: "inProgress", items: [], error: null } });
  const text = input.map((block) => block.text ?? "").join("");
  const message = { type: "userMessage", id: randomUUID(), content: input };
  notify("item/started", { turnId, item: message });
  notify("item/completed", { turnId, item: message });
  const finished = await runSteps(parsePrompt(text), agentFor(turnId), interrupt.signal);
  const status = finished ? "completed" : "interrupted";
  notify("turn/completed", { turn: { id: turnId, status, items: [], error: null } });
}

function reply(method) {
  if (method === "initialize") {
    // Codex refuses a second handshake on one process.
    if (initialized) return { error: { code: -32600, message: "Already initialized" } };
    initialized = true;
    return { result: { userAgent: "codex_cli_rs/0.160.0 (Linux)" } };
  }
  const thread = { id: threadId, turns: [] };
  const results = {
    "model/list": {
      data: [{ id: "gpt-5", model: "gpt-5", displayName: "GPT-5", isDefault: true }],
      nextCursor: null,
    },
    "config/read": { config: {} },
    "collaborationMode/list": { data: [] },
    "skills/list": { data: [] },
    "thread/start": { thread, sandbox: { type: "workspaceWrite" } },
    "thread/read": { thread },
    "thread/loaded/list": { data: [threadId], nextCursor: null },
    "thread/backgroundTerminals/list": { data: [], nextCursor: null },
  };
  return { result: results[method] ?? {} };
}

await readMessages(({ id, method, params, result }) => {
  if (method === undefined) {
    answers.get(id)?.(result?.decision === "accept");
    return;
  }
  if (id === undefined) return;
  if (method === "turn/start") {
    void runTurn(id, params);
    return;
  }
  if (method === "turn/interrupt") interrupt.abort();
  // One app-server serves many directories, so the thread names its own.
  if (method === "thread/start") process.chdir(params.cwd);
  print({ id, ...reply(method) });
});
