import { describe, expect, it } from "vitest";
import { resolveHostConnectionAlert } from "./host-page";

describe("resolveHostConnectionAlert", () => {
  it("shows the fallback banner when offline with no refusal or connection error", () => {
    expect(resolveHostConnectionAlert({ helloRejection: null, lastError: null }, true)).toEqual({
      kind: "fallback",
    });
    expect(resolveHostConnectionAlert({ helloRejection: null, lastError: "   " }, true)).toEqual({
      kind: "fallback",
    });
  });

  it("shows the connection error instead of the fallback so alerts never stack", () => {
    expect(
      resolveHostConnectionAlert(
        { helloRejection: null, lastError: "  Transport closed (code 1006)  " },
        true,
      ),
    ).toEqual({ kind: "error", message: "Transport closed (code 1006)" });
  });

  it("prioritizes a host refusal over both lastError and the fallback", () => {
    const rejection = {
      code: "auth_required",
      reason: "Password required",
      retryable: false,
      accepts: ["password"],
    } as const;
    expect(
      resolveHostConnectionAlert(
        { helloRejection: rejection, lastError: "Transport closed" },
        true,
      ),
    ).toEqual({ kind: "refusal", rejection });
  });

  it("renders nothing when online without error or fallback", () => {
    expect(resolveHostConnectionAlert({ helloRejection: null, lastError: null }, false)).toEqual({
      kind: "none",
    });
  });
});
