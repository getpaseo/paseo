import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { describe, expect, it } from "vitest";
import { resolveCloseAgentTabPolicy } from "./close-tab-policy";

function makeAgent(
  overrides: Partial<{
    serverId: string;
    workspaceId: string | undefined;
    parentAgentId: string | null;
    labels: Record<string, string>;
    archivedAt: Date | null;
  }> = {},
) {
  return {
    serverId: "srv-1",
    workspaceId: "ws-1",
    parentAgentId: null,
    labels: {
      ...(overrides.parentAgentId ? { [PARENT_AGENT_ID_LABEL]: overrides.parentAgentId } : {}),
      ...overrides.labels,
    },
    archivedAt: null,
    ...overrides,
    ...(overrides.labels || overrides.parentAgentId
      ? {
          labels: {
            ...(overrides.parentAgentId
              ? { [PARENT_AGENT_ID_LABEL]: overrides.parentAgentId }
              : {}),
            ...overrides.labels,
          },
        }
      : {}),
  };
}

describe("resolveCloseAgentTabPolicy", () => {
  it("archives root agents when their tab closes", () => {
    expect(resolveCloseAgentTabPolicy(makeAgent({ parentAgentId: null }))).toEqual({
      kind: "archive-on-close",
    });
  });

  it("keeps same-workspace subagent tab close layout-only", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "parent-agent", workspaceId: "ws-1" }),
        {
          workspaceId: "ws-1",
        },
      ),
    ).toEqual({
      kind: "layout-only",
    });
  });

  it("archives cross-workspace subagents when their tab closes", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "parent-agent", workspaceId: "ws-child" }),
        { workspaceId: "ws-parent" },
      ),
    ).toEqual({
      kind: "archive-on-close",
    });
  });

  it("archives cross-host subagents when their tab closes", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({
          serverId: "srv-child",
          parentAgentId: "parent-agent",
          workspaceId: "ws-1",
          labels: { [PARENT_SERVER_ID_LABEL]: "srv-parent" },
        }),
        { workspaceId: "ws-1" },
      ),
    ).toEqual({
      kind: "archive-on-close",
    });
  });

  it("archives subagents whose parent is archived or unloaded", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: "parent-agent", workspaceId: "ws-1" }),
        undefined,
      ),
    ).toEqual({
      kind: "archive-on-close",
    });
  });

  it("keeps read-only archived agent preview tab close layout-only", () => {
    expect(
      resolveCloseAgentTabPolicy(
        makeAgent({ parentAgentId: null, archivedAt: new Date("2026-10-01T00:00:00.000Z") }),
      ),
    ).toEqual({
      kind: "layout-only",
    });
  });

  it("preserves the existing archive fallback when the agent is missing", () => {
    expect(resolveCloseAgentTabPolicy(null)).toEqual({ kind: "archive-on-close" });
    expect(resolveCloseAgentTabPolicy(undefined)).toEqual({ kind: "archive-on-close" });
  });
});
