import { describe, expect, it } from "vitest";
import { DaemonRpcError } from "@getpaseo/client";
import type { AccessAccountEntry } from "@getpaseo/protocol/access";
import {
  messageOf,
  resolveAccessState,
  watchDirectory,
  type AccessSources,
  type Directory,
  type DirectorySource,
} from "./use-daemon-access";

type StatusData = NonNullable<AccessSources["statusData"]>;

function status(accountId: string): StatusData {
  return {
    requestId: "request-1",
    policy: { mode: "protected", relayRequiresAuth: false, updatedAt: "2026-12-19T00:00:00Z" },
    currentAccount: {
      id: accountId,
      kind: "user",
      label: accountId,
      avatarRevision: null,
      permissions: [],
    },
  };
}

function directory(
  epoch: number,
  overrides: Partial<NonNullable<AccessSources["directory"]>> = {},
) {
  return {
    epoch,
    snapshot: { accounts: [] },
    receivedAtMs: 1_000,
    error: null,
    ...overrides,
  };
}

function sources(overrides: Partial<AccessSources>): AccessSources {
  return { epoch: 1, statusData: undefined, statusError: null, directory: null, ...overrides };
}

describe("resolveAccessState", () => {
  it("is loading until both answers arrive", () => {
    expect(resolveAccessState(sources({ statusData: status("a") }))).toEqual({ status: "loading" });
    expect(resolveAccessState(sources({ directory: directory(1) }))).toEqual({ status: "loading" });
  });

  it("is ready with both answers", () => {
    expect(
      resolveAccessState(sources({ statusData: status("a"), directory: directory(1) })),
    ).toMatchObject({ status: "ready", currentAccount: { id: "a" }, directoryReceivedAtMs: 1_000 });
  });

  it("goes back to loading when a reconnect starts and the old directory is the only answer", () => {
    // Account A's directory arrived on connection 1; connection 2 signs in as account B.
    const afterReconnect = sources({ epoch: 2, statusData: undefined, directory: directory(1) });
    expect(resolveAccessState(afterReconnect)).toEqual({ status: "loading" });
    // B's status has arrived but A's successful directory is all there is: it is no answer for B.
    expect(resolveAccessState({ ...afterReconnect, statusData: status("b") })).toEqual({
      status: "loading",
    });
    const failed = directory(1, { error: "closed" });
    expect(
      resolveAccessState({ ...afterReconnect, statusData: status("b"), directory: failed }),
    ).toEqual({ status: "loading" });
  });

  it.each([
    ["status", sources({ statusError: new Error("denied"), directory: directory(1) }), "denied"],
    [
      "directory",
      sources({
        statusData: status("a"),
        directory: directory(1, { snapshot: null, error: "lost" }),
      }),
      "lost",
    ],
  ])("keeps a %s failure when the other answer arrives", (_name, input, message) => {
    expect(resolveAccessState(input)).toEqual({ status: "error", message });
  });

  it("stays ready when a refetch fails but the status is already known", () => {
    expect(
      resolveAccessState(
        sources({
          statusData: status("a"),
          statusError: new Error("blip"),
          directory: directory(1),
        }),
      ).status,
    ).toBe("ready");
  });
});

describe("messageOf", () => {
  it("prefers the message the host wrote for people", () => {
    const error = new DaemonRpcError({
      requestId: "r1",
      error: "Only owners can do that.",
      requestType: "access.policy.set.request",
      code: "forbidden",
    });
    expect(messageOf(error)).not.toContain("requestType");
    expect(messageOf(error)).toBe("Only owners can do that.");
  });

  it("falls back to the plain message", () => {
    expect(messageOf(new Error("offline"))).toBe("offline");
    expect(messageOf("boom")).toBe("boom");
  });
});

describe("watchDirectory", () => {
  it("tags answers with its connection and drops the ones that arrive after it closes", () => {
    let send: (accounts: AccessAccountEntry[]) => void = () => {};
    let released = false;
    let fail: (cause: unknown) => void = () => {};
    const source: DirectorySource = {
      observeAccessAccounts: (listener) => {
        send = (accounts) => listener({ accounts });
        return {
          subscribe: (handlers) => {
            fail = handlers.error;
            return () => {};
          },
          ready: new Promise(() => {}),
          release: () => {
            released = true;
          },
        };
      },
    };
    const seen: Directory[] = [];
    const stop = watchDirectory(source, 1, (published) => seen.push(published));
    send([]);
    expect(seen.map((published) => published.epoch)).toEqual([1]);

    fail(new Error("lost"));
    expect(seen.map((published) => published.error)).toEqual([null, "lost"]);

    stop();
    send([]);
    fail(new Error("late"));
    expect(seen).toHaveLength(2);
    expect(released).toBe(true);
  });
});
