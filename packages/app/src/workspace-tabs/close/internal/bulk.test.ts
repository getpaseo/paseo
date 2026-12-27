import { describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  buildBulkCloseConfirmationMessage,
  classifyBulkClosableTabs,
  closeBulkWorkspaceTabs,
} from "@/workspace-tabs/close/internal/bulk";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";

function makeAgentTab(id: string): WorkspaceTabDescriptor {
  return {
    key: `agent_${id}`,
    tabId: `agent_${id}`,
    kind: "agent",
    target: { kind: "agent", agentId: id },
  };
}

function makeTerminalTab(id: string): WorkspaceTabDescriptor {
  return {
    key: `terminal_${id}`,
    tabId: `terminal_${id}`,
    kind: "terminal",
    target: { kind: "terminal", terminalId: id },
  };
}

function makeFileTab(path: string): WorkspaceTabDescriptor {
  return {
    key: `file_${path}`,
    tabId: `file_${path}`,
    kind: "file",
    target: { kind: "file", path },
  };
}

describe("workspace bulk close helpers", () => {
  it("classifies agent, terminal, and passive tabs for shared bulk close handling", () => {
    const groups = classifyBulkClosableTabs([
      makeAgentTab("a1"),
      makeTerminalTab("t1"),
      makeFileTab("/repo/README.md"),
    ]);

    expect(groups).toEqual({
      archiveAgentTabs: [{ tabId: "agent_a1", agentId: "a1" }],
      layoutOnlyAgentTabs: [],
      terminalTabs: [{ tabId: "terminal_t1", terminalId: "t1" }],
      pendingTerminalTabs: [],
      otherTabs: [
        {
          tabId: "file_/repo/README.md",
          target: { kind: "file", path: "/repo/README.md" },
        },
      ],
    });
  });

  it("separates subagent tabs from agents that archive on close", () => {
    const groups = classifyBulkClosableTabs(
      [makeAgentTab("root"), makeAgentTab("child")],
      (agentId) => (agentId === "child" ? "layout-only" : "archive"),
    );

    expect(groups).toMatchObject({
      archiveAgentTabs: [{ tabId: "agent_root", agentId: "root" }],
      layoutOnlyAgentTabs: [{ tabId: "agent_child", agentId: "child" }],
    });
    expect(buildBulkCloseConfirmationMessage(groups)).toBe(
      "This will archive 1 agent and close 1 tab.",
    );
  });

  it("describes mixed destructive bulk close operations in the confirmation copy", () => {
    const message = buildBulkCloseConfirmationMessage(
      classifyBulkClosableTabs([
        makeAgentTab("a1"),
        makeAgentTab("a2"),
        makeTerminalTab("t1"),
        makeFileTab("/repo/README.md"),
      ]),
    );

    expect(message).toBe(
      "This will archive 2 agents, close 1 terminal, and close 1 tab. Running terminal processes will stop.",
    );
  });

  it("keeps terminal-only confirmations explicit about stopping running processes", () => {
    const message = buildBulkCloseConfirmationMessage(
      classifyBulkClosableTabs([makeTerminalTab("t1")]),
    );

    expect(message).toBe("This will close 1 terminal. Running terminal processes will stop.");
  });

  it("formats bulk-close confirmations in the active locale using pluralized clauses", async () => {
    await i18n.changeLanguage("es");
    try {
      const message = buildBulkCloseConfirmationMessage(
        classifyBulkClosableTabs([
          makeAgentTab("a1"),
          makeTerminalTab("t1"),
          makeTerminalTab("t2"),
          makeFileTab("/repo/README.md"),
        ]),
      );

      expect(message).toBe(
        "Esto va a archivar 1 agente, cerrar 2 terminales y cerrar 1 pestaña. Los procesos en ejecución en las terminales se detendrán.",
      );
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("closes all tabs in one atomic batch and delegates destructive items to archiveAgentBatch", () => {
    const groups = classifyBulkClosableTabs([
      makeAgentTab("a1"),
      makeTerminalTab("t1"),
      makeTerminalTab("t2"),
      makeFileTab("/repo/README.md"),
    ]);
    const layoutCloses: Array<{ tabId: string; target: WorkspaceTabDescriptor["target"] }> = [];
    const closeLayoutTabs = vi.fn((targets) => {
      layoutCloses.push(...targets);
    });
    const archiveAgentBatch = vi.fn();

    const closeItems = vi.fn(async () => ({ agents: [], terminals: [], requestId: "req-1" }));

    closeBulkWorkspaceTabs({
      groups,
      client: { closeItems },
      closeLayoutTabs,
      archiveAgentBatch,
      logLabel: "all tabs",
    });

    expect(closeLayoutTabs).toHaveBeenCalledTimes(1);
    expect(archiveAgentBatch).toHaveBeenCalledTimes(1);
    expect(archiveAgentBatch).toHaveBeenCalledWith(["a1"]);
    expect(closeItems).toHaveBeenCalledWith({ agentIds: [], terminalIds: ["t1", "t2"] });
    expect(layoutCloses).toEqual([
      { tabId: "agent_a1", target: { kind: "agent", agentId: "a1" } },
      { tabId: "terminal_t1", target: { kind: "terminal", terminalId: "t1" } },
      { tabId: "terminal_t2", target: { kind: "terminal", terminalId: "t2" } },
      { tabId: "file_/repo/README.md", target: { kind: "file", path: "/repo/README.md" } },
    ]);
  });

  it("closes terminal-only batches via closeItems and warns on RPC failure", async () => {
    const groups = classifyBulkClosableTabs([
      makeTerminalTab("t1"),
      makeFileTab("/repo/README.md"),
    ]);
    const closeLayoutTabs = vi.fn();
    const warn = vi.fn();

    closeBulkWorkspaceTabs({
      groups,
      client: {
        closeItems: async () => {
          throw new Error("rpc failed");
        },
      },
      closeLayoutTabs,
      archiveAgentBatch: vi.fn(),
      warn,
      logLabel: "others",
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(closeLayoutTabs).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("closes layout-only subagent tabs atomically without blocking on updateAgent or sending them to closeItems", () => {
    const groups = classifyBulkClosableTabs(
      [makeAgentTab("root"), makeAgentTab("child")],
      (agentId) => (agentId === "child" ? "layout-only" : "archive"),
    );
    const archiveAgentBatch = vi.fn();
    const closedTargets: Array<{ tabId: string; target: WorkspaceTabDescriptor["target"] }> = [];

    closeBulkWorkspaceTabs({
      groups,
      client: null,
      closeLayoutTabs: (targets) => {
        closedTargets.push(...targets);
      },
      archiveAgentBatch,
      logLabel: "others",
    });

    expect(archiveAgentBatch).toHaveBeenCalledWith(["root"]);
    expect(closedTargets).toEqual([
      { tabId: "agent_child", target: { kind: "agent", agentId: "child" } },
      { tabId: "agent_root", target: { kind: "agent", agentId: "root" } },
    ]);
  });
});
