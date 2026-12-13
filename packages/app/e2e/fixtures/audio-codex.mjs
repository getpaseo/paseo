import readline from "node:readline";
import path from "node:path";
import { randomUUID } from "node:crypto";

// One model hears audio and one does not, the way Codex model/list reports them.
const models = [
  {
    id: "gpt-audio-test",
    displayName: "GPT Audio Test",
    isDefault: true,
    inputModalities: ["text", "image", "audio"],
  },
  { id: "gpt-text-test", displayName: "GPT Text Test", inputModalities: ["text", "image"] },
].map((model) =>
  Object.assign(model, {
    model: model.id,
    defaultReasoningEffort: "low",
    supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
  }),
);

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

// The reply names each localAudio file the turn received, so a test sees what Codex was sent.
function replyFor(input) {
  const audio = (input ?? []).filter((item) => item.type === "localAudio");
  if (audio.length === 0) return "Heard no audio.";
  return `Heard audio: ${audio.map((item) => path.extname(item.path)).join(", ")}`;
}

function respond(method, params) {
  switch (method) {
    case "initialize":
      return { userAgent: "codex/0.177.4" };
    case "model/list":
      return { data: models };
    case "config/read":
      return { config: { model: models[0].id, model_reasoning_effort: "low" } };
    case "collaborationMode/list":
    case "skills/list":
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
      const text = replyFor(params.input);
      setTimeout(() => {
        send({
          method: "turn/started",
          params: { threadId: params.threadId, turn: { id: turnId } },
        });
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId,
            item: { id: randomUUID(), type: "agentMessage", text },
          },
        });
        send({
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
        });
      }, 50);
      return { turn: { id: turnId } };
    }
    default:
      throw new Error(`Unsupported Codex fixture request: ${method}`);
  }
}

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.177.4");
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
