import { describe, expect, it } from "vitest";
import { encodeConnectionOffer, parseConnectionOfferFromUrl } from "./connection-offer.js";
import { parseHostTarget } from "./host-target.js";
import { composeInviteLinks, extractDaemonDirectEndpoints } from "./invite-links.js";

const offer = {
  v: 2 as const,
  serverId: "srv_test",
  daemonPublicKeyB64: "pubkey",
  relay: { endpoint: "relay.paseo.sh:443" },
};
const relayPairingUrl = `https://app.paseo.sh/#offer=${encodeConnectionOffer(offer)}`;

describe("extractDaemonDirectEndpoints", () => {
  it("returns empty endpoints when status is missing", () => {
    expect(extractDaemonDirectEndpoints(undefined)).toEqual({
      directEndpoints: [],
      tailscaleEndpoint: null,
    });
  });

  it("extracts main and listening extra addresses, skips waiting listeners, and keeps Tailscale separate", () => {
    expect(
      extractDaemonDirectEndpoints({
        listen: "127.0.0.1:6767",
        extraListeners: [
          { address: "192.0.2.11:6767", state: "waiting" },
          { address: "192.0.2.10:6767", state: "listening" },
          { address: "192.0.2.10:6767", state: "listening" },
          { address: "192.0.2.12:6767", state: "listening" },
          { address: "100.64.0.7:6767", state: "listening" },
        ],
        tailscale: { address: "100.64.0.7:6767", state: "on" },
      }),
    ).toEqual({
      directEndpoints: [
        { hostPort: "127.0.0.1:6767", useTls: false },
        { hostPort: "192.0.2.10:6767", useTls: false },
        { hostPort: "192.0.2.12:6767", useTls: false },
      ],
      tailscaleEndpoint: { hostPort: "100.64.0.7:6767", useTls: false },
    });
  });

  it("keeps Tailscale when main listen is 0.0.0.0 with no extra listeners", () => {
    expect(
      extractDaemonDirectEndpoints({
        listen: "0.0.0.0:6767",
        extraListeners: [],
        tailscale: { address: "100.64.0.7:6767", state: "on" },
      }),
    ).toEqual({
      directEndpoints: [{ hostPort: "0.0.0.0:6767", useTls: false }],
      tailscaleEndpoint: { hostPort: "100.64.0.7:6767", useTls: false },
    });
  });

  it.each([
    "/tmp/paseo.sock,192.0.2.10:6797",
    "paseo.sock,192.0.2.10:6797",
    "unix:///tmp/paseo.sock,192.0.2.10:6797",
    "unix://paseo.sock,192.0.2.10:6797",
    "~/paseo.sock,192.0.2.10:6797",
    "\\\\.\\pipe\\paseo,192.0.2.10:6797",
    "pipe://paseo,192.0.2.10:6797",
  ])("treats %s as a non-TCP socket or pipe path", (listen) => {
    expect(extractDaemonDirectEndpoints({ listen })).toEqual({
      directEndpoints: [],
      tailscaleEndpoint: null,
    });
  });

  it.each(["unavailable", "off", "waiting"])("omits Tailscale while its state is %s", (state) => {
    expect(
      extractDaemonDirectEndpoints({
        listen: "127.0.0.1:6767",
        tailscale: { address: "100.64.0.7:6767", state },
      }).tailscaleEndpoint,
    ).toBeNull();
  });
});

describe("composeInviteLinks", () => {
  it("carries the invite on every relay link and keeps the app origin", () => {
    const links = composeInviteLinks({ token: "tok", relayPairingUrl, directEndpoints: [] });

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
      directEndpoints: [{ hostPort: "100.64.0.7:6767", useTls: false }],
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

  it("falls back to Tailscale after an unspecified address", () => {
    const links = composeInviteLinks({
      token: "tok",
      relayPairingUrl: null,
      directEndpoints: [
        { hostPort: "0.0.0.0:6767", useTls: false },
        { hostPort: "100.64.0.7:6767", useTls: false },
      ],
    });
    expect(links).toEqual({ direct: "tcp://100.64.0.7:6767?invite=tok" });
  });

  it("keeps TLS on the direct link", () => {
    const links = composeInviteLinks({
      token: "tok",
      relayPairingUrl: null,
      directEndpoints: [{ hostPort: "daemon.example.org:443", useTls: true }],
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
      directEndpoints: [{ hostPort: "[2001:db8::7]:6767", useTls: false }],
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
        directEndpoints: [{ hostPort, useTls: false }],
      }),
    ).toEqual({});
  });

  it("has no links when there is no address", () => {
    expect(
      composeInviteLinks({ token: "tok", relayPairingUrl: null, directEndpoints: [] }),
    ).toEqual({});
  });

  it("has no direct link for an unbracketed IPv6 address instead of throwing", () => {
    expect(
      composeInviteLinks({
        token: "tok",
        relayPairingUrl: null,
        directEndpoints: [{ hostPort: "2001:db8::7:6767", useTls: false }],
      }),
    ).toEqual({});
  });

  it("has no relay links when the pairing URL carries no offer fragment", () => {
    const withoutFragment = composeInviteLinks({
      token: "tok",
      relayPairingUrl: "https://app.paseo.sh/",
      directEndpoints: [],
    });
    expect(withoutFragment).toEqual({});
  });
});
