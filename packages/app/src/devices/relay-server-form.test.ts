import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import {
  describeRelayServerForm,
  savedRelayServerDraft,
  type RelayServerDraft,
} from "./relay-server-form";

const HOSTED: DaemonRelayStatus = {
  enabled: true,
  endpoint: "relay.paseo.sh:443",
  publicEndpoint: "relay.paseo.sh:443",
  useTls: true,
  publicUseTls: true,
  state: "connected",
};
const OWN: DaemonRelayStatus = {
  ...HOSTED,
  endpoint: "relay.example.com:443",
  publicEndpoint: "relay.example.com:443",
};
/** The host dials the relay inside its network, and other devices reach it from outside. */
const SPLIT: DaemonRelayStatus = {
  ...HOSTED,
  endpoint: "10.0.0.5:8080",
  useTls: false,
  publicEndpoint: "relay.example.com:443",
};
const PUBLIC_LOCK = {
  publicEndpointLockedBy: "launch",
  publicEndpointLockedBySource: "PASEO_RELAY_PUBLIC_ENDPOINT",
} as const;

function edit(status: DaemonRelayStatus, change: Partial<RelayServerDraft> = {}) {
  return describeRelayServerForm(status, { ...savedRelayServerDraft(status), ...change });
}

describe("opening the form", () => {
  it.each([
    { name: "the hosted relay", status: HOSTED, draft: ["default", "", ""] },
    { name: "a custom relay", status: OWN, draft: ["custom", "relay.example.com:443", ""] },
    {
      name: "two addresses",
      status: SPLIT,
      draft: ["custom", "ws://10.0.0.5:8080", "relay.example.com:443"],
    },
    {
      name: "one address with TLS only for other devices",
      status: { ...SPLIT, publicEndpoint: SPLIT.endpoint },
      draft: ["custom", "ws://10.0.0.5:8080", "wss://10.0.0.5:8080"],
    },
    {
      name: "the hosted relay behind another public address",
      status: { ...HOSTED, publicEndpoint: "relay.example.com:443" },
      draft: ["custom", "relay.paseo.sh:443", "relay.example.com:443"],
    },
    {
      name: "the hosted relay with a public address fixed at startup",
      status: { ...HOSTED, publicEndpoint: "relay.example.com:443", ...PUBLIC_LOCK },
      draft: ["default", "", ""],
    },
    {
      name: "port 443 without TLS",
      status: { ...OWN, useTls: false, publicUseTls: false },
      draft: ["custom", "ws://relay.example.com:443", ""],
    },
  ])("shows $name with nothing to save", ({ status, draft }) => {
    const [choice, endpoint, publicEndpoint] = draft;
    expect(savedRelayServerDraft(status)).toEqual({ choice, endpoint, publicEndpoint });
    expect(edit(status)).toMatchObject({ change: null, impact: "none" });
  });
});

describe("typing an endpoint", () => {
  it.each([
    { text: "relay.mycorp.com", endpoint: "relay.mycorp.com:443", useTls: true },
    { text: "wss://relay.mycorp.com:8443", endpoint: "relay.mycorp.com:8443", useTls: true },
    { text: "ws://relay.mycorp.com", endpoint: "relay.mycorp.com:80", useTls: false },
    { text: "192.168.1.20:8080", endpoint: "192.168.1.20:8080", useTls: false },
  ])("reads $text", ({ text, endpoint, useTls }) => {
    const form = edit(HOSTED, { choice: "custom", endpoint: text });
    expect(form.endpoint.address).toEqual({ ok: true, endpoint, useTls });
    expect(form.publicEndpoint.address).toEqual({ ok: true, endpoint, useTls });
    expect(form.change).toEqual({ endpoint, useTls, publicEndpoint: null });
  });

  it("cannot save a mistake and says what it is", () => {
    const form = edit(HOSTED, { choice: "custom", endpoint: "ftp://relay.mycorp.com" });
    expect(form.endpoint.address).toEqual({
      ok: false,
      error: "Use wss://, https://, ws://, or http://",
    });
    expect(form.change).toBeNull();
  });

  it("cannot save an empty endpoint, which is not a mistake yet", () => {
    const form = edit(HOSTED, { choice: "custom", endpoint: " " });
    expect(form.endpoint.address).toBeNull();
    expect(form.publicEndpoint.address).toBeNull();
    expect(form.change).toBeNull();
  });
});

describe("the address for other devices", () => {
  it("is saved beside the endpoint", () => {
    const form = edit(OWN, { publicEndpoint: "wss://relay.outside.com" });
    expect(form.change).toEqual({
      endpoint: "relay.example.com:443",
      useTls: true,
      publicEndpoint: "relay.outside.com:443",
      publicUseTls: true,
    });
  });

  it("follows the endpoint's TLS when it does not say", () => {
    const form = edit(OWN, { publicEndpoint: "relay.outside.com:8443" });
    expect(form.publicEndpoint.address).toMatchObject({ useTls: true });
  });

  it("is dropped when cleared", () => {
    const form = edit(SPLIT, { publicEndpoint: "" });
    expect(form.change).toEqual({
      endpoint: "10.0.0.5:8080",
      useTls: false,
      publicEndpoint: null,
    });
  });

  it("blocks saving while it is a mistake", () => {
    const form = edit(OWN, { publicEndpoint: "relay.outside.com:0" });
    expect(form.publicEndpoint.address).toEqual({
      ok: false,
      error: "Port must be between 1 and 65535",
    });
    expect(form.change).toBeNull();
  });
});

describe("going back to the default", () => {
  it.each([
    { name: "one address", status: OWN },
    { name: "two addresses", status: SPLIT },
  ])("clears $name", ({ status }) => {
    const form = edit(status, { choice: "default" });
    expect(form.change).toEqual({ endpoint: null });
    expect(form.impact).toBe("needs_new_invite");
  });

  it("names the hosted relay when a locked public address must stay", () => {
    const form = edit({ ...SPLIT, ...PUBLIC_LOCK }, { choice: "default" });
    expect(form.change).toEqual({ endpoint: "relay.paseo.sh:443", useTls: true });
    expect(form.impact).toBe("reconnects");
  });
});

describe("addresses fixed at startup", () => {
  it("keeps a locked endpoint whatever was typed, and saves only the public address", () => {
    const form = edit(
      { ...OWN, endpointLockedBy: "launch", endpointLockedBySource: "--relay-endpoint" },
      { choice: "default", endpoint: "elsewhere.com", publicEndpoint: "relay.outside.com" },
    );
    expect(form.choice).toBe("custom");
    expect(form.endpoint).toMatchObject({
      text: "relay.example.com:443",
      lock: { source: "--relay-endpoint" },
    });
    expect(form.change).toEqual({ publicEndpoint: "relay.outside.com:443", publicUseTls: true });
  });

  describe("with a lock that may cover only the TLS of the public address", () => {
    const TLS_LOCK = {
      publicEndpointLockedBy: "launch",
      publicEndpointLockedBySource: "PASEO_RELAY_PUBLIC_USE_TLS",
    } as const;

    it("warns of a new invite when the shared address moves, and promises no invite address", () => {
      const form = edit({ ...OWN, ...TLS_LOCK }, { endpoint: "relay.mycorp.com" });
      expect(form.impact).toBe("needs_new_invite");
      expect(form.publicEndpoint).toEqual({
        text: "",
        address: null,
        lock: { source: "PASEO_RELAY_PUBLIC_USE_TLS" },
      });
      expect(form.change).toEqual({ endpoint: "relay.mycorp.com:443", useTls: true });
    });

    it("warns of a new invite when TLS changes behind a port that does not decide it", () => {
      const host = {
        ...SPLIT,
        ...TLS_LOCK,
        publicEndpoint: "relay.example.com:8443",
        publicUseTls: false,
      };
      expect(edit(host, { endpoint: "wss://10.0.0.5:8080" }).impact).toBe("needs_new_invite");
      expect(edit(host, { endpoint: "ws://10.0.0.6:8080" }).impact).toBe("reconnects");
    });
  });

  it("keeps a locked public address, and saves only the endpoint", () => {
    const form = edit(
      { ...SPLIT, ...PUBLIC_LOCK },
      { endpoint: "ws://10.0.0.6:8080", publicEndpoint: "elsewhere.com" },
    );
    expect(form.publicEndpoint).toMatchObject({
      text: "relay.example.com:443",
      lock: { source: "PASEO_RELAY_PUBLIC_ENDPOINT" },
    });
    expect(form.change).toEqual({ endpoint: "10.0.0.6:8080", useTls: false });
  });

  it("names the environment variable when the host does not say what set it", () => {
    const form = edit({ ...SPLIT, endpointLockedBy: "launch", publicEndpointLockedBy: "launch" });
    expect(form.endpoint.lock).toEqual({ source: "PASEO_RELAY_ENDPOINT" });
    expect(form.publicEndpoint.lock).toEqual({ source: "PASEO_RELAY_PUBLIC_ENDPOINT" });
  });
});

describe("what saving does to connected devices", () => {
  it.each([
    {
      name: "needs a new invite when the address they use changes",
      status: OWN,
      change: { endpoint: "relay.mycorp.com" },
      impact: "needs_new_invite",
    },
    {
      name: "reconnects them when only the host's own address changes",
      status: SPLIT,
      change: { endpoint: "ws://10.0.0.6:8080" },
      impact: "reconnects",
    },
    {
      name: "needs a new invite when only TLS changes",
      status: OWN,
      change: { endpoint: "ws://relay.example.com:443" },
      impact: "needs_new_invite",
    },
    {
      name: "leaves them connected when only the address in new invites changes",
      status: SPLIT,
      change: { publicEndpoint: "relay.outside.com" },
      impact: "none",
    },
    {
      name: "does nothing while Relay is off",
      status: { ...OWN, enabled: false },
      change: { endpoint: "relay.mycorp.com" },
      impact: "none",
    },
  ])("$name", ({ status, change, impact }) => {
    const form = edit(status, change);
    expect(form.impact).toBe(impact);
    expect(form.change).not.toBeNull();
  });
});
