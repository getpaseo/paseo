import { describe, expect, it } from "vitest";
import { encodeConnectionOffer, parseConnectionOfferFromUrl } from "./connection-offer.js";
import { parseHostTarget } from "./host-target.js";
import { composeInviteLinks } from "./invite-links.js";

const offer = {
  v: 2 as const,
  serverId: "srv_test",
  daemonPublicKeyB64: "pubkey",
  relay: { endpoint: "relay.paseo.sh:443" },
};
const relayPairingUrl = `https://app.paseo.sh/#offer=${encodeConnectionOffer(offer)}`;

describe("composeInviteLinks", () => {
  it("carries the invite on every relay link and keeps the app origin", () => {
    const links = composeInviteLinks({ token: "tok", relayPairingUrl, directEndpoint: null });

    expect(parseConnectionOfferFromUrl(links.app!)?.invite).toBe("tok");
    expect(links.app).toMatch(/^https:\/\/app\.paseo\.sh\/#offer=/);
    expect(parseHostTarget(links.relay!)).toMatchObject({ kind: "socket", invite: "tok" });
    expect(links.relay).toMatch(/^relay:\/\/.*[?&]invite=tok(&|$)/);
    expect(links.direct).toBeUndefined();
  });

  it("offers a direct link for an address a teammate can reach", () => {
    const links = composeInviteLinks({
      token: "tok",
      relayPairingUrl: null,
      directEndpoint: { hostPort: "100.64.0.7:6767", useTls: false },
    });

    expect(links).toEqual({ direct: "tcp://100.64.0.7:6767?invite=tok" });
    expect(parseHostTarget(links.direct!)).toMatchObject({ kind: "socket", invite: "tok" });
  });

  it("keeps relay links and selects the first shareable direct address", () => {
    const links = composeInviteLinks({
      token: "tok",
      relayPairingUrl,
      directEndpoints: [
        { hostPort: "127.0.0.1:6767", useTls: false },
        { hostPort: "192.0.2.10:6797", useTls: false },
        { hostPort: "192.0.2.11:6797", useTls: false },
      ],
    });
    expect(links.direct).toBe("tcp://192.0.2.10:6797?invite=tok");
    expect(links.relay).toBeDefined();
  });

  it("keeps TLS on the direct link", () => {
    const links = composeInviteLinks({
      token: "tok",
      relayPairingUrl: null,
      directEndpoint: { hostPort: "daemon.example.org:443", useTls: true },
    });

    expect(links.direct).toBe("tcp://daemon.example.org:443?ssl=true&invite=tok");
    expect(parseHostTarget(links.direct!)).toMatchObject({
      url: "wss://daemon.example.org/ws",
      invite: "tok",
    });
  });

  it("writes an IPv6 address with one pair of brackets", () => {
    const links = composeInviteLinks({
      token: "tok",
      relayPairingUrl: null,
      directEndpoint: { hostPort: "[2001:db8::7]:6767", useTls: false },
    });

    expect(parseHostTarget(links.direct!)).toMatchObject({
      url: "ws://[2001:db8::7]:6767/ws",
      invite: "tok",
    });
  });

  it.each([
    "127.0.0.1:6767",
    "localhost:6767",
    "[::1]:6767",
    "0.0.0.0:6767",
    "[::]:6767",
    "[0:0:0:0:0:0:0:0]:6767",
    "[::ffff:127.0.0.1]:6767",
    "[::ffff:0.0.0.0]:6767",
    "/run/paseo.sock",
  ])("omits the direct link for %s", (hostPort) => {
    expect(
      composeInviteLinks({
        token: "tok",
        relayPairingUrl: null,
        directEndpoint: { hostPort, useTls: false },
      }),
    ).toEqual({});
  });

  it("has no links when there is no address", () => {
    expect(
      composeInviteLinks({ token: "tok", relayPairingUrl: null, directEndpoint: null }),
    ).toEqual({});
  });

  it("has no direct link for an unbracketed IPv6 address instead of throwing", () => {
    expect(
      composeInviteLinks({
        token: "tok",
        relayPairingUrl: null,
        directEndpoint: { hostPort: "2001:db8::7:6767", useTls: false },
      }),
    ).toEqual({});
  });

  it("has no relay links when the pairing URL carries no offer fragment", () => {
    const withoutFragment = composeInviteLinks({
      token: "tok",
      relayPairingUrl: "https://app.paseo.sh/",
      directEndpoint: null,
    });
    expect(withoutFragment).toEqual({});
  });
});
