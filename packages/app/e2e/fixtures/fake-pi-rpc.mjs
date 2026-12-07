import readline from "node:readline";

const lines = readline.createInterface({ input: process.stdin });
const reportsContextUsage = process.argv.includes("--context-compaction");
const estimatesOnCompaction = process.argv.includes("--context-compaction-estimate");
let contextTokens = 0;
let compacted = false;

function emit(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

for await (const line of lines) {
  const command = JSON.parse(line);
  let data = {};
  if (command.type === "get_available_models") {
    if (process.argv.includes("--stall-model-discovery")) continue;
    data = {
      models: [
        {
          provider: "e2e",
          id: "pi-profile-model",
          name: "Pi profile model",
        },
      ],
    };
  } else if (command.type === "get_state") {
    data = {
      sessionId: "e2e-pi-session",
      thinkingLevel: "medium",
      isStreaming: false,
      isCompacting: false,
      messageCount: 0,
      pendingMessageCount: 0,
    };
  } else if (reportsContextUsage) {
    if (command.type === "prompt") {
      contextTokens = compacted ? 18_000 : 80_000;
      data = { agentInvoked: false };
    } else if (command.type === "get_session_stats") {
      data = { contextUsage: { tokens: contextTokens, contextWindow: 200_000 } };
    } else if (command.type === "compact") {
      emit({ type: "compaction_start", reason: "manual" });
      compacted = true;
      contextTokens = estimatesOnCompaction ? null : 20_000;
      if (estimatesOnCompaction) data = { estimatedTokensAfter: 20_000 };
      emit({ type: "compaction_end", reason: "manual" });
    }
  }

  emit({ id: command.id, type: "response", command: command.type, success: true, data });
}
