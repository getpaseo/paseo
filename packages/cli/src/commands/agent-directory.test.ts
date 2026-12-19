import { expect, it } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentLookupClient } from "../utils/agent-directory.js";
import { runningAgentIds } from "./agent/stop.js";
import { worktreeAgents } from "./worktree/ls.js";

function directory(): AgentLookupClient {
  const agents = [
    { id: "outside", cwd: "/other", status: "running" },
    { id: "z-agent", cwd: "/topic", status: "running" },
    { id: "a-agent", cwd: "/topic", status: "idle" },
    { id: "updated", cwd: "/other", status: "idle", updatedAt: "2026-01-03" },
    { id: "archive", cwd: "/old", status: "closed", archivedAt: "2026-01-02" },
  ].map((agent) => Object.assign({ updatedAt: "2026-01-01" }, agent) as AgentSnapshotPayload);
  return {
    async fetchAgent({ agentId }) {
      const agent = agents.find((a) => a.id === agentId);
      return agent ? { agent } : null;
    },
    async fetchAgents({ filter, page } = {}) {
      const visible = agents.filter(
        (a) =>
          (filter?.includeArchived || !a.archivedAt) &&
          (!filter?.statuses || filter.statuses.includes(a.status)),
      );
      const offset = Number(page?.cursor ?? 0);
      return {
        entries: visible.slice(offset, offset + 1).map((agent) => ({ agent })),
        pageInfo: { nextCursor: offset + 1 < visible.length ? String(offset + 1) : null },
      };
    },
  };
}

it("selects running agents across pages and skips idle agents in scope", async () => {
  expect(await runningAgentIds(directory(), { kind: "all" })).toEqual(["outside", "z-agent"]);
  expect(await runningAgentIds(directory(), { kind: "cwd", cwd: "/topic" })).toEqual(["z-agent"]);
});

it("leaves an idle agent alone by ID", async () => {
  expect(await runningAgentIds(directory(), { kind: "id", id: "a-agent" })).toEqual([]);
});

it("includes archived agents on later pages", async () => {
  expect((await worktreeAgents(directory())).get("/old")).toBe("archive");
});

it("keeps the last ID in directory order when update times tie", async () => {
  expect((await worktreeAgents(directory())).get("/topic")).toBe("z-agent");
});

it("preserves update order on shared paths", async () => {
  expect((await worktreeAgents(directory())).get("/other")).toBe("outside");
});
