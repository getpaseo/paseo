import { describe, expect, it } from "vitest";
import { accessStatusQueryKey } from "./use-daemon-access";

describe("accessStatusQueryKey", () => {
  it("starts a new status entry for every connection to the same host", () => {
    // A reconnect can sign in as another account, so the previous session's status must not answer.
    expect(accessStatusQueryKey("host", 1)).not.toEqual(accessStatusQueryKey("host", 2));
  });

  it("keeps one entry per host within a connection", () => {
    expect(accessStatusQueryKey("host", 1)).toEqual(accessStatusQueryKey("host", 1));
    expect(accessStatusQueryKey("host", 1)).not.toEqual(accessStatusQueryKey("other", 1));
  });
});
