import { describe, expect, it } from "vitest";
import { throngTurnOutcome } from "./provider.js";

const metadata = (outcome: string) => ({
  throng: {
    verdict: {
      schema: "throng.verdict/1",
      outcome,
      evidence: outcome === "verified_change" ? "proof" : "none",
      applied: outcome === "verified_change",
      exit_code: outcome === "verified_change" || outcome === "answered" ? 0 : 3,
      gates:
        outcome === "answered"
          ? []
          : [{ name: "proof", status: outcome === "verified_change" ? "pass" : "fail" }],
      proof:
        outcome === "answered"
          ? { kept: [], candidate_failures: [] }
          : {
              kept: ["acceptance"],
              candidate_failures: outcome === "verified_change" ? [] : ["acceptance"],
            },
    },
  },
});

describe("Throng ACP result", () => {
  it("accepts independently verified changes and ordinary answers", () => {
    expect(throngTurnOutcome(metadata("verified_change"))).toBeNull();
    expect(throngTurnOutcome(metadata("answered"))).toBeNull();
  });

  it("fails a turn without a verified change verdict", () => {
    expect(throngTurnOutcome(metadata("not_verified"))).toEqual({
      state: "failed",
      error: { message: "Throng did not verify the change (not verified)." },
    });
    expect(throngTurnOutcome(undefined)?.state).toBe("failed");
  });
});
