const { createInterface } = require("node:readline");
const { randomUUID } = require("node:crypto");

if (process.argv.includes("--version")) {
  process.stdout.write("2026.11.27\n");
  process.exit(0);
}

const models = [
  { modelId: "default", name: "Auto" },
  { modelId: "composer-2.5", name: "Composer 2.5" },
];

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;

  switch (method) {
    case "initialize":
      send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      break;
    case "session/new": {
      const sessionId = randomUUID();
      send({
        id,
        result: { sessionId, models: { currentModelId: "default", availableModels: models } },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "available_commands_update", availableCommands: [] },
        },
      });
      break;
    }
    case "cursor/list_available_models":
      send({
        id,
        result: {
          models: models.map(({ modelId, name }) => ({ value: modelId, name, configOptions: [] })),
        },
      });
      break;
    case "session/set_model":
      send({ id, result: {} });
      break;
    case "session/prompt":
      send({ id, result: { stopReason: "end_turn" } });
      break;
    default:
      send({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
  }
});
