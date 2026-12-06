import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { OpenCodeAgentClient } from "./opencode-agent.js";
import {
  TestOpenCodeClient,
  TestOpenCodeHarness,
} from "./opencode/test-utils/test-opencode-harness.js";

function openCode() {
  const runtime = new TestOpenCodeHarness();
  const openCodeClient = new TestOpenCodeClient();
  openCodeClient.appAgentsResponse = { data: [] };
  openCodeClient.providerListResponse = { data: { connected: [], all: [] } };
  runtime.enqueueClient(openCodeClient);
  const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
    serverManager: runtime,
    createClient: runtime.createClient,
  });
  return { client, calls: openCodeClient.calls };
}

const handle = { provider: "opencode", sessionId: "session-1" };
// Authored permission rules, which a resume that will run applies to the session.
const config = { cwd: "/tmp/project", providerOptions: { permission: "allow" } };

describe("OpenCodeAgentClient history resume", () => {
  test("an interactive resume applies its rules and aborts the session on close", async () => {
    const { client, calls } = openCode();
    const session = await client.resumeSession(handle, config);
    await session.close();
    expect(calls.sessionUpdate).toHaveLength(1);
    expect(calls.sessionAbort).toHaveLength(1);
  });

  test("a history resume reads the session without changing or interrupting it", async () => {
    const { client, calls } = openCode();
    const session = await client.resumeSession(handle, config, undefined, { purpose: "history" });
    await session.close();
    // Aborting would stop a turn the session runs elsewhere, such as in the OpenCode TUI.
    expect(calls.sessionUpdate).toEqual([]);
    expect(calls.sessionAbort).toEqual([]);
  });
});
