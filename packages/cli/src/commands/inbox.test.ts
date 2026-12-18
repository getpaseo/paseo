import { describe, expect, it, vi } from "vitest";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { AgentSnapshotPayload, WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import type { HostDirectory } from "@getpaseo/protocol/hosts";
import { connectRoutedHost, inboxItemsForAgent, listInbox, safeInboxText } from "./inbox.js";

const createLeanHostClientMock = vi.hoisted(() => vi.fn());

vi.mock("@getpaseo/client/node/lean", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@getpaseo/client/node/lean")>()),
  createLeanHostClient: createLeanHostClientMock,
}));

const daemonTarget = { kind: "endpoint", host: "localhost:6767" } as const;

function agent(id: string, updates: Partial<AgentSnapshotPayload> = {}): AgentSnapshotPayload {
  return {
    id,
    provider: "codex",
    cwd: "/repo",
    status: "idle",
    title: `Agent ${id}`,
    createdAt: "2026-12-17T09:00:00.000Z",
    updatedAt: "2026-12-17T10:00:00.000Z",
    pendingPermissions: [],
    requiresAttention: false,
    attentionReason: null,
    labels: {},
    waitingOn: 0,
    ...updates,
  } as AgentSnapshotPayload;
}

function workspace(id: string, name: string): WorkspaceDescriptorPayload {
  return { id, name } as WorkspaceDescriptorPayload;
}

function entry(snapshot: AgentSnapshotPayload, workspaceName = "Loop inbox") {
  return {
    agent: snapshot,
    project: { projectName: "Moo Infra", workspaceName },
  };
}

function fakeClient(input: {
  directory?: HostDirectory;
  agentPages?: ReturnType<typeof entry>[][];
  workspaces?: WorkspaceDescriptorPayload[];
}) {
  const agentPages = input.agentPages ?? [[]];
  const fetchAgents = vi.fn(async (options?: { page?: { cursor?: string } }) => {
    const index = options?.page?.cursor ? Number(options.page.cursor.replace("page-", "")) : 0;
    return {
      entries: agentPages[index] ?? [],
      pageInfo: {
        nextCursor: index + 1 < agentPages.length ? `page-${index + 1}` : null,
      },
    };
  });
  return {
    fetchAgents,
    fetchWorkspaces: vi.fn(async () => ({
      entries: input.workspaces ?? [],
      pageInfo: { nextCursor: null },
    })),
    listHosts: vi.fn(
      async () =>
        input.directory ?? {
          self: { serverId: "srv-self", label: "Self" },
          hosts: [],
        },
    ),
    close: vi.fn(async () => {}),
  };
}

describe("paseo inbox", () => {
  it.each([
    {
      description: 'Approve {"password":"synthetic-password"}',
      secret: "synthetic-password",
      expected: 'Approve {"password":[redacted]}',
    },
    {
      description: 'Approve {"token": "synthetic-token"}',
      secret: "synthetic-token",
      expected: 'Approve {"token": [redacted]}',
    },
    {
      description: 'Approve {"api_key" : "synthetic-api-key"}',
      secret: "synthetic-api-key",
      expected: 'Approve {"api_key" : [redacted]}',
    },
  ])(
    "redacts quoted JSON credential keys in approval summaries",
    ({ description, secret, expected }) => {
      const [item] = inboxItemsForAgent(
        {
          serverId: "srv-self",
          label: "Self",
          registrationId: null,
          status: "self",
        },
        entry(
          agent("approval", {
            pendingPermissions: [
              {
                id: "request-approval",
                provider: "omp",
                name: "Bash",
                kind: "approval",
                description,
              },
            ],
          }),
        ),
      );

      expect(item?.summary).toBe(expected);
      expect(item?.summary).not.toContain(secret);
    },
  );

  it("redacts Basic authorization credentials in approval summaries", () => {
    const [item] = inboxItemsForAgent(
      {
        serverId: "srv-self",
        label: "Self",
        registrationId: null,
        status: "self",
      },
      entry(
        agent("approval", {
          pendingPermissions: [
            {
              id: "request-approval",
              provider: "omp",
              name: "Bash",
              kind: "approval",
              description:
                "curl -H 'Authorization: Basic fake-basic-credential' https://example.test",
            },
          ],
        }),
      ),
    );

    expect(item?.summary).toBe("curl -H 'Authorization: Basic [redacted]' https://example.test");
    expect(item?.summary).not.toContain("fake-basic-credential");
  });

  it("omits failed items after error attention is cleared", () => {
    const items = inboxItemsForAgent(
      {
        serverId: "srv-self",
        label: "Self",
        registrationId: null,
        status: "self",
      },
      entry(
        agent("acknowledged-failure", {
          status: "error",
          requiresAttention: false,
          attentionReason: null,
        }),
      ),
    );

    expect(items).toEqual([]);
  });

  it("advertises projectless-workspace support to routed inbox hosts", async () => {
    const routedClient = {
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    createLeanHostClientMock.mockReturnValueOnce(routedClient);

    const connected = await connectRoutedHost({} as never, {
      serverId: "srv-remote",
      label: "Remote",
      registrationId: "hst-remote",
      status: "online",
    });

    expect(connected).toBe(routedClient);
    expect(createLeanHostClientMock).toHaveBeenCalledWith(
      "localhost:1",
      expect.objectContaining({
        capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true },
      }),
    );
  });

  it("derives pending and historical items from every agent page without exposing secrets", async () => {
    const client = fakeClient({
      agentPages: [
        [
          entry(
            agent("question", {
              workspaceId: "wks-loop",
              requiresAttention: true,
              attentionReason: "permission",
              pendingPermissions: [
                {
                  id: "request-question",
                  provider: "codex",
                  name: "AskUserQuestion",
                  kind: "question",
                  input: {
                    questions: [{ question: "Which route uses TOKEN=super-secret?" }],
                  },
                  metadata: { credential: "must-not-appear" },
                },
              ],
            }),
          ),
          entry(
            agent("review", {
              workspaceId: "wks-loop",
              requiresAttention: true,
              attentionReason: "finished",
            }),
          ),
        ],
        [
          entry(
            agent("failure", {
              workspaceId: "wks-loop",
              status: "error",
              requiresAttention: true,
              attentionReason: "error",
              lastError: "Bearer secret-value",
            }),
          ),
          entry(
            agent("background", {
              workspaceId: "wks-loop",
              background: true,
              requiresAttention: true,
              attentionReason: "finished",
            }),
          ),
        ],
      ],
    });

    const result = await listInbox(
      { daemonTarget, limit: 100 },
      async () => client as never,
      async () => {
        throw new Error("unexpected route");
      },
    );

    expect(result.data.counts).toEqual({ total: 3, pending: 1, historical: 2 });
    expect(result.data.hosts).toEqual([
      { serverId: "srv-self", host: "Self", agentPagesRead: 2, agentsScanned: 4 },
    ]);
    expect(result.data.items.map((item) => item.kind)).toEqual(["question", "failed", "review"]);
    expect(result.data.items[0]).toMatchObject({
      id: "srv-self:question:request-question",
      state: "pending",
      requestId: "request-question",
      serverId: "srv-self",
      workspaceId: "wks-loop",
      deepLink: "paseo://h/srv-self/agent/question",
    });
    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain("super-secret");
    expect(serialized).not.toContain("must-not-appear");
    expect(serialized).not.toContain("secret-value");
    expect(serialized).toContain("[redacted]");
    expect(client.fetchAgents).toHaveBeenCalledTimes(2);
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("qualifies cross-host items and supports exact workspace filters and result cursors", async () => {
    const directory: HostDirectory = {
      self: { serverId: "srv-self", label: "Self" },
      hosts: [
        {
          registrationId: "hst-loop",
          serverId: "srv-loop",
          label: "Loop host",
          source: { id: "owner", key: "manual" },
          metadata: {},
          enabled: true,
          status: "online",
          targetDescription: "saved host",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
        {
          registrationId: "hst-offline",
          serverId: "srv-offline",
          label: "Offline host",
          source: { id: "owner", key: "manual" },
          metadata: {},
          enabled: true,
          status: "offline",
          targetDescription: "saved host",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
      ],
    };
    const origin = fakeClient({ directory });
    const remote = fakeClient({
      workspaces: [workspace("wks_69b6ad74b7dc22a5", "Loop inbox")],
      agentPages: [
        [
          entry(
            agent("newer", {
              workspaceId: "wks_69b6ad74b7dc22a5",
              requiresAttention: true,
              attentionReason: "finished",
              attentionTimestamp: "2026-12-17T11:00:00.000Z",
            }),
          ),
          entry(
            agent("older", {
              workspaceId: "wks_69b6ad74b7dc22a5",
              requiresAttention: true,
              attentionReason: "finished",
              attentionTimestamp: "2026-12-17T10:00:00.000Z",
              labels: {
                "paseo.parent-server-id": "srv-loop",
                "paseo.parent-agent-id": "parent",
              },
            }),
          ),
          entry(
            agent("other-workspace", {
              workspaceId: "wks-other",
              requiresAttention: true,
              attentionReason: "finished",
            }),
            "Other",
          ),
        ],
      ],
    });
    const connectRouted = vi.fn(async () => remote as never);

    const first = await listInbox(
      {
        daemonTarget,
        server: "Loop host",
        workspace: "Loop inbox",
        state: "historical",
        limit: 1,
      },
      async () => origin as never,
      connectRouted,
    );

    expect(first.data.counts).toEqual({ total: 2, pending: 0, historical: 2 });
    expect(first.data.items).toHaveLength(1);
    expect(first.data.items[0]).toMatchObject({
      id: "srv-loop:newer:review",
      serverId: "srv-loop",
      host: "Loop host",
      workspaceId: "wks_69b6ad74b7dc22a5",
      workspaceName: "Loop inbox",
    });
    expect(first.data.pageInfo).toMatchObject({ hasMore: true, returned: 1 });
    expect(first.data.unavailableHosts).toEqual([]);
    expect(connectRouted).toHaveBeenCalledOnce();

    const second = await listInbox(
      {
        daemonTarget,
        server: "srv-loop",
        workspace: "wks_69b6ad74b7dc22a5",
        state: "historical",
        limit: 1,
        cursor: first.data.pageInfo.nextCursor!,
      },
      async () => origin as never,
      connectRouted,
    );
    expect(second.data.items[0]).toMatchObject({
      id: "srv-loop:older:review",
      isSubagent: true,
    });
    expect(second.data.pageInfo).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it("bounds routed scans below the same-session route cap and releases every route", async () => {
    const hostCount = 40;
    const directory: HostDirectory = {
      self: { serverId: "srv-self", label: "Self" },
      hosts: Array.from({ length: hostCount }, (_, index) => ({
        registrationId: `hst-${index}`,
        serverId: `srv-${index}`,
        label: `Host ${index}`,
        source: { id: "owner", key: "manual" },
        metadata: {},
        enabled: true,
        status: "online" as const,
        targetDescription: "saved host",
        lastOnlineAt: null,
        nextRetryAt: null,
        error: null,
      })),
    };
    const origin = fakeClient({ directory });
    let activeRoutes = 0;
    let peakRoutes = 0;
    async function releaseRoute(): Promise<void> {
      activeRoutes -= 1;
    }
    const connectRouted = vi.fn(async (_origin, target: { serverId: string }) => {
      activeRoutes += 1;
      peakRoutes = Math.max(peakRoutes, activeRoutes);
      if (activeRoutes > 32) {
        activeRoutes -= 1;
        throw new Error("synthetic same-session route cap exceeded");
      }
      const remote = fakeClient({
        agentPages: [
          [
            entry(
              agent(`agent-${target.serverId}`, {
                requiresAttention: true,
                attentionReason: "finished",
              }),
            ),
          ],
        ],
      });
      return {
        ...remote,
        close: vi.fn(releaseRoute),
      } as never;
    });

    const result = await listInbox({ daemonTarget }, async () => origin as never, connectRouted);

    expect(result.data.items).toHaveLength(hostCount);
    expect(result.data.unavailableHosts).toEqual([]);
    expect(connectRouted).toHaveBeenCalledTimes(hostCount);
    expect(peakRoutes).toBeLessThanOrEqual(32);
    expect(activeRoutes).toBe(0);
  });

  it("reports offline hosts in an all-host read and rejects an explicitly offline host", async () => {
    const directory: HostDirectory = {
      self: { serverId: "srv-self", label: "Self" },
      hosts: [
        {
          registrationId: "hst-never-connected",
          serverId: null,
          label: "Unknown identity",
          source: { id: "owner", key: "manual" },
          metadata: {},
          enabled: true,
          status: "connecting",
          targetDescription: "saved host",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
        {
          registrationId: "hst-offline",
          serverId: "srv-offline",
          label: "Offline host",
          source: { id: "owner", key: "manual" },
          metadata: {},
          enabled: true,
          status: "offline",
          targetDescription: "saved host",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
      ],
    };
    const origin = fakeClient({ directory });
    const all = await listInbox(
      { daemonTarget },
      async () => origin as never,
      async () => {
        throw new Error("unexpected route");
      },
    );
    expect(all.data.unavailableHosts).toEqual([
      { serverId: "srv-offline", host: "Offline host", status: "offline" },
      { serverId: null, host: "Unknown identity", status: "connecting" },
    ]);

    await expect(
      listInbox(
        { daemonTarget, server: "Offline host" },
        async () => origin as never,
        async () => {
          throw new Error("unexpected route");
        },
      ),
    ).rejects.toMatchObject({ code: "INBOX_HOST_UNAVAILABLE" });

    await expect(
      listInbox(
        { daemonTarget, server: "hst-never-connected" },
        async () => origin as never,
        async () => {
          throw new Error("unexpected route");
        },
      ),
    ).rejects.toMatchObject({ code: "INBOX_HOST_UNAVAILABLE" });
  });

  it("keeps healthy host results when an online routed host read fails", async () => {
    const directory: HostDirectory = {
      self: { serverId: "srv-self", label: "Self" },
      hosts: [
        {
          registrationId: "hst-broken",
          serverId: "srv-broken",
          label: "Broken host",
          source: { id: "owner", key: "manual" },
          metadata: {},
          enabled: true,
          status: "online",
          targetDescription: "saved host",
          lastOnlineAt: null,
          nextRetryAt: null,
          error: null,
        },
      ],
    };
    const origin = fakeClient({
      directory,
      agentPages: [
        [
          entry(
            agent("healthy", {
              requiresAttention: true,
              attentionReason: "finished",
            }),
          ),
        ],
      ],
    });

    const result = await listInbox(
      { daemonTarget },
      async () => origin as never,
      async () => {
        throw new Error("Authorization: Bearer secret-route-token");
      },
    );

    expect(result.data.items.map((item) => item.agentId)).toEqual(["healthy"]);
    expect(result.data.unavailableHosts).toEqual([
      {
        serverId: "srv-broken",
        host: "Broken host",
        status: "error",
        error: "Authorization: Bearer [redacted]",
      },
    ]);
  });
});

describe("safeInboxText", () => {
  it("redacts common credential shapes and bounds output", () => {
    expect(safeInboxText("Authorization: Bearer abcdef", "fallback")).toBe(
      "Authorization: Bearer [redacted]",
    );
    expect(safeInboxText(`prefix ${"x".repeat(600)}`, "fallback")).toHaveLength(500);
  });
});
