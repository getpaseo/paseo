import { describe, expect, it } from "vitest";
import {
  deriveRelayRouteId,
  formatRelayPreimageAuthHeader,
  generateRelayRouteSecret,
  isPreimageRouteId,
  isReservedRelayRouteId,
  parseAndVerifyRelayPreimageAuth,
} from "./route-auth.js";

// Frozen cross-language test vector (must match Elixir PaseoRelay.Admission byte-for-byte).
const ZERO_SECRET_B64URL = "A".repeat(43); // 0x00 * 32
const ZERO_ROUTE_ID = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
const ZERO_AUTH_HEADER = `Bearer preimage.v1.${ZERO_SECRET_B64URL}`;

describe("route-auth", () => {
  it("matches the frozen cross-language 0x00*32 test vector", () => {
    expect(deriveRelayRouteId(ZERO_SECRET_B64URL)).toBe(ZERO_ROUTE_ID);
    expect(formatRelayPreimageAuthHeader(ZERO_SECRET_B64URL)).toBe(ZERO_AUTH_HEADER);
    expect(parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, ZERO_AUTH_HEADER)).toEqual({
      ok: true,
      tier: "anonymous",
    });
  });

  it("generates 43-char unpadded base64url secrets and valid 55-char rt-* route IDs", () => {
    const secret = generateRelayRouteSecret();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const routeId = deriveRelayRouteId(secret);
    expect(routeId).toHaveLength(55);
    expect(isPreimageRouteId(routeId)).toBe(true);
    expect(isReservedRelayRouteId(routeId)).toBe(true);

    const header = formatRelayPreimageAuthHeader(secret);
    expect(parseAndVerifyRelayPreimageAuth(routeId, header)).toEqual({
      ok: true,
      tier: "anonymous",
    });
  });

  it("distinguishes preimage route IDs from reserved rt- prefix and legacy IDs", () => {
    expect(isPreimageRouteId(ZERO_ROUTE_ID)).toBe(true);
    expect(isReservedRelayRouteId(ZERO_ROUTE_ID)).toBe(true);

    expect(isPreimageRouteId("rt-bad")).toBe(false);
    expect(isPreimageRouteId(`rt-${"A".repeat(52)}`)).toBe(false);
    expect(isPreimageRouteId(`rt-${"a".repeat(51)}`)).toBe(false);
    expect(isPreimageRouteId(`rt-${"a".repeat(53)}`)).toBe(false);
    expect(isPreimageRouteId(`rt-${"1".repeat(52)}`)).toBe(false);

    expect(isReservedRelayRouteId("rt-bad")).toBe(true);
    expect(isReservedRelayRouteId("rt-")).toBe(true);
    expect(isReservedRelayRouteId("RT-bad")).toBe(true);
    expect(isReservedRelayRouteId("Rt-bad")).toBe(true);
    expect(isReservedRelayRouteId("rT-bad")).toBe(true);
    expect(isReservedRelayRouteId("srv_legacy123")).toBe(false);
    expect(isPreimageRouteId("srv_legacy123")).toBe(false);
  });

  it("allows legacy non-rt- routes without auth", () => {
    expect(parseAndVerifyRelayPreimageAuth("srv_legacy123", undefined)).toEqual({
      ok: true,
      tier: "legacy",
    });
    expect(parseAndVerifyRelayPreimageAuth("srv_legacy123", null)).toEqual({
      ok: true,
      tier: "legacy",
    });
  });

  it("accepts case-insensitive Bearer prefix", () => {
    expect(
      parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, `bearer preimage.v1.${ZERO_SECRET_B64URL}`),
    ).toEqual({ ok: true, tier: "anonymous" });
    expect(
      parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, `BEARER preimage.v1.${ZERO_SECRET_B64URL}`),
    ).toEqual({ ok: true, tier: "anonymous" });
  });

  it("rejects missing or blank Authorization headers for rt-* routes with missing_auth", () => {
    expect(parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, undefined)).toEqual({
      ok: false,
      reason: "missing_auth",
    });
    expect(parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, null)).toEqual({
      ok: false,
      reason: "missing_auth",
    });
    expect(parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, "")).toEqual({
      ok: false,
      reason: "missing_auth",
    });
    expect(parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, "   ")).toEqual({
      ok: false,
      reason: "missing_auth",
    });
  });

  it.each([
    ["non-Bearer scheme", `Basic ${ZERO_SECRET_B64URL}`],
    ["missing token", "Bearer "],
    ["leading whitespace in token", `Bearer  preimage.v1.${ZERO_SECRET_B64URL}`],
    ["trailing whitespace in token", `Bearer preimage.v1.${ZERO_SECRET_B64URL} `],
    ["embedded whitespace in token", `Bearer preimage.v1.${ZERO_SECRET_B64URL.slice(0, 10)} rest`],
    [
      "duplicate Authorization headers joined with comma",
      `Bearer preimage.v1.${ZERO_SECRET_B64URL}, Bearer preimage.v1.${ZERO_SECRET_B64URL}`,
    ],
    ["wrong version tag", `Bearer preimage.v2.${ZERO_SECRET_B64URL}`],
    ["wrong scheme tag", `Bearer grant.v1.${ZERO_SECRET_B64URL}`],
    ["extra dot segment", `Bearer preimage.v1.${ZERO_SECRET_B64URL}.extra`],
    ["padded base64url", `Bearer preimage.v1.${"A".repeat(42)}=`],
    ["short secret", `Bearer preimage.v1.${"A".repeat(42)}`],
    ["non-canonical base64url trailing bits", `Bearer preimage.v1.${"A".repeat(42)}B`],
    ["non-base64url characters", `Bearer preimage.v1.${"A".repeat(42)}+`],
  ])("rejects %s with invalid_auth", (_label, header) => {
    expect(parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, header)).toEqual({
      ok: false,
      reason: "invalid_auth",
    });
  });

  it("rejects mismatched preimage secret for a valid rt-* route with route_denied", () => {
    const otherSecret = generateRelayRouteSecret();
    const otherHeader = formatRelayPreimageAuthHeader(otherSecret);
    expect(parseAndVerifyRelayPreimageAuth(ZERO_ROUTE_ID, otherHeader)).toEqual({
      ok: false,
      reason: "route_denied",
    });
  });

  it.each([
    "rt-",
    "rt-bad",
    "RT-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq",
    "Rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq",
    "rT-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq",
    `rt-${"A".repeat(52)}`,
    `rt-${"a".repeat(51)}`,
    `rt-${"a".repeat(53)}`,
    `rt-${"1".repeat(52)}`,
  ])("rejects bad-grammar rt-* route %s with route_denied (never legacy)", (badRouteId) => {
    expect(parseAndVerifyRelayPreimageAuth(badRouteId, ZERO_AUTH_HEADER)).toEqual({
      ok: false,
      reason: "route_denied",
    });
    expect(parseAndVerifyRelayPreimageAuth(badRouteId, undefined)).toEqual({
      ok: false,
      reason: "route_denied",
    });
  });

  it("throws when deriving routeId or formatting header from an invalid secret", () => {
    expect(() => deriveRelayRouteId("not-valid")).toThrow();
    expect(() => deriveRelayRouteId(`${"A".repeat(42)}B`)).toThrow();
    expect(() => formatRelayPreimageAuthHeader("not-valid")).toThrow();
  });
});
