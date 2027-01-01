import { describe, expect, test } from "vitest";
import { z } from "zod";

import {
  CheckoutStatusResponseSchema,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
} from "./messages.js";

// What a client released before these fields existed parses. Frozen on purpose: do not
// rebuild it from the current schemas.
const ReleasedCheckoutErrorSchema = z.object({
  code: z.enum(["NOT_GIT_REPO", "NOT_ALLOWED", "MERGE_CONFLICT", "UNKNOWN"]),
  message: z.string(),
});
const ReleasedMutationPayloadSchema = z.object({
  cwd: z.string(),
  success: z.boolean(),
  error: ReleasedCheckoutErrorSchema.nullable(),
  requestId: z.string(),
});

const olderDaemonStatus = {
  cwd: "/repo",
  requestId: "status",
  error: null,
  isGit: true as const,
  isPaseoOwnedWorktree: false as const,
  repoRoot: "/repo",
  currentBranch: "feature",
  isDirty: false,
  baseRef: "main",
  aheadBehind: null,
  aheadOfOrigin: null,
  behindOfOrigin: null,
  hasRemote: true,
  remoteUrl: null,
  mainRepoRoot: null,
};

describe("checkout remote operation requests", () => {
  test.each(["checkout.fetch", "checkout.sync"])("%s round-trips", (name) => {
    const request = { type: `${name}.request`, cwd: "/repo", requestId: "r1" };
    expect(SessionInboundMessageSchema.parse(request)).toEqual(request);

    const response = {
      type: `${name}.response`,
      payload: {
        cwd: "/repo",
        success: true,
        summary: "Already up to date.",
        output: "From origin",
        error: null,
        requestId: "r1",
      },
    };
    expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);

    const { summary: _summary, output: _output, ...required } = response.payload;
    const minimal = { type: response.type, payload: required };
    expect(SessionOutboundMessageSchema.parse(minimal)).toEqual(minimal);
  });

  test("pull and push carry their options, and older clients still omit them", () => {
    const pull = { type: "checkout_pull_request", cwd: "/repo", requestId: "r1" };
    const push = { type: "checkout_push_request", cwd: "/repo", requestId: "r2" };
    expect(SessionInboundMessageSchema.parse(pull)).toEqual(pull);
    expect(SessionInboundMessageSchema.parse(push)).toEqual(push);
    expect(SessionInboundMessageSchema.parse({ ...pull, rebase: true })).toEqual({
      ...pull,
      rebase: true,
    });
    expect(SessionInboundMessageSchema.parse({ ...push, forceWithLease: true })).toEqual({
      ...push,
      forceWithLease: true,
    });
  });
});

describe("checkout command output", () => {
  test.each(["checkout_commit_response", "checkout_pull_response", "checkout_push_response"])(
    "%s carries output that an older client ignores",
    (type) => {
      const succeeded = {
        type,
        payload: { cwd: "/repo", success: true, output: "done", error: null, requestId: "r1" },
      };
      const failed = {
        type,
        payload: {
          cwd: "/repo",
          success: false,
          error: { code: "UNKNOWN", message: "Push rejected", output: "! [rejected]" },
          requestId: "r1",
        },
      };
      expect(SessionOutboundMessageSchema.parse(succeeded)).toEqual(succeeded);
      expect(SessionOutboundMessageSchema.parse(failed)).toEqual(failed);

      expect(ReleasedMutationPayloadSchema.parse(succeeded.payload)).toEqual({
        cwd: "/repo",
        success: true,
        error: null,
        requestId: "r1",
      });
      expect(ReleasedMutationPayloadSchema.parse(failed.payload).error).toEqual({
        code: "UNKNOWN",
        message: "Push rejected",
      });
    },
  );
});

describe("checkout status", () => {
  test("carries the short SHA, conflicts and fetch state", () => {
    const payload = {
      ...olderDaemonStatus,
      headShortSha: "a1b2c3d",
      hasConfiguredRemote: true,
      hasConflicts: true,
      conflictedCount: 2,
      fetchState: {
        status: "paused-auth" as const,
        lastFetchedAt: "2026-12-28T00:00:00.000Z",
        lastError: "Permission denied (publickey).",
      },
    };
    const message = { type: "checkout_status_response" as const, payload };
    expect(CheckoutStatusResponseSchema.parse(message)).toEqual(message);
  });

  test("still parses from a daemon that predates those fields", () => {
    const message = { type: "checkout_status_response" as const, payload: olderDaemonStatus };
    expect(CheckoutStatusResponseSchema.parse(message)).toEqual(message);
  });
});

test("checkoutRemoteOps is advertised only by daemons that support it", () => {
  const info = { status: "server_info" as const, serverId: "srv_1" };
  expect(ServerInfoStatusPayloadSchema.parse(info).features?.checkoutRemoteOps).toBeUndefined();
  expect(
    ServerInfoStatusPayloadSchema.parse({ ...info, features: { checkoutRemoteOps: true } }).features
      ?.checkoutRemoteOps,
  ).toBe(true);
});
