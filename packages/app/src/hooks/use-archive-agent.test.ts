import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionHosts } from "@/test/seed-session";
import { isAgentArchiving, selectPendingArchiveAgentIds, toArchiveKey } from "./use-archive-agent";

describe("useArchiveAgent", () => {
  afterEach(() => seedSessionHosts([]));
  beforeEach(() => {
    useSessionStore.setState((state) => ({ ...state, sessions: {} }));
    seedSessionHosts(["server-a"]);
  });

  it("tracks pending archive state through HostRuntimeStore", () => {
    const runtime = getHostRuntimeStore();

    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(false);

    runtime.setAgentArchiveDesired("server-a", "agent-1", "archived");

    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(true);
    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-2",
      }),
    ).toBe(false);

    runtime.setAgentArchiveDesired("server-a", "agent-1", "active", { immediate: true });

    expect(
      isAgentArchiving({
        serverId: "server-a",
        agentId: "agent-1",
      }),
    ).toBe(false);
  });

  it("selects pending archive ids for a single server", () => {
    const pendingIds = selectPendingArchiveAgentIds(
      new Set(["server-a:agent-1", "server-a:agent-2", "server-b:agent-3"]),
      "server-a",
    );

    expect(Array.from(pendingIds)).toEqual(["agent-1", "agent-2"]);
  });

  it("formats archive keys cleanly and ignores empty segments", () => {
    expect(toArchiveKey({ serverId: "srv", agentId: "a1" })).toBe("srv:a1");
    expect(toArchiveKey({ serverId: " ", agentId: "a1" })).toBe("");
    expect(toArchiveKey({ serverId: "srv", agentId: "" })).toBe("");
  });
});
