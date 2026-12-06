// Local ACP peer that keeps each session's conversation in a JSON file (first argument) and
// replays it on session/load, as providers that own their history do. Each process appends its
// pid to the file named by the second argument, so a test can tell whether one is still running.
const fs = require("node:fs");
const readline = require("node:readline");

const [storePath, pidPath] = process.argv.slice(2);
fs.appendFileSync(pidPath, `${process.pid}\n`);
const read = () => (fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, "utf8")) : {});
const write = (store) => fs.writeFileSync(storePath, JSON.stringify(store));
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionId, sessionUpdate, text) =>
  send({
    method: "session/update",
    params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } },
  });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      send({
        id,
        result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] },
      });
      return;
    case "session/new": {
      const sessionId = `history-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const store = read();
      store[sessionId] = [];
      write(store);
      send({ id, result: { sessionId } });
      return;
    }
    case "session/load": {
      for (const turn of read()[params.sessionId] ?? []) {
        update(params.sessionId, "user_message_chunk", turn.prompt);
        update(params.sessionId, "agent_message_chunk", turn.reply);
      }
      send({ id, result: {} });
      return;
    }
    case "session/prompt": {
      const prompt = params.prompt.map((block) => block.text ?? "").join("");
      const reply = `noted: ${prompt}`;
      const store = read();
      (store[params.sessionId] ??= []).push({ prompt, reply });
      write(store);
      update(params.sessionId, "agent_message_chunk", reply);
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    default:
      send({ id, result: {} });
  }
});
