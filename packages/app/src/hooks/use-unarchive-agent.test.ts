import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliverUnarchiveError } from "@/components/archived-agent-callout";
import { isAgentUnarchiving, unarchiveAgent } from "@/hooks/use-unarchive-agent";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";

describe("useUnarchiveAgent", () => {
  beforeEach(() => {
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts(["server-1", "server-2"]);
  });

  afterEach(() => {
    seedSessionHosts([]);
  });

  it("ignores blank server or agent ids", async () => {
    expect(isAgentUnarchiving({ serverId: " ", agentId: "agent-a" })).toBe(false);
    expect(isAgentUnarchiving({ serverId: "server-1", agentId: "" })).toBe(false);
    expect(await unarchiveAgent({ serverId: " ", agentId: "agent-a" })).toBe(false);
    expect(await unarchiveAgent({ serverId: "server-1", agentId: "" })).toBe(false);
  });

  it("clears pending unarchive state when the host is removed", () => {
    const runtime = getHostRuntimeStore();
    runtime.setAgentArchiveDesired("server-1", "agent-1", "active");
    runtime.setAgentArchiveDesired("server-2", "agent-1", "active");

    expect(isAgentUnarchiving({ serverId: "server-1", agentId: "agent-1" })).toBe(true);
    expect(isAgentUnarchiving({ serverId: "server-2", agentId: "agent-1" })).toBe(true);

    seedSessionHosts(["server-2"]);

    expect(isAgentUnarchiving({ serverId: "server-1", agentId: "agent-1" })).toBe(false);
    expect(isAgentUnarchiving({ serverId: "server-2", agentId: "agent-1" })).toBe(true);
  });
});

describe("deliverUnarchiveError", () => {
  it("shows an inline error when still mounted on the same agent and falls back to toast otherwise", () => {
    const inlineErrors: Array<{ targetKey: string; message: string }> = [];
    const toastErrors: string[] = [];

    deliverUnarchiveError({
      error: new Error("Failed to resume"),
      attemptKey: "srv:agent-1",
      isMounted: true,
      currentTargetKey: "srv:agent-1",
      onInlineError: (state) => inlineErrors.push(state),
      onToastError: (message) => toastErrors.push(message),
    });
    expect(inlineErrors).toEqual([{ targetKey: "srv:agent-1", message: "Failed to resume" }]);
    expect(toastErrors).toEqual([]);

    deliverUnarchiveError({
      error: new Error("Unmounted failure"),
      attemptKey: "srv:agent-1",
      isMounted: false,
      currentTargetKey: "srv:agent-1",
      onInlineError: (state) => inlineErrors.push(state),
      onToastError: (message) => toastErrors.push(message),
    });
    deliverUnarchiveError({
      error: new Error("Switched agent failure"),
      attemptKey: "srv:agent-1",
      isMounted: true,
      currentTargetKey: "srv:agent-2",
      onInlineError: (state) => inlineErrors.push(state),
      onToastError: (message) => toastErrors.push(message),
    });
    expect(toastErrors).toEqual(["Unmounted failure", "Switched agent failure"]);
  });
});
