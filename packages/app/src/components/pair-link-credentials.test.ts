import { encodeConnectionOffer } from "@getpaseo/protocol/connection-offer";
import { describe, expect, it } from "vitest";
import { PairingTargetTracker } from "./pair-link-credentials";

function offerLink(host: { serverId: string; daemonPublicKeyB64: string; invite?: string }) {
  const relay = { endpoint: "relay.example:443" };
  return `https://app.paseo.sh/#offer=${encodeConnectionOffer({ v: 2, relay, ...host })}`;
}

describe("pairing target password", () => {
  it("clears the password and hides its input when switching hosts", () => {
    const first = "relay://relay.example:443/srv_a?key=AAAA&ssl=true";
    const second = "relay://relay.example:443/srv_b?key=BBBB&ssl=true";
    const target = new PairingTargetTracker(first);
    expect(target.changeUrl("relay://relay.example:443/")).toBe(false);
    expect(target.changeUrl(second)).toBe(true);
    expect(target.changeUrl(second)).toBe(false);
  });

  it("keeps the password when a relay URI receives harmless whitespace", () => {
    const uri = "relay://relay.example:443/srv_a?key=AAAA&ssl=true";
    const target = new PairingTargetTracker(uri);
    expect(target.changeUrl(`${uri} `)).toBe(false);
  });

  it("recognizes a different host in an offer link after an incomplete edit", () => {
    const offer = offerLink({ serverId: "srv_b", daemonPublicKeyB64: "BBBB" });
    const target = new PairingTargetTracker("relay://relay.example:443/srv_a?key=AAAA");
    expect(target.changeUrl("https://app.paseo.sh/#offer=")).toBe(false);
    expect(target.changeUrl(offer)).toBe(true);
  });

  it("treats another invite for the same direct host as another link", () => {
    const first = "tcp://100.87.114.102:33367?invite=inv_a";
    const target = new PairingTargetTracker(first);
    expect(target.changeUrl(`${first} `)).toBe(false);
    expect(target.changeUrl("tcp://100.87.114.102:33367?invite=inv_b")).toBe(true);
    expect(target.changeUrl("tcp://100.87.114.103:33367?invite=inv_b")).toBe(true);
  });

  it("treats another invite for the same paired host as another link", () => {
    const invited = (invite: string) =>
      offerLink({ serverId: "srv_a", daemonPublicKeyB64: "AAAA", invite });
    const target = new PairingTargetTracker(invited("inv_a"));
    expect(target.changeUrl(invited("inv_a"))).toBe(false);
    expect(target.changeUrl(invited("inv_b"))).toBe(true);
  });

  it("treats the same host over plaintext and TLS as different hosts", () => {
    const target = new PairingTargetTracker("tcp://100.87.114.102:33367?invite=inv_a");
    expect(target.changeUrl("tcp://100.87.114.102:33367?ssl=true&invite=inv_a")).toBe(true);
    expect(target.changeUrl("tcp://100.87.114.102:33367?invite=inv_a")).toBe(true);
  });
});
