import { describe, expect, test } from "vitest";
import { registerBrowserAutomationIpc } from "./register.js";

describe("browser automation IPC registration", () => {
  test("rejects missing or invalid execution context before dispatching commands", async () => {
    let handler: ((event: unknown, ...args: unknown[]) => unknown) | null = null;
    registerBrowserAutomationIpc({
      ipc: {
        handle: (channel, listener) => {
          if (channel === "paseo:browser:execute-automation-command") {
            handler = listener;
          }
        },
      },
    });
    if (!handler) throw new Error("handler not registered");
    const host = { id: 99, once: () => {} };
    const request = {
      type: "browser.automation.execute.request",
      requestId: "req-ipc-ctx",
      workspaceId: "ws-1",
      command: { command: "list_tabs", args: {} },
    };

    for (const invalidContext of [
      undefined,
      null,
      {},
      { serverId: "", uploadRoot: null },
      { serverId: "   ", uploadRoot: null },
      { serverId: "server-a" },
      { serverId: "server-a", uploadRoot: "" },
    ]) {
      const response = await handler({ sender: host }, request, invalidContext);
      expect(response).toEqual({
        requestId: "req-ipc-ctx",
        ok: false,
        error: {
          code: "browser_unsupported",
          message: expect.stringMatching(/context/i),
          retryable: false,
        },
      });
    }
  });
});
