import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { resolveCallerAgentId as resolveRunCallerAgentId } from "../../utils/caller-agent.js";
import {
  resolveExistingRunWorkspace,
  runRunCommand,
  waitsForFinish,
  type AgentRunOptions,
} from "./run";

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

// Answers fetchAgent the way a daemon does: an unknown id is an error.
function daemonWithAgents(...agentIds: string[]) {
  return {
    async fetchAgent({ agentId }: { agentId: string }) {
      if (!agentIds.includes(agentId)) {
        throw new Error(`Agent not found: ${agentId}`);
      }
      return { agent: { id: agentId } };
    },
  };
}

describe("run wait policy", () => {
  it("waits by default and stops waiting on --no-wait or a legacy alias", () => {
    expect(waitsForFinish({})).toBe(true);
    expect(waitsForFinish({ wait: false })).toBe(false);
    expect(waitsForFinish({ background: true })).toBe(false);
    expect(waitsForFinish({ detach: true })).toBe(false);
  });
});

describe("managed agent caller context", () => {
  it("uses a trimmed PASEO_AGENT_ID when the target daemon runs that agent", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents("parent-agent"), {
        PASEO_AGENT_ID: "  parent-agent  ",
      }),
    ).resolves.toBe("parent-agent");
  });

  it("runs without a caller when PASEO_AGENT_ID belongs to another daemon", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents("other-agent"), {
        PASEO_AGENT_ID: "parent-agent",
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["DAEMON_CONNECTION_LOST", "DAEMON_REQUEST_TIMEOUT"] as const)(
    "preserves %s instead of dropping the caller",
    async (code) => {
      const disconnectedDaemon = {
        async fetchAgent(): Promise<never> {
          throw new DaemonConnectionError("Caller lookup transport failed", code);
        },
      };

      await expect(
        resolveRunCallerAgentId(disconnectedDaemon, { PASEO_AGENT_ID: "parent-agent" }),
      ).rejects.toBeInstanceOf(DaemonConnectionError);
    },
  );

  it("omits blank caller ids", async () => {
    await expect(
      resolveRunCallerAgentId(daemonWithAgents(), { PASEO_AGENT_ID: "   " }),
    ).resolves.toBeUndefined();
  });
});

describe("existing run workspace resolution", () => {
  it("queries the daemon for an exact workspace id and uses its directory", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [{ id: "workspace-2", workspaceDirectory: "/workspace/two" }],
      pageInfo: { nextCursor: null },
    });

    await expect(resolveExistingRunWorkspace({ fetchWorkspaces }, "workspace-2")).resolves.toEqual({
      id: "workspace-2",
      cwd: "/workspace/two",
    });
    expect(fetchWorkspaces).toHaveBeenCalledWith({
      filter: { query: "workspace-2" },
      page: { limit: 200 },
    });
  });

  it("rejects a workspace id absent from daemon state", async () => {
    const fetchWorkspaces = vi.fn().mockResolvedValue({
      entries: [],
      pageInfo: { nextCursor: null },
    });

    await expect(resolveExistingRunWorkspace({ fetchWorkspaces }, "missing")).rejects.toMatchObject(
      {
        code: "WORKSPACE_NOT_FOUND",
        message: "Workspace not found: missing",
      },
    );
  });
});

// Daemon stand-in: launched mode and catalog default move independently.
const runDaemon = vi.hoisted(() => ({ client: {} as Record<string, unknown> }));
vi.mock("../../utils/client.js", () => ({ connectToDaemon: async () => runDaemon.client }));
async function runWithCatalog(snapshot: () => Promise<unknown>) {
  runDaemon.client = { ...fakeClient("default"), getProvidersSnapshot: snapshot };
  await runRunCommand(
    "do something",
    { provider: "claude", workspace: "ws-1", wait: false, daemonTarget },
    {} as never,
  );
}
function fakeClient(currentModeId: string | null) {
  return {
    fetchAgent: async () => null,
    fetchWorkspaces: async () => ({
      entries: [{ id: "ws-1", workspaceDirectory: "/tmp/ws" }],
      pageInfo: { nextCursor: null },
    }),
    createAgent: async () => {
      return { id: "a1", provider: "claude", cwd: "/tmp/ws", status: "running", currentModeId };
    },
    close: async () => undefined,
  };
}
const catalog = (d: string) => async () => ({
  entries: [{ provider: "claude", status: "ready", defaultModeId: d }],
});
describe("run mode fallback warning", () => {
  let stderr: string[] = [];
  const modeWarnings = () => stderr.filter((m) => m.includes("launch fallback"));
  beforeEach(() => {
    stderr = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      stderr.push(String(a[0]));
    });
  });
  afterEach(() => vi.restoreAllMocks());
  it("warns when an omitted --mode launches a mode other than the catalog default", async () => {
    await runWithCatalog(catalog("auto"));
    expect(modeWarnings()).toEqual([
      "Warning: claude started in mode 'default' (its launch fallback), not the catalog default 'auto'. Pass --mode auto to start in that mode.",
    ]);
  });
  it("still runs without warning when the reply has no entries", async () => {
    await runWithCatalog(async () => ({}));
    expect(modeWarnings()).toEqual([]);
  });
  it("stays quiet when the catalog entry is not ready yet", async () => {
    await runWithCatalog(async () => ({
      entries: [{ provider: "claude", status: "loading", defaultModeId: "auto" }],
    }));
    expect(modeWarnings()).toEqual([]);
  });
  it("queries the workspace catalog for the agent cwd", async () => {
    const seen: Array<{ cwd?: string } | undefined> = [];
    runDaemon.client = {
      ...fakeClient("default"),
      getProvidersSnapshot: async (options?: { cwd?: string }) => {
        seen.push(options);
        return { entries: [{ provider: "claude", status: "ready", defaultModeId: "auto" }] };
      },
    };
    await runRunCommand(
      "do something",
      { provider: "claude", workspace: "ws-1", wait: false, daemonTarget },
      {} as never,
    );
    expect(seen).toEqual([{ cwd: "/tmp/ws" }]);
    expect(modeWarnings()).toEqual([
      "Warning: claude started in mode 'default' (its launch fallback), not the catalog default 'auto'. Pass --mode auto to start in that mode.",
    ]);
  });
  const quiet: Array<{ name: string; options: Partial<AgentRunOptions>; mode: string }> = [
    { name: "--mode is explicit", options: { mode: "default" }, mode: "default" },
    { name: "the launched mode is the catalog default", options: {}, mode: "auto" },
  ];
  it.each(quiet)("stays quiet when $name", async ({ options, mode }) => {
    runDaemon.client = { ...fakeClient(mode), getProvidersSnapshot: catalog("auto") };
    await runRunCommand(
      "do something",
      { provider: "claude", workspace: "ws-1", wait: false, ...options, daemonTarget },
      {} as never,
    );
    expect(modeWarnings()).toEqual([]);
  });
});

// validateRunOptions runs before the CLI ever connects to a daemon, so these
// invalid combinations reject without one running.
describe("runRunCommand option validation", () => {
  const originalWorkspaceId = process.env.PASEO_WORKSPACE_ID;

  beforeEach(() => {
    delete process.env.PASEO_WORKSPACE_ID;
  });

  afterEach(() => {
    if (originalWorkspaceId === undefined) {
      delete process.env.PASEO_WORKSPACE_ID;
    } else {
      process.env.PASEO_WORKSPACE_ID = originalWorkspaceId;
    }
  });

  async function expectInvalidOptions(
    options: Omit<AgentRunOptions, "daemonTarget">,
    messageMatch: RegExp,
  ) {
    await expect(
      runRunCommand("do something", { ...options, daemonTarget }, {} as never),
    ).rejects.toMatchObject({
      code: "INVALID_OPTIONS",
      message: expect.stringMatching(messageMatch),
    });
  }

  it("rejects --output-schema combined with --no-wait", async () => {
    await expectInvalidOptions(
      { outputSchema: '{"type":"object"}', wait: false },
      /--output-schema cannot be used with --no-wait/,
    );
  });

  it("rejects --new-workspace combined with --workspace", async () => {
    await expectInvalidOptions(
      { newWorkspace: "worktree", workspace: "ws-1" },
      /--new-workspace and --workspace cannot be combined/,
    );
  });

  it("allows explicit worktree workspace creation through validation", async () => {
    // Explicit workspace creation with no --workspace
    // must clear validation. It still fails later (provider resolution), which
    // is enough to prove the new guard did not reject it.
    await expect(
      runRunCommand(
        "do something",
        { newWorkspace: "worktree", provider: undefined, daemonTarget },
        {} as never,
      ),
    ).rejects.not.toMatchObject({ code: "INVALID_OPTIONS" });
  });

  it("rejects unknown new workspace kinds", async () => {
    await expectInvalidOptions({ newWorkspace: "container" }, /Unsupported new workspace kind/);
  });

  it("rejects two workspace creation flags", async () => {
    await expectInvalidOptions(
      { newWorkspace: "local", worktree: "legacy-slug" },
      /--new-workspace and --worktree cannot be combined/,
    );
  });

  it("rejects an unknown worktree creation mode before connecting", async () => {
    await expectInvalidOptions(
      { newWorkspace: "worktree", worktreeMode: "container" },
      /Unsupported worktree mode/,
    );
  });
});
