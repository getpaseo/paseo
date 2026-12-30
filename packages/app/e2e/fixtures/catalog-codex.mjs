import readline from "node:readline";
import { randomUUID } from "node:crypto";

const fast = { id: "priority", name: "Fast", description: "Faster processing, increased usage" };
const ultra = {
  id: "ultrafast",
  name: "Ultrafast",
  description: "Lowest latency, increased usage",
};
const models = [
  { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", isDefault: true, serviceTiers: [fast, ultra] },
  { id: "gpt-6-sol", displayName: "GPT-6 Sol", serviceTiers: [fast] },
].map((model) =>
  Object.assign(model, {
    model: model.id,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
  }),
);

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function promptTextFromInput(params) {
  if (Array.isArray(params.input)) {
    return params.input.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
  }
  return typeof params.prompt === "string" ? params.prompt : "";
}

function emitCommand(threadId, command, output) {
  const callId = randomUUID();
  send({
    method: "codex/event/exec_command_begin",
    params: {
      threadId,
      msg: { type: "exec_command_begin", call_id: callId, command: ["sh", "-c", command] },
    },
  });
  send({
    method: "codex/event/exec_command_end",
    params: {
      threadId,
      msg: {
        type: "exec_command_end",
        call_id: callId,
        command: ["sh", "-c", command],
        aggregated_output: output,
        exit_code: 0,
        success: true,
      },
    },
  });
}

function emitAgentMessage(threadId, turnId, text) {
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { id: randomUUID(), type: "agentMessage", text },
    },
  });
}

function emitReasoning(threadId, turnId, text) {
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { id: randomUUID(), type: "reasoning", summary: [text] },
    },
  });
}

const heldTurns = new Map();

function respond(method, params) {
  switch (method) {
    case "initialize":
      return { userAgent: "codex/0.159.0" };
    case "model/list":
      return { data: models };
    case "config/read":
      return { config: { model: models[0].id, model_reasoning_effort: "medium" } };
    case "collaborationMode/list":
      return { data: [] };
    case "skills/list":
      return { data: [] };
    case "thread/list":
    case "thread/loaded/list":
      return { data: [] };
    case "thread/start":
      return { thread: { id: randomUUID() }, model: params.model };
    case "thread/resume":
      return { thread: { id: params.threadId } };
    case "thread/read":
      return { thread: { id: params.threadId, turns: [] } };
    case "turn/start": {
      const turnId = randomUUID();
      const prompt = promptTextFromInput(params);
      if (prompt.includes("[e2e:steered-addendum]")) {
        heldTurns.set(params.threadId, turnId);
        setTimeout(() => {
          send({
            method: "turn/started",
            params: { threadId: params.threadId, turn: { id: turnId } },
          });
          emitCommand(params.threadId, "cat docs/workflow.md", "workflow v2 verified");
          emitCommand(params.threadId, "git status -s", "clean");
        }, 30);
        return { turn: { id: turnId } };
      }
      if (prompt.includes("[e2e:thinking-with-tools]")) {
        setTimeout(() => {
          send({
            method: "turn/started",
            params: { threadId: params.threadId, turn: { id: turnId } },
          });
          emitReasoning(
            params.threadId,
            turnId,
            "Need to find the scroll container, the layout effect that watches for new messages, and any gesture handler that might fight with programmatic scrolling.",
          );
          emitCommand(
            params.threadId,
            "cat packages/app/src/components/conversation-list.tsx",
            "export function ConversationList() {}",
          );
          emitCommand(
            params.threadId,
            "node scripts/simulate-stream-burst.mjs",
            "[burst] tick 1 userIsAtBottom=true\n[burst] done",
          );
          emitAgentMessage(
            params.threadId,
            turnId,
            "Updated the scroll container threshold so manual drags are not overridden.",
          );
          send({
            method: "turn/completed",
            params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
          });
        }, 30);
        return { turn: { id: turnId } };
      }
      if (prompt.includes("[e2e:multi-stretch]")) {
        setTimeout(() => {
          send({
            method: "turn/started",
            params: { threadId: params.threadId, turn: { id: turnId } },
          });
          emitCommand(params.threadId, "git log -n 3", "commit abc123");
          emitAgentMessage(params.threadId, turnId, "Checking the workspace config first.");
          emitCommand(params.threadId, "cat package.json", '{"name":"demo"}');
          emitAgentMessage(
            params.threadId,
            turnId,
            "## Root Cause Analysis\n\n" +
              "Confirmed the collapse root cause and documented the remediation across every consumer. ".repeat(
                6,
              ),
          );
          emitCommand(params.threadId, "echo plan-updated > plan.txt", "plan-updated");
          emitAgentMessage(
            params.threadId,
            turnId,
            "The plan file now records the work list above.",
          );
          send({
            method: "turn/completed",
            params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
          });
        }, 30);
        return { turn: { id: turnId } };
      }
      setTimeout(() => {
        send({
          method: "turn/started",
          params: { threadId: params.threadId, turn: { id: turnId } },
        });
        emitAgentMessage(params.threadId, turnId, "Ready to work on this project.");
        send({
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
        });
      }, 50);
      return { turn: { id: turnId } };
    }
    case "turn/steer": {
      const heldTurnId = heldTurns.get(params.threadId);
      if (!heldTurnId) {
        throw new Error(`No held turn to steer for thread ${params.threadId}`);
      }
      if (params.expectedTurnId !== undefined && params.expectedTurnId !== heldTurnId) {
        throw new Error(
          `Expected turn ${params.expectedTurnId} does not match held turn ${heldTurnId}`,
        );
      }
      heldTurns.delete(params.threadId);
      setTimeout(() => {
        emitAgentMessage(
          params.threadId,
          heldTurnId,
          "## Workflow Audit\n\n" +
            "Verified every workflow template and runtime blocker across the hub. ".repeat(8),
        );
        emitAgentMessage(
          params.threadId,
          heldTurnId,
          "*(Settlement notification arrived — matches the summary reported above; waiting on your call.)*",
        );
        send({
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: heldTurnId, status: "completed" } },
        });
      }, 30);
      return { turn: { id: heldTurnId } };
    }
    default:
      throw new Error(`Unsupported Codex fixture request: ${method}`);
  }
}

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.159.0");
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    try {
      send({ id: request.id, result: respond(request.method, request.params ?? {}) });
    } catch (error) {
      send({ id: request.id, error: { code: -32601, message: error.message } });
    }
  });
}
