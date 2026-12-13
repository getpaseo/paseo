import { describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { asInternals } from "../../test-utils/class-mocks.js";
import type { AgentSession, AgentStreamEvent } from "../agent-sdk-types.js";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";

function failedTurns(events: AgentStreamEvent[]) {
  return events.filter(
    (event): event is Extract<AgentStreamEvent, { type: "turn_failed" }> =>
      event.type === "turn_failed",
  );
}

describe("Codex turn/completed failure", () => {
  test.each([
    { info: { httpConnectionFailed: { httpStatusCode: 503 } }, code: "httpConnectionFailed" },
    { info: "serverOverloaded", code: "serverOverloaded" },
    { info: null, code: undefined },
    { info: {}, code: undefined },
    { info: { one: 1, two: 2 }, code: undefined },
  ])("forwards just the variant name from $info", async ({ info, code }) => {
    const session = new CodexAppServerAgentSession(
      { provider: "codex", cwd: "/tmp/codex-error-code-test", modeId: "auto", model: "gpt-5.4" },
      null,
      createTestLogger(),
      () => {
        throw new Error("Test session cannot spawn Codex app-server");
      },
      {},
      false,
      false,
      false,
    ) as AgentSession & Record<string, unknown>;
    session.connectionState = "connected";
    session.currentThreadId = "test-thread";
    session.activeForegroundTurnId = "test-turn";
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await asInternals<{ handleNotification: (method: string, params: unknown) => Promise<void> }>(
      session,
    ).handleNotification("turn/completed", {
      threadId: "test-thread",
      turn: {
        status: "failed",
        error: { message: "Request failed.", codexErrorInfo: info },
      },
    });

    const failures = failedTurns(events);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toBe("Request failed.");
    expect(failures[0]?.code).toBe(code);
  });
});
