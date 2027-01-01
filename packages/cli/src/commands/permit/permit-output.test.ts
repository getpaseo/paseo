import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { render } from "../../output/render.js";
import { permitResponseSchema, toPermissionResponseItem } from "./respond.js";
import { fetchPermitAgents, listPendingPermissions } from "./ls.js";

const agentId = "2d85f428-fdaf-4d98-906f-c583de2b805f";

function permissionRequest(id: string): AgentPermissionRequest {
  return { id, provider: "claude", name: "Write", kind: "tool" };
}

const writeRequest = permissionRequest("permission-cc93510e-a45d-4c4e-a0bf-fc2821f82783");
const editRequest = permissionRequest("permission-654ff862-b312-4f6e-8aac-427421ff65eb");

const agent = {
  id: agentId,
  pendingPermissions: [writeRequest, editRequest],
} as AgentSnapshotPayload;

describe("permit ls output", () => {
  it("shows a Pi select question when the request only has a title", () => {
    const question: AgentPermissionRequest = {
      id: "select-request",
      provider: "pi",
      name: "Pi select",
      kind: "question",
      title: "Allow the diagnostic echo?",
    };

    const result = listPendingPermissions([{ ...agent, pendingPermissions: [question] }]);

    expect(render(result, { format: "table" })).toContain("Allow the diagnostic echo?");
    expect(JSON.parse(render(result, { format: "json" }))).toMatchObject([
      { description: "Allow the diagnostic echo?" },
    ]);
  });

  it("prints full request ids in table output", () => {
    const result = listPendingPermissions([agent]);
    const table = render(result, { format: "table", noColor: true });

    expect(table).toContain(writeRequest.id);
    expect(table).toContain(editRequest.id);
  });

  it("emits full request ids that permit allow accepts", () => {
    const result = listPendingPermissions([agent]);

    const listed = JSON.parse(render(result, { format: "json" })) as Array<{ id: string }>;
    expect(listed.map((item) => item.id)).toEqual([writeRequest.id, editRequest.id]);
    expect(render(result, { quiet: true }).split("\n")).toEqual([writeRequest.id, editRequest.id]);
  });
});

describe("permit allow and deny output", () => {
  it("prints the full id of the answered request in table output", () => {
    const result = {
      type: "list" as const,
      data: [toPermissionResponseItem(agentId, writeRequest, "allowed")],
      schema: permitResponseSchema,
    };

    const table = render(result, { format: "table", noColor: true });
    expect(table).toContain(writeRequest.id);
  });

  it("emits the full id of the request that was answered", () => {
    const result = {
      type: "list" as const,
      data: [toPermissionResponseItem(agentId, writeRequest, "allowed")],
      schema: permitResponseSchema,
    };

    const answered = JSON.parse(render(result, { format: "json" })) as Array<{
      requestId: string;
    }>;
    expect(answered.map((item) => item.requestId)).toEqual([writeRequest.id]);
  });
});

describe("permit ls agent directory read", () => {
  function fakeClient(pages: AgentSnapshotPayload[][], supportsBackground: boolean) {
    const calls: unknown[] = [];
    return {
      calls,
      supportsBackgroundWorkspaces: () => supportsBackground,
      async fetchAgents(options?: unknown) {
        calls.push(options);
        const index = calls.length - 1;
        return {
          entries: (pages[index] ?? []).map((entry) => ({ agent: entry })),
          pageInfo: { nextCursor: index + 1 < pages.length ? `cursor-${index + 1}` : null },
        };
      },
    };
  }

  it("includes background agents and reads past the first page", async () => {
    const backgroundAgent = {
      id: "7b0e3f52-9d1c-4f0a-8a59-0f1d2e3c4b5a",
      pendingPermissions: [writeRequest],
    } as AgentSnapshotPayload;
    const client = fakeClient([[{ id: agentId } as AgentSnapshotPayload], [backgroundAgent]], true);

    const result = listPendingPermissions(await fetchPermitAgents(client));

    expect(result.data.map((item) => item.agentId)).toEqual([backgroundAgent.id]);
    expect(client.calls).toEqual([
      expect.objectContaining({ filter: { includeArchived: true, includeBackground: true } }),
      expect.objectContaining({ page: expect.objectContaining({ cursor: "cursor-1" }) }),
    ]);
  });

  it("leaves background out on hosts without background workspaces", async () => {
    const client = fakeClient([[agent]], false);

    await fetchPermitAgents(client);

    expect(client.calls).toEqual([expect.objectContaining({ filter: { includeArchived: true } })]);
  });
});
