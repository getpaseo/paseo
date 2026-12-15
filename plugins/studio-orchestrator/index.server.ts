import type { PluginServerContext } from "@getpaseo/plugin/server";
import { StudioOrchestrator, toolsForOpen } from "./server/orchestrator.js";
import { StudioTaskStore } from "./server/task-store.js";

export default function contribute(server: PluginServerContext) {
  const orchestrator = new StudioOrchestrator({
    store: new StudioTaskStore(),
    notifications: server.notifications,
  });

  const stopOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    orchestrator.bindPaseo(paseo);
    return {
      ...request,
      tools: toolsForOpen(orchestrator, request),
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
