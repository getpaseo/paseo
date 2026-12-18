import { describe, expect, it } from "vitest";
import {
  encodeConnectionOffer,
  parseConnectionOfferFromUrl,
} from "@getpaseo/protocol/connection-offer";
import { parseHostTarget } from "@getpaseo/protocol/host-target";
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
    const links = composeInviteLinks({ token: "tok", relayPairingUrl, tcpEndpoint: null });

    expect(parseConnectionOfferFromUrl(links.app!)?.invite).toBe("tok");
    expect(links.app).toMatch(/^https:\/\/app\.paseo\.sh\/#offer=/);
    expect(parseHostTarget(links.relay!)).toMatchObject({ kind: "socket", invite: "tok" });
    expect(links.direct).toBeUndefined();
  });

  it("offers a direct link for an address a teammate can reach", () => {
    const links = composeInviteLinks({
      token: "tok",
      relayPairingUrl: null,
      tcpEndpoint: "100.64.0.7:6767",
    });

    expect(links).toEqual({ direct: "tcp://100.64.0.7:6767?invite=tok" });
    expect(parseHostTarget(links.direct!)).toMatchObject({ kind: "socket", invite: "tok" });
  });

  it.each(["127.0.0.1:6767", "localhost:6767", "[::1]:6767", "0.0.0.0:6767", "/run/paseo.sock"])(
    "omits the direct link for %s",
    (tcpEndpoint) => {
      expect(composeInviteLinks({ token: "tok", relayPairingUrl: null, tcpEndpoint })).toEqual({});
    },
  );

  it("has no links when there is no address", () => {
    expect(composeInviteLinks({ token: "tok", relayPairingUrl: null, tcpEndpoint: null })).toEqual(
      {},
    );
  });
});
