import { Command } from "commander";
import { expect, it, vi } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentLookupClient } from "../utils/agent-directory.js";
import { runDeleteCommand } from "./agent/delete.js";
import { stopAgents } from "./agent/stop.js";
import { listWorktrees } from "./worktree/ls.js";

import type { DaemonClientCore } from "@getpaseo/client/node/lean";
import { listAcrossHosts } from "../utils/list-hosts.js";
import { render } from "../output/render.js";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };
function directory() {
  const cancelled: string[] = [];
  const defaults = {
    provider: "codex",
    title: null,
    archivedAt: null,
    updatedAt: "2026-01-01",
    model: null,
    lastUserMessageAt: null,
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,

    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
  } satisfies Partial<AgentSnapshotPayload>;
  const agents: AgentSnapshotPayload[] = [
    { ...defaults, createdAt: "2025-12-05", id: "outside", cwd: "/other", status: "running" },
    { ...defaults, createdAt: "2025-12-04", id: "z-agent", cwd: "/topic", status: "running" },
    { ...defaults, createdAt: "2025-12-03", id: "a-agent", cwd: "/topic", status: "idle" },
    {
      ...defaults,
      createdAt: "2025-12-02",
      id: "updated",
      cwd: "/other",
      status: "running",
      updatedAt: "2026-01-03",
    },
    {
      ...defaults,
      createdAt: "2025-12-01T12:00Z",
      id: "alpha",
      cwd: "/old",
      status: "running",
      updatedAt: "2026-01-03",
    },
    {
      ...defaults,
      createdAt: "2025-12-01",
      id: "archive",
      cwd: "/old",
      status: "closed",
      archivedAt: "2026-01-02",
    },
  ];
  const lookup: AgentLookupClient = {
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
  return {
    cancelled,
    connect: async () => ({
      ...lookup,
      async close() {},
      async cancelAgent(id: string) {
        cancelled.push(id);
      },
      async getPaseoWorktreeList() {
        return {
          worktrees: ["topic", "other", "old"].map((branchName) => ({
            branchName,
            worktreePath: "/" + branchName,
          })),
        };
      },
    }),
  };
}
it.each([
  { options: { all: true }, ids: ["alpha", "updated", "outside", "z-agent"] },
  { options: { cwd: "/topic" }, ids: ["z-agent"] },
])("interrupts running agents across pages for $options", async ({ options, ids }) => {
  const { connect, cancelled } = directory();
  const result = await stopAgents(undefined, { daemonTarget, ...options }, connect);
  expect(cancelled).toEqual(ids);
  expect(result.data).toEqual({ stoppedCount: ids.length, agentIds: ids });
});
it("needs an agent ID, --all or --cwd to stop or delete", async () => {
  const missing = { code: "MISSING_ARGUMENT" };
  await expect(stopAgents(undefined, { daemonTarget }, directory().connect)).rejects.toMatchObject(
    missing,
  );
  await expect(runDeleteCommand(undefined, { daemonTarget }, new Command())).rejects.toMatchObject(
    missing,
  );
});
it("leaves an idle agent alone by ID", async () => {
  const { connect, cancelled } = directory();
  const result = await stopAgents("a-agent", { daemonTarget }, connect);
  expect(cancelled).toEqual([]);
  expect(result.data).toEqual({ stoppedCount: 0, agentIds: [] });
});
it("lists archived agents and preserves update and ID order on shared paths", async () => {
  const result = await listWorktrees({ daemonTarget, cwd: "/repo" }, directory().connect);
  expect(result.data).toMatchObject([
    { branch: "topic", agent: "z-agent" },
    { branch: "other", agent: "outside" },
    { branch: "old", agent: "archive" },
  ]);
});

it("releases routes before starting more reads and keeps duplicate ids distinct across hosts", async () => {
  const hosts = Array.from({ length: 80 }, (_, i) => ({
    serverId: "server-" + i,
    status: "online",
  }));
  const close = vi.fn();
  const origin = {
    listHosts: async () => ({
      self: { serverId: "local" },
      hosts: [...hosts, { serverId: "offline", status: "offline" }],
    }),
    close,
  } as unknown as DaemonClientCore;
  let open = 0;
  let peak = 0;
  const warn = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const result = await listAcrossHosts(
      { daemonTarget },
      async () => ({
        type: "list",
        data: [{ id: "same" }],
        schema: { idField: "id", columns: [] },
      }),
      async () => origin,
      (_, serverId) =>
        ({
          async connect() {
            peak = Math.max(peak, ++open);
            if (serverId === "server-0") throw new Error("private failure");
          },
          getLastServerInfoMessage: () => ({
            serverId: serverId === "server-1" ? "wrong" : serverId,
          }),
          async close() {
            await Promise.resolve();
            open--;
          },
        }) as unknown as DaemonClientCore,
    );
    expect(peak).toBeLessThanOrEqual(16);
    expect(open).toBe(0);
    expect(close).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith('Unavailable hosts: ["offline","server-0","server-1"]\n');
    expect(render(result, { quiet: true }).split("\n")).toEqual([
      "local:same",
      ...hosts.slice(2).map((h) => h.serverId + ":same"),
    ]);
    expect(JSON.parse(render(result, { format: "json" }))[1]).toEqual({
      serverId: "server-2",
      id: "same",
    });
  } finally {
    warn.mockRestore();
  }
});
