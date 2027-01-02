import { describe, expect, it } from "vitest";
import { generateDeviceKeypair } from "../device-auth.js";
import { resolveHostClientConfig, type HostClientConfig } from "./host-target-config.js";

const listenerKey = generateDeviceKeypair().publicKeyB64;
const pairedKey = generateDeviceKeypair().publicKeyB64;
const dialer = { signingKey: generateDeviceKeypair(), serverId: "srv_dialer", label: "Laptop" };
const pin = `signingKey=${encodeURIComponent(listenerKey)}`;

type DialingHost = NonNullable<HostClientConfig["dialingHost"]>;
interface Options {
  dialingHost?: DialingHost;
  serverId?: string;
}

const paired: DialingHost = {
  ...dialer,
  pairedSigningKeyB64: (serverId) => (serverId === "srv_paired" ? pairedKey : undefined),
};

function hostAuthOf(query: string, options: Options = {}) {
  return resolveHostClientConfig({
    connection: `tcp://127.0.0.1:6767${query}`,
    config: { clientId: "cid_test", ...options },
  }).hostAuth;
}

/** The keys a listener must hold when it says it is `srv_paired`, and when it says another ID. */
function expectedKeys(query: string, options: Options) {
  const known = hostAuthOf(query, options)?.knownSigningKeysB64;
  return { paired: known?.("srv_paired"), other: known?.("srv_other") };
}

describe("how a link signs in as a host", () => {
  it("carries the link's token with this daemon's own identity", () => {
    expect(hostAuthOf(`?pair=token&${pin}`, { dialingHost: dialer })).toMatchObject({
      signingKey: dialer.signingKey,
      pairing: { token: "token", serverId: "srv_dialer", label: "Laptop" },
    });
  });

  it("sends a token only to the key its link names, and to the paired key if there is one", () => {
    const options = { dialingHost: paired };
    expect(expectedKeys(`?pair=token&${pin}`, options)).toEqual({
      paired: [pairedKey, listenerKey],
      other: [listenerKey],
    });
    expect(expectedKeys("?pair=token", options)).toEqual({ paired: [pairedKey], other: [] });
  });

  it("expects the paired key over the one in a link without a token", () => {
    const options = { dialingHost: paired, serverId: "srv_paired" };
    for (const query of ["", "?password=unused", `?${pin}`]) {
      expect(expectedKeys(query, options).paired).toEqual([pairedKey]);
      expect(hostAuthOf(query, options)).not.toHaveProperty("pairing");
    }
  });

  it("still expects the key of a host whose pairing ends while the client runs", () => {
    const keys = new Map([["srv_paired", pairedKey]]);
    const dialingHost = { ...dialer, pairedSigningKeyB64: (id: string) => keys.get(id) };
    const hostAuth = hostAuthOf("", { dialingHost, serverId: "srv_paired" });
    keys.clear();
    expect(hostAuth?.knownSigningKeysB64?.("srv_paired")).toEqual([pairedKey]);
  });

  it("is not used for a plain link to a host that is not paired", () => {
    const query = "?password=hunter2";
    expect(hostAuthOf(query, { dialingHost: paired })).toBeUndefined();
    expect(hostAuthOf(query, { dialingHost: paired, serverId: "srv_other" })).toBeUndefined();
    expect(hostAuthOf("")).toBeUndefined();
  });

  it("refuses a pairing link without this daemon's identity", () => {
    for (const query of ["?pair=token", `?${pin}`]) {
      expect(() => hostAuthOf(query)).toThrow("This link pairs two hosts");
    }
  });

  it("cuts a label the wire would refuse", () => {
    const named = { ...dialer, label: "x".repeat(200) };
    const hostAuth = hostAuthOf("?pair=token", { dialingHost: named });
    expect(hostAuth?.pairing?.label).toHaveLength(128);
  });
});
