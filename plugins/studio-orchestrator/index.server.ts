import type { PluginServerContext } from "@getpaseo/plugin/server";
import { StudioOrchestrator, toolsForOpen } from "./server/orchestrator.js";
import { studioPromptForOpen } from "./server/studio-prompt.js";
import { StudioTaskStore } from "./server/task-store.js";

export default function contribute(server: PluginServerContext) {
  const orchestrator = new StudioOrchestrator({
    store: new StudioTaskStore(),
    notifications: server.notifications,
  });

  const stopOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    orchestrator.bindPaseo(paseo);
    const prompt = request.capabilities.appendSystemPrompt ? studioPromptForOpen(request) : null;
    return {
      ...request,
      tools: toolsForOpen(orchestrator, {
        agentId: request.agentId,
        metadata: request.metadata,
        tools: request.tools,
      }),
      ...(prompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt] } : {}),
    };
  });
  const stopTurn = server.addHook("agent.turn.after", ({ agent, outcome }, { paseo }) => {
    orchestrator.bindPaseo(paseo);
    return orchestrator.onTurnAfter({ agent, outcome });
  });

  return () => {
    stopOpen();
    stopTurn();
    orchestrator.dispose();
  };
}
