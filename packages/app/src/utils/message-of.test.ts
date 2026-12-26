import { describe, expect, it } from "vitest";
import { DaemonRpcError } from "@getpaseo/client";
import { messageOf } from "./message-of";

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
