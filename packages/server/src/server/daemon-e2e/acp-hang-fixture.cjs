// Local ACP peer that accepts a prompt and answers it as cancelled only after session/cancel.
const readline = require("node:readline");
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
let pendingPrompt = null;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "session/cancel") {
    if (pendingPrompt !== null) send({ id: pendingPrompt, result: { stopReason: "cancelled" } });
    pendingPrompt = null;
    return;
  }
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          authMethods: [],
        },
      });
      return;
    case "session/new":
      send({ id, result: { sessionId: "acp-hang-session" } });
      return;
    case "session/prompt":
      pendingPrompt = id;
      return;
    default:
      send({ id, result: {} });
  }
});
