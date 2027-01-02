import { describe, expect, it } from "vitest";
import { generateDeviceKeypair } from "../device-auth.js";
import { resolveHostClientConfig } from "./host-target-config.js";

const listenerKey = generateDeviceKeypair().publicKeyB64;
const pairedKey = generateDeviceKeypair().publicKeyB64;
const dialer = { signingKey: generateDeviceKeypair(), serverId: "srv_dialer", label: "Laptop" };
const pin = `signingKey=${encodeURIComponent(listenerKey)}`;

function hostAuthOf(
  query: string,
  dialingHost?: Parameters<typeof resolveHostClientConfig>[1]["dialingHost"],
) {
  const link = `tcp://127.0.0.1:6767${query}`;
  return resolveHostClientConfig(link, { clientId: "cid_test", dialingHost }).hostAuth;
}

describe("how a link signs in as a host", () => {
  it("carries the link's token with this daemon's own identity", () => {
    expect(hostAuthOf(`?pair=token&${pin}`, dialer)).toEqual({
      signingKey: dialer.signingKey,
      listenerSigningKeysB64: [listenerKey],
      pairing: { token: "token", serverId: "srv_dialer", label: "Laptop" },
    });
  });

  it("accepts a token without a key to expect", () => {
    expect(hostAuthOf("?pair=token", dialer)).toMatchObject({
      listenerSigningKeysB64: [],
      pairing: { token: "token" },
    });
  });

  it("expects the paired key over the one in the link", () => {
    const paired = { ...dialer, pairedSigningKeyB64: pairedKey };
    for (const query of ["", "?password=unused", `?${pin}`]) {
      expect(hostAuthOf(query, paired)).toEqual({
        signingKey: dialer.signingKey,
        listenerSigningKeysB64: [pairedKey],
      });
    }
  });

  it("expects the paired key and the one in the link when the link has a token", () => {
    const paired = { ...dialer, pairedSigningKeyB64: pairedKey };
    expect(hostAuthOf(`?pair=token&${pin}`, paired)?.listenerSigningKeysB64).toEqual([
      pairedKey,
      listenerKey,
    ]);
    expect(hostAuthOf("?pair=token", paired)?.listenerSigningKeysB64).toEqual([pairedKey]);
  });

  it("is not used for a plain link to a host that is not paired", () => {
    expect(hostAuthOf("?password=hunter2", dialer)).toBeUndefined();
    expect(hostAuthOf("")).toBeUndefined();
  });

  it("refuses a pairing link without this daemon's identity", () => {
    for (const query of ["?pair=token", `?${pin}`]) {
      expect(() => hostAuthOf(query)).toThrow("This link pairs two hosts");
    }
  });

  it("cuts a label the wire would refuse", () => {
    const named = { ...dialer, label: "x".repeat(200) };
    expect(hostAuthOf("?pair=token", named)?.pairing?.label).toHaveLength(128);
  });
});
