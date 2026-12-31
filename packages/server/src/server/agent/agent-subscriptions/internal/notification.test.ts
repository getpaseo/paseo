import { describe, expect, test } from "vitest";
import { formatSubscriptionNotificationBody } from "./notification.js";

describe("question permission notifications", () => {
  test("includes the response shape and provider-specific key guidance", () => {
    const body = formatSubscriptionNotificationBody({
      targetAgentId: "child",
      title: "Child",
      reason: "needs permission",
      lastAssistantMessage: null,
      permissionRequest: {
        id: "permission-1",
        provider: "claude",
        name: "AskUserQuestion",
        kind: "question",
        input: { questions: [{ question: "Which?", header: "Choice" }] },
      },
    });

    expect(body).toContain('response: { behavior: "allow", updatedInput: { answers:');
    expect(body).toContain("Use the provider-specific key shown in the request");
    expect(body).toContain('"agentId": "child"');
    expect(body).toContain('"requestId": "permission-1"');
  });

  test("omits question answer guidance for non-question permission requests", () => {
    const body = formatSubscriptionNotificationBody({
      targetAgentId: "child",
      title: "Child",
      reason: "needs permission",
      lastAssistantMessage: null,
      permissionRequest: {
        id: "permission-2",
        provider: "claude",
        name: "Bash",
        kind: "tool",
        input: { command: "ls" },
      },
    });

    expect(body).toContain("Respond with `respond_to_permission`");
    expect(body).not.toContain("updatedInput: { answers:");
  });
});
