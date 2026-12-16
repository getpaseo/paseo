// Local ACP peer that echoes each prompt. It appends its pid to the file named by
// its first argument, so a test can find and kill the running process. A second
// argument of "no-load" makes it advertise no way to reopen a session.
// "saves-after-turn" makes it behave like Cursor: a session is saved only when a
// turn completes, session/load of an unsaved session fails with Cursor's error, and
// a prompt starting with "hang" never completes and ignores session/cancel.
const fs = require("node:fs");
const readline = require("node:readline");

const pidFile = process.argv[2];
const mode = process.argv[3];
fs.appendFileSync(pidFile, `${process.pid}\n`);
const agentCapabilities = mode === "no-load" ? {} : { loadSession: true };
const savedFile = `${pidFile}.saved`;
const isSaved = (sessionId) =>
  fs.existsSync(savedFile) && fs.readFileSync(savedFile, "utf8").split("\n").includes(sessionId);
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  switch (method) {
    case "initialize":
      send({
        id,
        result: { protocolVersion: 1, agentCapabilities, authMethods: [] },
      });
      return;
    case "session/new":
      send({
        id,
        result: {
          sessionId:
            mode === "saves-after-turn" ? `acp-echo-session-${process.pid}` : "acp-echo-session",
        },
      });
      return;
    case "session/load":
      if (mode === "saves-after-turn" && !isSaved(params.sessionId)) {
        send({
          id,
          error: {
            code: -32602,
            message: "Invalid params",
            data: { message: `Session "${params.sessionId}" not found` },
          },
        });
        return;
      }
      send({ id, result: {} });
      return;
    case "session/prompt": {
      const text = params.prompt.map((block) => block.text ?? "").join("");
      if (mode === "saves-after-turn" && text.startsWith("hang")) return;
      send({
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `echo: ${text}` },
          },
        },
      });
      if (mode === "saves-after-turn") fs.appendFileSync(savedFile, `${params.sessionId}\n`);
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }
    default:
      send({ id, result: {} });
  }
});
