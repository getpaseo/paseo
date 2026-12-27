import { describe, expect, it } from "vitest";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import {
  buildChatHistoryAttachment,
  resolveForkNewWorkspace,
  type ForkAgentSource,
} from "./use-fork-agent";

function forkSource(projectPlacement: ForkAgentSource["projectPlacement"]): ForkAgentSource {
  return {
    provider: "codex",
    cwd: "/home/me/.paseo/workspaces/scratch",
    currentModeId: null,
    model: null,
    thinkingOptionId: null,
    runtimeInfo: undefined,
    options: undefined,
    projectPlacement,
  };
}

describe("resolveForkNewWorkspace", () => {
  it("starts the new workspace in the agent's project", () => {
    const fork = resolveForkNewWorkspace({
      serverId: "srv",
      draftId: "draft-1",
      agent: {
        ...forkSource({
          projectKey: "prj-1",
          projectName: "Paseo",
          checkout: { cwd: "/repo/paseo" },
        }),
        cwd: "/repo/paseo/packages/app",
      },
      hostCreatesWithNoProject: true,
    });

    expect(fork).toEqual({
      sourceDirectory: "/repo/paseo",
      route: buildNewWorkspaceRoute({
        serverId: "srv",
        sourceDirectory: "/repo/paseo",
        displayName: "Paseo",
        projectId: "prj-1",
        draftId: "draft-1",
      }),
    });
  });

  it("starts the new workspace with no project when the agent's workspace has none", () => {
    const fork = resolveForkNewWorkspace({
      serverId: "srv",
      draftId: "draft-1",
      agent: forkSource(null),
      hostCreatesWithNoProject: true,
    });

    expect(fork).toEqual({
      sourceDirectory: undefined,
      route: buildNewWorkspaceRoute({ serverId: "srv", draftId: "draft-1", noProject: true }),
    });
  });

  it("leaves the project to the host's default on a host that cannot create one with no project", () => {
    const fork = resolveForkNewWorkspace({
      serverId: "srv",
      draftId: "draft-1",
      agent: forkSource(null),
      hostCreatesWithNoProject: false,
    });

    expect(fork).toEqual({
      sourceDirectory: undefined,
      route: buildNewWorkspaceRoute({ serverId: "srv", draftId: "draft-1" }),
    });
  });
});

describe("buildChatHistoryAttachment", () => {
  const payload = {
    requestId: "r1",
    agentId: "source-agent",
    attachment: {
      type: "text" as const,
      mimeType: "text/plain" as const,
      contextKind: "chat_history",
      title: "Chat history",
      text: "<chat-history-summary></chat-history-summary>",
    },
    itemCount: 2,
    boundaryMessageId: "a-1",
    boundaryCursor: { epoch: "e", seq: 2 },
    inheritedItems: [
      { type: "user_message" as const, text: "Hi" },
      { type: "assistant_message" as const, text: "Hello!", messageId: "a-1" },
    ],
    inheritedTimestamps: ["2026-05-25T00:00:00.000Z", "2026-05-25T00:00:07.000Z"],
    inheritedCursor: { epoch: "e", seq: 2 },
    error: null,
  };
  const build = (hostCopiesHistory: boolean, overrides: Partial<typeof payload> = {}) =>
    buildChatHistoryAttachment({
      draftId: "draft-1",
      serverId: "srv",
      agentId: "source-agent",
      payload: { ...payload, ...overrides },
      missingAttachmentMessage: "missing",
      hostCopiesHistory,
    });

  it("names the fork's source and carries its messages when the host copies them", () => {
    const attachment = build(true);
    expect(attachment.attachment).toEqual({
      ...payload.attachment,
      forkSource: { agentId: "source-agent", cursor: { epoch: "e", seq: 2 } },
    });
    expect(attachment.inherited?.items).toEqual(payload.inheritedItems);
    expect(attachment.inherited?.timestamps).toEqual(payload.inheritedTimestamps);
  });

  it("leaves the messages' times to the fork time when the host sends none", () => {
    const attachment = build(true, { inheritedTimestamps: undefined });
    expect(attachment.inherited?.items).toEqual(payload.inheritedItems);
    expect(attachment.inherited?.timestamps).toBeUndefined();
  });

  it("keeps the plain attachment on a host that does not copy them", () => {
    const attachment = build(false);
    expect(attachment.attachment).toEqual(payload.attachment);
    expect(attachment.inherited).toBeUndefined();
  });

  it("keeps the plain attachment when there is nothing to copy", () => {
    const attachment = build(true, { inheritedItems: [] });
    expect(attachment.attachment).toEqual(payload.attachment);
    expect(attachment.inherited).toBeUndefined();
  });
});
