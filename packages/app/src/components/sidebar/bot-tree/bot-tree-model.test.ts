import { describe, expect, it } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { BUILTIN_BOT_BUILDER_ID, BUILTIN_VIDEO_BOT_ID } from "@getpaseo/protocol/agent-profile";
import type { AgentProfile } from "@getpaseo/protocol/agent-profile";
import type {
  SidebarProjectEntry,
  SidebarWorkspacePlacement,
} from "@/hooks/sidebar-workspaces-view-model";
import { useProviderSubagentStore } from "@/subagents/provider-store";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { buildBotSidebarTreeModel } from "./bot-tree-model";

const SERVER_ID = "host-a";
const CREATED_AT = new Date("2026-12-16T08:00:00.000Z");

const bots: AgentProfile[] = [
  {
    id: BUILTIN_BOT_BUILDER_ID,
    name: "Bot Builder",
    provider: "claude",
    isBuiltin: true,
    locked: true,
  },
  {
    id: BUILTIN_VIDEO_BOT_ID,
    name: "Video Studio",
    provider: "codex",
    isBuiltin: true,
  },
  {
    id: "docs",
    name: "Docs",
    provider: "codex",
  },
];

function workspace(input: {
  workspaceId: string;
  projectViewKey: string | null;
  projectName: string | null;
}): SidebarWorkspacePlacement {
  return {
    workspaceKey: `${SERVER_ID}:${input.workspaceId}`,
    serverId: SERVER_ID,
    workspaceId: input.workspaceId,
    projectViewKey: input.projectViewKey,
    projectName: input.projectName,
    projectKind: input.projectViewKey ? "git" : null,
    workspaceKind: "worktree",
    name: input.workspaceId,
  };
}

function project(viewKey: string, name: string, workspaces: SidebarWorkspacePlacement[]) {
  return {
    viewKey,
    projectName: name,
    projectKind: "git",
    iconWorkingDir: `/repo/${viewKey}`,
    hosts: [
      {
        serverId: SERVER_ID,
        projectId: viewKey,
        iconWorkingDir: `/repo/${viewKey}`,
        worktreeSupport: "supported",
      },
    ],
    workspaces,
  } satisfies SidebarProjectEntry;
}

function agent(overrides: Partial<Agent> & Pick<Agent, "id">): Agent {
  return {
    serverId: SERVER_ID,
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    lastUserMessageAt: null,
    lastActivityAt: CREATED_AT,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    lastError: null,
    title: overrides.id,
    cwd: "/repo",
    model: null,
    thinkingOptionId: null,
    requiresAttention: false,
    attentionReason: null,
    archivedAt: null,
    parentAgentId: null,
    labels: {},
    metadata: {},
    projectPlacement: null,
    ...overrides,
  };
}

function sessionState(agents: Agent[]) {
  useSessionStore.getState().initializeSession(SERVER_ID, null as unknown as DaemonClient);
  useSessionStore.getState().setAgents(SERVER_ID, new Map(agents.map((item) => [item.id, item])));
  return useSessionStore.getState().sessions;
}

function providerState() {
  useProviderSubagentStore.setState({
    descriptors: new Map([
      [
        `${SERVER_ID}\0main-video\0provider-child`,
        {
          id: "provider-child",
          parentAgentId: "main-video",
          provider: "codex",
          title: "Explore",
          description: "Find render settings",
          subtitle: "codex · 2k tokens",
          status: "completed",
          createdAt: "2026-12-16T08:03:00.000Z",
          updatedAt: "2026-12-16T08:04:00.000Z",
          toolCallId: "call-1",
        },
      ],
    ]),
    timelines: new Map(),
    hiddenFromTrack: new Set(),
  });
  return useProviderSubagentStore.getState();
}

function agentIdsForBot(
  model: ReturnType<typeof buildBotSidebarTreeModel>,
  botId: string,
): string[] {
  const bot = model.bots.find((candidate) => candidate.id === botId);
  if (!bot) return [];
  return bot.projects.flatMap((botProject) =>
    botProject.agents.map((agentNode) => agentNode.agentId),
  );
}

describe("buildBotSidebarTreeModel", () => {
  it("builds Bot -> Project -> Main Agent -> Subagent with the workspace collapsed", () => {
    const main = agent({
      id: "main-video",
      title: "Build launch",
      workspaceId: "workspace-video",
      metadata: { agentProfileId: BUILTIN_VIDEO_BOT_ID },
    });
    const child = agent({
      id: "paseo-child",
      title: "Prepare title cards",
      parentAgentId: main.id,
      metadata: { agentProfileId: BUILTIN_VIDEO_BOT_ID },
      labels: { "paseo.parent-agent-id": main.id, "paseo.parent-server-id": SERVER_ID },
    });
    const model = buildBotSidebarTreeModel({
      serverId: SERVER_ID,
      bots,
      projects: [
        project("repo", "Paseo", [
          workspace({
            workspaceId: "workspace-video",
            projectViewKey: "repo",
            projectName: "Paseo",
          }),
        ]),
      ],
      unownedWorkspaces: [],
      sessions: sessionState([main, child]),
      providerSubagents: providerState(),
    });

    expect(model.bots.map((bot) => bot.id)).toEqual([
      BUILTIN_BOT_BUILDER_ID,
      BUILTIN_VIDEO_BOT_ID,
      "docs",
    ]);
    expect(model.bots[0]?.locked).toBe(true);
    expect(model.bots[1]?.locked).toBe(false);
    expect(model.bots[2]?.bot.provider).toBe("codex");
    const video = model.bots.find((bot) => bot.id === BUILTIN_VIDEO_BOT_ID);
    const projectNode = video?.projects[0];
    const mainNode = projectNode?.agents[0];
    expect(projectNode?.key).toBe("repo");
    expect(mainNode?.workspaceId).toBe("workspace-video");
    expect(mainNode?.subagents.map((subagent) => subagent.id)).toEqual([
      "paseo-child",
      "provider-child",
    ]);
    expect(mainNode?.subagents[1]).toMatchObject({
      kind: "provider",
      parentAgentId: "main-video",
      serverId: SERVER_ID,
    });
  });

  it("filters the same project per Bot and keeps all projects available to each Bot launcher", () => {
    const repoWorkspace = workspace({
      workspaceId: "repo-workspace",
      projectViewKey: "repo",
      projectName: "Paseo",
    });
    const model = buildBotSidebarTreeModel({
      serverId: SERVER_ID,
      bots,
      projects: [project("repo", "Paseo", [repoWorkspace]), project("empty", "Empty", [])],
      unownedWorkspaces: [],
      sessions: sessionState([
        agent({
          id: "video-main",
          workspaceId: repoWorkspace.workspaceId,
          metadata: { agentProfileId: BUILTIN_VIDEO_BOT_ID },
        }),
        agent({
          id: "docs-main",
          workspaceId: repoWorkspace.workspaceId,
          metadata: { agentProfileId: "docs" },
        }),
      ]),
      providerSubagents: providerState(),
    });

    const video = model.bots.find((bot) => bot.id === BUILTIN_VIDEO_BOT_ID);
    const docs = model.bots.find((bot) => bot.id === "docs");
    expect(agentIdsForBot(model, BUILTIN_VIDEO_BOT_ID)).toEqual(["video-main"]);
    expect(agentIdsForBot(model, "docs")).toEqual(["docs-main"]);
    expect(video?.allProjects.map((item) => item.viewKey)).toEqual(["repo", "empty"]);
    expect(docs?.projects.map((item) => item.key)).toEqual(["repo"]);
  });

  it("routes untagged, none, and removed-Bot sessions to Video Studio", () => {
    const unowned = workspace({
      workspaceId: "scratch",
      projectViewKey: null,
      projectName: null,
    });
    const model = buildBotSidebarTreeModel({
      serverId: SERVER_ID,
      bots,
      projects: [],
      unownedWorkspaces: [unowned],
      sessions: sessionState([
        agent({ id: "legacy", workspaceId: "scratch", metadata: {} }),
        agent({ id: "none", workspaceId: "scratch", metadata: { agentProfileId: "none" } }),
        agent({ id: "removed", workspaceId: "scratch", metadata: { agentProfileId: "removed" } }),
      ]),
      providerSubagents: providerState(),
    });

    const video = model.bots.find((bot) => bot.id === BUILTIN_VIDEO_BOT_ID);
    expect(video?.projects).toHaveLength(1);
    expect(video?.projects[0]?.kind).toBe("no-project");
    expect(video?.projects[0]?.agents.map((item) => item.agentId)).toEqual([
      "legacy",
      "none",
      "removed",
    ]);
  });

  it("creates the synthetic Video Studio fallback only when legacy sessions exist", () => {
    const legacy = agent({ id: "legacy", metadata: {} });
    const noVideoBots = bots.filter((bot) => bot.id !== BUILTIN_VIDEO_BOT_ID);
    const withLegacy = buildBotSidebarTreeModel({
      serverId: SERVER_ID,
      bots: noVideoBots,
      projects: [],
      unownedWorkspaces: [
        workspace({ workspaceId: "legacy-workspace", projectViewKey: null, projectName: null }),
      ],
      sessions: sessionState([{ ...legacy, workspaceId: "legacy-workspace" }]),
      providerSubagents: providerState(),
    });
    const withCustomOnly = buildBotSidebarTreeModel({
      serverId: SERVER_ID,
      bots: [bots[0], bots[2]],
      projects: [],
      unownedWorkspaces: [],
      sessions: sessionState([{ ...legacy, id: "custom", metadata: { agentProfileId: "docs" } }]),
      providerSubagents: providerState(),
    });

    expect(withLegacy.bots.some((bot) => bot.isFallback && bot.name === "Video Studio")).toBe(true);
    expect(withCustomOnly.bots.some((bot) => bot.isFallback)).toBe(false);
  });
});
