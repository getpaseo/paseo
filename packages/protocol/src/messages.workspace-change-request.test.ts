import { describe, expect, test } from "vitest";
import {
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WorkspaceDescriptorPayloadSchema,
  type WorkspaceChangeRequest,
} from "./messages.js";

const CHANGE_REQUEST = {
  number: 42,
  url: "https://gitlab.example.com/acme/platform/app/-/merge_requests/42",
  title: "Add search",
  repository: "acme/platform/app",
  state: "open",
  isDraft: false,
  base: { ref: "main" },
  head: { ref: "search", sha: "abc123" },
  mergeable: "mergeable",
  reviewDecision: "approved",
  checks: {
    status: "success",
    items: [{ name: "test", status: "success", url: null }],
  },
} as const;

const STATES: WorkspaceChangeRequest[] = [
  { status: "loading" },
  {
    status: "ready",
    forge: "gitlab",
    host: "gitlab.example.com",
    checkedAt: "2026-06-28T10:00:00.000Z",
    value: { ...CHANGE_REQUEST, checks: { status: "success", items: [] } },
  },
  {
    status: "ready",
    forge: "github",
    host: "github.com",
    checkedAt: "2026-06-28T10:00:00.000Z",
    value: null,
  },
  { status: "unavailable", reason: "no_remote" },
  { status: "unavailable", reason: "cli_missing" },
  { status: "unavailable", reason: "unauthenticated" },
  { status: "error", message: "rate limited", last: null },
];

const LEGACY_DESCRIPTOR = {
  id: "ws-1",
  projectId: "project-1",
  projectDisplayName: "App",
  projectRootPath: "/work/app",
  projectKind: "git",
  workspaceKind: "local_checkout",
  name: "search",
  status: "done",
  activityAt: null,
  githubRuntime: { featuresEnabled: true, pullRequest: null, error: null },
};

describe("workspace change request protocol", () => {
  test.each(STATES)("carries $status on a workspace descriptor", (changeRequest) => {
    expect(
      WorkspaceDescriptorPayloadSchema.parse({ ...LEGACY_DESCRIPTOR, changeRequest }).changeRequest,
    ).toEqual(changeRequest);
  });

  test("reads a descriptor from a host that never sends the change request", () => {
    const workspace = WorkspaceDescriptorPayloadSchema.parse(LEGACY_DESCRIPTOR);
    expect(workspace.changeRequest).toBeUndefined();
    expect(workspace.githubRuntime).toEqual(LEGACY_DESCRIPTOR.githubRuntime);
  });

  test("round-trips a refresh", () => {
    const request = {
      type: "workspace.change_request.refresh.request",
      requestId: "refresh-1",
      workspaceId: "ws-1",
    };
    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);

    const response = {
      type: "workspace.change_request.refresh.response",
      payload: {
        requestId: "refresh-1",
        changeRequest: { status: "error", message: "rate limited", last: CHANGE_REQUEST },
      },
    };
    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  });

  test("advertises support in server info, absent on older hosts", () => {
    const info = { status: "server_info", serverId: "server-1" };
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...info, features: { workspaceChangeRequest: true } })
        .features?.workspaceChangeRequest,
    ).toBe(true);
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...info, features: {} }).features
        ?.workspaceChangeRequest,
    ).toBeUndefined();
  });
});
