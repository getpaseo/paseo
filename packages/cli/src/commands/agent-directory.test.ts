import { expect, it, vi } from "vitest";
import { runStopCommand } from "./agent/stop.js";
import { runLsCommand } from "./worktree/ls.js";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };
const outside = {
  id: "outside-agent",
  cwd: "/repo/other",
  status: "running",
  updatedAt: "2026-01-01",
};
const target = {
  id: "worktree-agent",
  cwd: "/repo/topic",
  status: "running",
  updatedAt: "2026-01-02",
};
const recent = { ...outside, id: "updated-agent", updatedAt: "2026-01-03" };
const cancelAgent = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined);

vi.mock("../utils/client.js", () => ({
  connectToDaemon: async () => ({
    fetchAgents: async ({ page }: { page?: { cursor?: string } }) =>
      page?.cursor === "next"
        ? { entries: [{ agent: target }, { agent: recent }], pageInfo: { nextCursor: null } }
        : { entries: [{ agent: outside }], pageInfo: { nextCursor: "next" } },
    fetchAgent: async () => ({ agent: { ...target, status: "idle" } }),
    getPaseoWorktreeList: async () => ({
      worktrees: [
        { worktreePath: target.cwd, branchName: "topic" },
        { worktreePath: outside.cwd, branchName: "other" },
      ],
    }),
    cancelAgent,
    close: async () => {},
  }),
}));

it.each([
  { options: { all: true }, ids: [outside.id, target.id, recent.id] },
  { options: { cwd: target.cwd }, ids: [target.id] },
])("stops matching running agents across pages for $options", async ({ options, ids }) => {
  cancelAgent.mockClear();
  const result = await runStopCommand(undefined, { daemonTarget, ...options }, {} as never);

  expect(result.data).toEqual({ stoppedCount: ids.length, agentIds: ids });
  expect(cancelAgent.mock.calls.flat()).toEqual(ids);
});

it("leaves an idle agent alone when addressed by ID", async () => {
  cancelAgent.mockClear();
  const result = await runStopCommand(target.id, { daemonTarget }, {} as never);
  expect(result.data).toEqual({ stoppedCount: 0, agentIds: [] });
  expect(cancelAgent).not.toHaveBeenCalled();
});

it("finds agents on later pages and preserves the existing choice for a shared worktree", async () => {
  const result = await runLsCommand({ daemonTarget, cwd: "/repo" }, {} as never);
  expect(result.data).toMatchObject([
    { branch: "topic", agent: target.id.slice(0, 7) },
    { branch: "other", agent: outside.id.slice(0, 7) },
  ]);
});
