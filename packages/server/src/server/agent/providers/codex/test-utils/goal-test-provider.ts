import { expect, vi } from "vitest";
import type { Logger } from "pino";
import { CodexAppServerAgentClient } from "../../codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./fake-app-server.js";

export function createGoalTestProvider(logger: Logger) {
  const appServer = createFakeCodexAppServer({
    "thread/loaded/list": () => ({ data: ["thread-1"] }),
    "thread/goal/set": () => ({}),
    "thread/goal/clear": () => ({}),
  });
  const client = new CodexAppServerAgentClient(
    logger,
    {
      command: {
        mode: "replace",
        argv: [process.execPath, "-e", "console.log('codex-cli 0.162.1')", "--"],
      },
    },
    {
      appServerProcess: {
        resolvePrefix: async () => ({ command: "codex", args: [] }),
        spawn: () => appServer.child,
      },
    },
  );
  async function waitForGoalMutations(count: number) {
    const mutations = () =>
      appServer
        .requests()
        .filter((request) => String(request.method).startsWith("thread/goal/"))
        .map(({ method, params }) => ({ method, params }));
    await vi.waitFor(() => expect(mutations()).toHaveLength(count), { timeout: 8000 });
    return mutations();
  }
  return { client, waitForGoalMutations };
}
