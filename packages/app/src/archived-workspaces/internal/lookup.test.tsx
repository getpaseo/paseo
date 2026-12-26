/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useArchivedWorkspace } from "./lookup";

type ArchivedWorkspacesReply = Awaited<ReturnType<DaemonClient["listArchivedWorkspaces"]>>;

describe("useArchivedWorkspace", () => {
  it("keeps a cached archived workspace across disconnect and reconnect", async () => {
    const serverId = "archived-ws-host";
    const connection = await connectReconnectingHost({
      serverId,
      features: { workspaceArchiveList: true },
      answers: {
        listArchivedWorkspaces: async (): Promise<ArchivedWorkspacesReply> => ({
          workspaces: [
            {
              workspaceId: "ws-archived",
              projectId: null,
              projectName: null,
              name: "Old feature",
              branch: "feat/old",
              archivedAt: "2026-12-01T00:00:00.000Z",
              agents: [],
            },
          ],
          hasMore: false,
        }),
      },
    });

    const { result } = connection.render(() =>
      useArchivedWorkspace({ serverId, workspaceId: "ws-archived" }),
    );
    await waitFor(() => expect(result.current.workspace?.workspaceId).toBe("ws-archived"));
    expect(result.current.pending).toBe(false);
    expect(result.current.failed).toBe(false);

    await connection.disconnect();
    expect(result.current.workspace?.workspaceId).toBe("ws-archived");
    expect(result.current.pending).toBe(false);
    expect(result.current.failed).toBe(false);

    await connection.reconnect();
    expect(result.current.workspace?.workspaceId).toBe("ws-archived");
  });
});
