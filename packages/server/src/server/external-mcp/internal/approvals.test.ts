import { afterEach, describe, expect, test } from "vitest";
import { Approvals, ApprovalLimitError } from "./approvals.js";
import type { AuthorizationRequest } from "./oauth.js";

const REQUEST: AuthorizationRequest = {
  client: { clientId: "client", name: "Test App", redirectUris: ["https://app.example/cb"] },
  redirectUri: "https://app.example/cb",
  codeChallenge: "c".repeat(43),
  state: "s",
  resource: "http://127.0.0.1:6770/mcp",
  issuer: "http://127.0.0.1:6770",
};

describe("Approvals", () => {
  let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  const approvals = new Approvals(() => new Date(nowMs));

  afterEach(() => {
    approvals.dispose();
    nowMs = Date.parse("2026-01-01T00:00:00.000Z");
  });

  test("the owner's decision reaches the browser that holds the key", () => {
    const { browserKey, approval } = approvals.open(REQUEST);
    expect(approval).toMatchObject({ clientName: "Test App", redirectHost: "app.example" });
    expect(approval.verificationCode).toMatch(/^\d{3}-\d{3}$/);
    expect(approvals.list().map((entry) => entry.id)).toEqual([approval.id]);

    expect(approvals.decide(approval.id, { kind: "approve", permissions: ["daemon.read"] })).toBe(
      true,
    );
    expect(approvals.find(browserKey)?.outcome).toEqual({
      state: "approved",
      permissions: ["daemon.read"],
    });
    expect(approvals.list()).toEqual([]);
    expect(approvals.decide(approval.id, { kind: "deny" })).toBe(false);
    approvals.finish(browserKey);
    expect(approvals.find(browserKey)).toBeNull();
  });

  test("a sign-in expires after three minutes", () => {
    const { browserKey, approval } = approvals.open(REQUEST);
    nowMs += 3 * 60_000;
    expect(approvals.decide(approval.id, { kind: "deny" })).toBe(false);
    expect(approvals.find(browserKey)).toBeNull();
  });

  test("approval codes are single use and forgive look-alike characters", () => {
    const { code } = approvals.createCode(["workspace.read"]);
    const first = approvals.open(REQUEST);
    const typed = code.toLowerCase().replace("-", " ").replaceAll("1", "l").replaceAll("0", "o");
    expect(approvals.redeemCode(first.browserKey, typed)).toBe("approved");
    expect(approvals.find(first.browserKey)?.outcome).toEqual({
      state: "approved",
      permissions: ["workspace.read"],
    });
    const second = approvals.open(REQUEST);
    expect(approvals.redeemCode(second.browserKey, code)).toBe("invalid");
  });

  test("approval codes expire after ten minutes", () => {
    const { code } = approvals.createCode(["workspace.read"]);
    nowMs += 10 * 60_000;
    const { browserKey } = approvals.open(REQUEST);
    expect(approvals.redeemCode(browserKey, code)).toBe("invalid");
  });

  test("five wrong codes deny the sign-in", () => {
    const { browserKey } = approvals.open(REQUEST);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(approvals.redeemCode(browserKey, "AAAAA-AAAAA")).toBe("invalid");
    }
    expect(approvals.redeemCode(browserKey, "AAAAA-AAAAA")).toBe("locked");
    expect(approvals.find(browserKey)?.outcome).toEqual({
      state: "denied",
      reason: "too_many_attempts",
    });
  });

  test("limits waiting sign-ins and open codes", () => {
    for (let index = 0; index < 20; index += 1) approvals.open(REQUEST);
    expect(() => approvals.open(REQUEST)).toThrow(ApprovalLimitError);
    for (let index = 0; index < 10; index += 1) approvals.createCode(["daemon.read"]);
    expect(() => approvals.createCode(["daemon.read"])).toThrow(ApprovalLimitError);
  });
});
