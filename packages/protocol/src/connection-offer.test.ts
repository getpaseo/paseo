import { describe, expect, it } from "vitest";

import {
  ConnectionOfferSchema,
  ConnectionOfferV2Schema,
  ConnectionOfferV3Schema,
  decodeOfferFragmentPayload,
  encodeConnectionOffer,
  parseConnectionOffer,
  parseConnectionOfferFromUrl,
} from "./connection-offer.js";

const VALID_ROUTE_ID = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";

function encodeBase64UrlNoPadUtf8(input: string): string {
  return Buffer.from(input, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

describe("connection offer", () => {
  it("decodes base64url JSON payloads", () => {
    const payload = {
      v: 2,
      serverId: "server-123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.paseo.sh:443" },
    };

    expect(decodeOfferFragmentPayload(encodeBase64UrlNoPadUtf8(JSON.stringify(payload)))).toEqual(
      payload,
    );
  });

  it("parses connection offers from QR-style URLs", () => {
    const offer = ConnectionOfferSchema.parse({
      v: 2,
      serverId: "server-123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.paseo.sh:443" },
    });
    const encoded = encodeBase64UrlNoPadUtf8(JSON.stringify(offer));

    expect(parseConnectionOfferFromUrl(`https://app.paseo.sh/#offer=${encoded}`)).toEqual(offer);
  });

  it("leaves relay TLS unset when absent", () => {
    expect(
      ConnectionOfferSchema.parse({
        v: 2,
        serverId: "server-123",
        daemonPublicKeyB64: "pubkey",
        relay: { endpoint: "relay.example.com:80" },
      }),
    ).toEqual({
      v: 2,
      serverId: "server-123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.example.com:80" },
    });
  });

  it("round-trips relay TLS in offers without rejecting extra relay fields", () => {
    const offer = ConnectionOfferSchema.parse({
      v: 2,
      serverId: "server-123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.example.com:443", useTls: true, extra: "future" },
    });
    const encoded = encodeBase64UrlNoPadUtf8(JSON.stringify(offer));

    expect(parseConnectionOfferFromUrl(`https://app.paseo.sh/#offer=${encoded}`)).toEqual({
      v: 2,
      serverId: "server-123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.example.com:443", useTls: true },
    });
  });

  it("returns null when the URL has no offer fragment", () => {
    expect(parseConnectionOfferFromUrl("https://app.paseo.sh/pair")).toBeNull();
  });

  it("keeps v: 2 encoding byte-identical to JSON base64url", () => {
    const v2 = ConnectionOfferV2Schema.parse({
      v: 2,
      serverId: "srv_legacy",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      minimumSecurityMode: "protected",
    });

    const encoded = encodeConnectionOffer(v2);
    expect(encoded).toBe(encodeBase64UrlNoPadUtf8(JSON.stringify(v2)));
    expect(parseConnectionOffer(decodeOfferFragmentPayload(encoded))).toEqual(v2);
  });

  it("encodes and parses v: 3 offers with routeId and optional security mode", () => {
    const v3 = ConnectionOfferV3Schema.parse({
      v: 3,
      serverId: "srv_123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId: VALID_ROUTE_ID },
      minimumSecurityMode: "protected",
    });

    const encoded = encodeConnectionOffer(v3);
    expect(parseConnectionOfferFromUrl(`https://app.paseo.sh/#offer=${encoded}`)).toEqual(v3);
    expect(ConnectionOfferSchema.parse(decodeOfferFragmentPayload(encoded))).toEqual(v3);
  });

  it("encodes and parses v: 2 and v: 3 offers with optional invite", () => {
    const v2WithInvite = ConnectionOfferV2Schema.parse({
      v: 2,
      serverId: "srv_123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.paseo.sh:443", useTls: true },
      invite: "inv_token_v2",
    });
    expect(v2WithInvite.invite).toBe("inv_token_v2");
    const encodedV2 = encodeConnectionOffer(v2WithInvite);
    expect(parseConnectionOfferFromUrl(`https://app.paseo.sh/#offer=${encodedV2}`)).toEqual(
      v2WithInvite,
    );

    const v3WithInvite = ConnectionOfferV3Schema.parse({
      v: 3,
      serverId: "srv_123",
      daemonPublicKeyB64: "pubkey",
      relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId: VALID_ROUTE_ID },
      minimumSecurityMode: "protected",
      invite: "inv_token_v3",
    });
    expect(v3WithInvite.invite).toBe("inv_token_v3");
    const encodedV3 = encodeConnectionOffer(v3WithInvite);
    expect(parseConnectionOfferFromUrl(`https://app.paseo.sh/#offer=${encodedV3}`)).toEqual(
      v3WithInvite,
    );
  });

  it.each(["", "srv_not_a_route", "rt-bad", `rt-${"A".repeat(52)}`, `rt-${"a".repeat(51)}`])(
    "rejects invalid v: 3 routeId %j",
    (badRouteId) => {
      const invalid = {
        v: 3,
        serverId: "srv_123",
        daemonPublicKeyB64: "pubkey",
        relay: { endpoint: "relay.paseo.sh:443", routeId: badRouteId },
      };
      expect(() => ConnectionOfferSchema.parse(invalid)).toThrow();
      expect(() => parseConnectionOffer(invalid)).toThrow();
    },
  );

  it.each([
    { v: 2, relay: { endpoint: "relay.paseo.sh:443", useTls: true } },
    { v: 3, relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId: VALID_ROUTE_ID } },
  ])("round-trips a host pairing through a v$v offer", (version) => {
    const offer = ConnectionOfferSchema.parse({
      ...version,
      serverId: "srv_123",
      daemonPublicKeyB64: "pubkey",
      pair: "pair_secret",
      signingKeyB64: Buffer.alloc(32, 251).toString("base64"),
    });
    expect(offer).toMatchObject({ pair: "pair_secret", signingKeyB64: expect.any(String) });
    const url = `https://app.paseo.sh/#offer=${encodeConnectionOffer(offer)}`;
    expect(parseConnectionOfferFromUrl(url)).toEqual(offer);
  });
});
