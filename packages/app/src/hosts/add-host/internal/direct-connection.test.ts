import { encodeConnectionOffer } from "@getpaseo/protocol/connection-offer";
import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import {
  canSwitchToForm,
  commitHost,
  describeWrongHostLink,
  editForm,
  editHost,
  editPort,
  editPromptPassword,
  editUri,
  openDirectConnection,
  pasteDirectConnection,
  promptForPassword,
  resolveConnection,
  switchMode,
  resolveFriendlyHostName,
  uriHostLabel,
  type DirectConnectionForm,
  type DirectConnectionInput,
} from "./direct-connection";

const LABELS = {
  hostRequired: "Host is required",
  invalidPort: "Port is invalid",
  emptyInvite: "The invite link has no invite in it",
};
const RELAY_LINK = "relay://relay.paseo.test:443/srv_abc?key=daemon-key&ssl=true";
// The link `paseo daemon pair` prints first, next to the relay:// URI.
const OFFER_LINK = `https://app.paseo.sh/#offer=${encodeConnectionOffer({
  v: 2,
  serverId: "srv_offer",
  daemonPublicKeyB64: "daemon-key",
  relay: { endpoint: "relay.paseo.test:443" },
})}`;

function form(fields: Partial<Omit<DirectConnectionForm, "mode">>): DirectConnectionInput {
  const { host = "", ...rest } = fields;
  return editForm(typeHost(openDirectConnection(), host), rest);
}

function typeHost(input: DirectConnectionInput, text: string): DirectConnectionInput {
  let current = input;
  let value = current.mode === "form" ? current.host : "";
  for (const ch of text) {
    value += ch;
    current = editHost(current, value);
  }
  return current;
}

function uri(text: string): DirectConnectionInput {
  return editUri(switchMode(openDirectConnection(), "uri"), text);
}

describe("opening Direct connection", () => {
  it("opens as an empty form on the default port", () => {
    expect(openDirectConnection()).toEqual({
      mode: "form",
      host: "",
      port: "6767",
      useTls: false,
      password: "",
    });
  });
});

describe("switching from Form to URI", () => {
  it("leaves the URI empty when Host is empty", () => {
    expect(switchMode(openDirectConnection(), "uri")).toEqual({
      mode: "uri",
      uri: "",
      target: null,
      prompt: null,
    });
  });

  it("carries host, port, SSL and password into the URI", () => {
    const input = form({ host: "192.168.1.20", port: "6767", useTls: true, password: "pw" });
    expect(switchMode(input, "uri")).toMatchObject({
      uri: "tcp://192.168.1.20:6767?ssl=true&password=pw",
    });
  });

  it("normalizes a pasted host:port or URL in Host", () => {
    expect(switchMode(form({ host: "myhost:7000" }), "uri")).toMatchObject({
      uri: "tcp://myhost:7000",
    });
    expect(switchMode(form({ host: "http://myhost:7000/" }), "uri")).toMatchObject({
      uri: "tcp://myhost:7000",
    });
  });

  it("brackets an IPv6 host", () => {
    expect(switchMode(form({ host: "::1", port: "7000" }), "uri")).toMatchObject({
      uri: "tcp://[::1]:7000",
    });
  });

  it("encodes a password with reserved characters", () => {
    const input = form({ host: "h", password: "a&b=c d" });
    const switched = switchMode(input, "uri");
    expect(switched).toMatchObject({ uri: "tcp://h:6767?password=a%26b%3Dc+d" });
    expect(switchMode(switched, "form")).toMatchObject({ password: "a&b=c d" });
  });

  it("keeps an invalid port as text so Connect reports it", () => {
    expect(switchMode(form({ host: "host", port: "abc" }), "uri")).toMatchObject({
      uri: "tcp://host:abc",
    });
  });
});

describe("switching from URI to Form", () => {
  it("opens the default form when the URI is empty", () => {
    expect(switchMode(uri(""), "form")).toEqual(openDirectConnection());
  });

  it("fills the fields from a valid URI", () => {
    expect(switchMode(uri("tcp://h:7443?ssl=true&password=x"), "form")).toEqual({
      mode: "form",
      host: "h",
      port: "7443",
      useTls: true,
      password: "x",
    });
  });

  it("parses a partial URI leniently", () => {
    expect(switchMode(uri("tcp://myhost"), "form")).toMatchObject({
      host: "myhost",
      port: "6767",
    });
    expect(switchMode(uri("myhost:70"), "form")).toMatchObject({ host: "myhost", port: "70" });
    expect(switchMode(uri("tcp://h:6767?pass"), "form")).toEqual({
      mode: "form",
      host: "h",
      port: "6767",
      useTls: false,
      password: "",
    });
    expect(switchMode(uri("tcp://host:abc"), "form")).toMatchObject({
      host: "host",
      port: "abc",
    });
    expect(switchMode(uri("tcp://[::1]:7000?ssl=true"), "form")).toMatchObject({
      host: "::1",
      port: "7000",
      useTls: true,
    });
    expect(switchMode(uri("https://myhost.ts.net"), "form")).toEqual({
      mode: "form",
      host: "myhost.ts.net",
      port: "443",
      useTls: true,
      password: "",
    });
    expect(switchMode(uri("wss://myhost.ts.net:7443/ws"), "form")).toEqual({
      mode: "form",
      host: "myhost.ts.net",
      port: "7443",
      useTls: true,
      password: "",
    });
  });

  it("round-trips any form with a host", () => {
    const forms = [
      form({ host: "example.paseo.test", port: "7443", useTls: true, password: "secret" }),
      form({ host: "::1", port: "7000" }),
      form({ host: "h", port: "abc" }),
    ];
    for (const input of forms) {
      expect(switchMode(switchMode(input, "uri"), "form")).toEqual(input);
    }
  });

  it("keeps a pairing link in URI mode", () => {
    const relay = uri(RELAY_LINK);
    expect(canSwitchToForm(relay)).toBe(false);
    expect(switchMode(relay, "form")).toBe(relay);
    expect(canSwitchToForm(uri("https://app.paseo.sh/#connect=abc"))).toBe(false);
    expect(canSwitchToForm(uri(OFFER_LINK))).toBe(false);
    expect(canSwitchToForm(uri("tcp://h:1"))).toBe(true);
  });
});

describe("typing in Host", () => {
  it("never hijacks manual character-by-character typing for host:port, URLs, or bare IPv6", () => {
    for (const text of [
      "host:7000",
      "http://host:7000/",
      "[::1]:7000",
      "::1",
      "2001:1234::1",
      "fe80::1",
      "tcp://h:7000?password=x",
    ]) {
      expect(typeHost(openDirectConnection(), text)).toEqual({
        mode: "form",
        host: text,
        port: "6767",
        useTls: false,
        password: "",
      });
    }
  });

  it("does not trigger smart-fill on backspace or mid-string paste", () => {
    const typedIpv6 = typeHost(openDirectConnection(), "2001:1234:");
    expect(editHost(typedIpv6, "2001:1234")).toEqual({
      mode: "form",
      host: "2001:1234",
      port: "6767",
      useTls: false,
      password: "",
    });

    const typedUrl = typeHost(openDirectConnection(), "http://example.com");
    expect(editHost(typedUrl, "http://sub.example.com")).toEqual({
      mode: "form",
      host: "http://sub.example.com",
      port: "6767",
      useTls: false,
      password: "",
    });

    const typedHostPort = typeHost(openDirectConnection(), "example.com:6768");
    expect(editHost(typedHostPort, "my-example.com:6768")).toEqual({
      mode: "form",
      host: "my-example.com:6768",
      port: "6767",
      useTls: false,
      password: "",
    });
  });

  it("smart-fills Host, Port, Use SSL, and Password on paste into Host", () => {
    expect(editHost(openDirectConnection(), "localhost:6768")).toEqual({
      mode: "form",
      host: "localhost",
      port: "6768",
      useTls: false,
      password: "",
    });
    expect(editHost(openDirectConnection(), "100.91.42.18:6767")).toEqual({
      mode: "form",
      host: "100.91.42.18",
      port: "6767",
      useTls: false,
      password: "",
    });
    expect(editHost(openDirectConnection(), "hetzner.tail8a2f.ts.net:6768")).toEqual({
      mode: "form",
      host: "hetzner.tail8a2f.ts.net",
      port: "6768",
      useTls: false,
      password: "",
    });
    expect(editHost(openDirectConnection(), "[::1]:6768")).toEqual({
      mode: "form",
      host: "::1",
      port: "6768",
      useTls: false,
      password: "",
    });
    expect(editHost(openDirectConnection(), "https://myhost.ts.net:6767/")).toEqual({
      mode: "form",
      host: "myhost.ts.net",
      port: "6767",
      useTls: true,
      password: "",
    });
    expect(editHost(openDirectConnection(), "https://myhost.ts.net")).toEqual({
      mode: "form",
      host: "myhost.ts.net",
      port: "443",
      useTls: true,
      password: "",
    });
    expect(editHost(openDirectConnection(), "http://myhost.ts.net")).toEqual({
      mode: "form",
      host: "myhost.ts.net",
      port: "80",
      useTls: false,
      password: "",
    });
    expect(editHost(openDirectConnection(), "wss://myhost.ts.net/ws")).toEqual({
      mode: "form",
      host: "myhost.ts.net",
      port: "443",
      useTls: true,
      password: "",
    });
    expect(editHost(openDirectConnection(), "tcp://h:7000?ssl=true&password=x")).toEqual({
      mode: "form",
      host: "h",
      port: "7000",
      useTls: true,
      password: "x",
    });
  });

  it("preserves unspecified fields and updates specified fields on paste", () => {
    const existing = form({
      host: "oldhost",
      port: "7000",
      useTls: true,
      password: "saved-password",
    });

    // host:port without scheme or password preserves SSL and password
    expect(pasteDirectConnection(existing, "localhost:6768")).toEqual({
      mode: "form",
      host: "localhost",
      port: "6768",
      useTls: true,
      password: "saved-password",
    });

    // http:// explicitly disables SSL while keeping password
    expect(pasteDirectConnection(existing, "http://localhost:6768")).toEqual({
      mode: "form",
      host: "localhost",
      port: "6768",
      useTls: false,
      password: "saved-password",
    });

    // tcp:// without port or password keeps current port, clears stale password, and sets SSL from ?ssl=
    expect(pasteDirectConnection(existing, "tcp://newhost")).toEqual({
      mode: "form",
      host: "newhost",
      port: "7000",
      useTls: false,
      password: "",
    });

    // tcp:// with port and no password clears the previous host's password
    expect(pasteDirectConnection(existing, "tcp://second.example.test:7443")).toEqual({
      mode: "form",
      host: "second.example.test",
      port: "7443",
      useTls: false,
      password: "",
    });

    // tcp:// with password overwrites password
    expect(pasteDirectConnection(existing, "tcp://newhost:8080?ssl=true&password=next")).toEqual({
      mode: "form",
      host: "newhost",
      port: "8080",
      useTls: true,
      password: "next",
    });
  });

  it("uses native selection range to distinguish full replacements from partial pastes", () => {
    const existingDomain = form({ host: "home.example.test", port: "6767" });
    expect(
      editHost(existingDomain, "https://new.example.test", {
        selection: { start: 0, end: "home.example.test".length },
      }),
    ).toEqual({
      mode: "form",
      host: "new.example.test",
      port: "443",
      useTls: true,
      password: "",
    });

    // Replacing only a leading word slice is a partial edit, not a full paste
    expect(
      editHost(existingDomain, "https://new.example.test", {
        selection: { start: 0, end: 4 },
      }),
    ).toEqual({
      mode: "form",
      host: "https://new.example.test",
      port: "6767",
      useTls: false,
      password: "",
    });

    const existingIp = form({ host: "192.168.1.10", port: "6767" });
    expect(
      editHost(existingIp, "192.168.1.11:6710", {
        selection: { start: 0, end: "192.168.1.10".length },
      }),
    ).toEqual({
      mode: "form",
      host: "192.168.1.11",
      port: "6710",
      useTls: false,
      password: "",
    });

    // Pasting `:6710` at the end of an existing host stays a literal edit
    expect(
      editHost(existingIp, "192.168.1.10:6710", {
        selection: { start: "192.168.1.10".length, end: "192.168.1.10".length },
      }),
    ).toEqual({
      mode: "form",
      host: "192.168.1.10:6710",
      port: "6767",
      useTls: false,
      password: "",
    });
  });

  it("preserves SSL, port, and password when submitting or switching a manually typed URI", () => {
    const typedTcp = typeHost(
      openDirectConnection(),
      "tcp://secure.example.test:7443?ssl=true&password=example",
    );
    expect(resolveConnection(typedTcp, LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://secure.example.test:7443?ssl=true",
      endpoint: "secure.example.test:7443",
      useTls: true,
      password: "example",
    });
    expect(switchMode(typedTcp, "uri")).toMatchObject({
      mode: "uri",
      uri: "tcp://secure.example.test:7443?ssl=true&password=example",
    });

    const typedHttps = typeHost(openDirectConnection(), "https://myhost.ts.net");
    expect(resolveConnection(typedHttps, LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://myhost.ts.net:443?ssl=true",
      endpoint: "myhost.ts.net:443",
      useTls: true,
    });
    expect(switchMode(typedHttps, "uri")).toMatchObject({
      mode: "uri",
      uri: "tcp://myhost.ts.net:443?ssl=true",
    });

    // Typing a tcp:// URI without SSL or password clears a previous host's SSL and password
    const previousHost = form({
      host: "first.example.test",
      port: "6767",
      useTls: true,
      password: "first-password",
    });
    const replacedByTyping = typeHost(editHost(previousHost, ""), "tcp://second.example.test:7443");
    expect(commitHost(replacedByTyping)).toEqual({
      mode: "form",
      host: "second.example.test",
      port: "7443",
      useTls: false,
      password: "",
    });
    expect(resolveConnection(replacedByTyping, LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://second.example.test:7443",
      endpoint: "second.example.test:7443",
      useTls: false,
    });

    // Editing Password after typing a URI with a wrong password overrides the URI password
    const typedWrongPassword = typeHost(
      openDirectConnection(),
      "tcp://host.example.test:7000?password=wrong",
    );
    const corrected = editForm(typedWrongPassword, { password: "right" });
    expect(corrected).toEqual({
      mode: "form",
      host: "host.example.test",
      port: "7000",
      useTls: false,
      password: "right",
    });
    expect(resolveConnection(corrected, LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://host.example.test:7000",
      endpoint: "host.example.test:7000",
      useTls: false,
      password: "right",
    });
  });

  it("smart-fills when replacing an existing host or pasting into Port", () => {
    const withHost = form({ host: "localhost", port: "6767" });
    expect(editHost(withHost, "localhost:6768")).toEqual({
      mode: "form",
      host: "localhost",
      port: "6768",
      useTls: false,
      password: "",
    });

    expect(editPort(openDirectConnection(), "100.91.42.18:6767")).toEqual({
      mode: "form",
      host: "100.91.42.18",
      port: "6767",
      useTls: false,
      password: "",
    });
    expect(editPort(openDirectConnection(), "https://myhost.ts.net:7443")).toEqual({
      mode: "form",
      host: "myhost.ts.net",
      port: "7443",
      useTls: true,
      password: "",
    });
    expect(editPort(openDirectConnection(), "7000")).toEqual({
      mode: "form",
      host: "",
      port: "7000",
      useTls: false,
      password: "",
    });
  });

  it("leaves invalid ports and bare IPv6 untouched on paste", () => {
    expect(pasteDirectConnection(openDirectConnection(), "localhost:70000")).toBeNull();
    expect(pasteDirectConnection(openDirectConnection(), "localhost:0")).toBeNull();
    expect(pasteDirectConnection(openDirectConnection(), "localhost:abc")).toBeNull();
    expect(pasteDirectConnection(openDirectConnection(), "::1")).toBeNull();
    expect(editHost(openDirectConnection(), "localhost:70000")).toMatchObject({
      mode: "form",
      host: "localhost:70000",
      port: "6767",
    });
  });

  it("moves a pasted pairing link to URI mode", () => {
    expect(editHost(openDirectConnection(), RELAY_LINK)).toMatchObject({
      mode: "uri",
      uri: RELAY_LINK,
    });
    expect(editHost(openDirectConnection(), "https://app.paseo.sh/#connect=abc")).toMatchObject({
      mode: "uri",
    });
    expect(editHost(openDirectConnection(), OFFER_LINK)).toMatchObject({
      mode: "uri",
      uri: OFFER_LINK,
      prompt: null,
    });
    expect(pasteDirectConnection(openDirectConnection(), OFFER_LINK)).toMatchObject({
      mode: "uri",
      uri: OFFER_LINK,
      prompt: null,
    });
  });

  it("keeps a pasted or typed invited tcp:// link in URI mode and preserves invite", () => {
    const invitedTcp = "tcp://192.168.1.20:6767?ssl=true&invite=inv_direct_abc";
    expect(pasteDirectConnection(openDirectConnection(), invitedTcp)).toMatchObject({
      mode: "uri",
      uri: invitedTcp,
      prompt: null,
    });
    expect(editHost(openDirectConnection(), invitedTcp)).toMatchObject({
      mode: "uri",
      uri: invitedTcp,
      prompt: null,
    });
    expect(editPort(openDirectConnection(), invitedTcp)).toMatchObject({
      mode: "uri",
      uri: invitedTcp,
      prompt: null,
    });

    const pasted = editHost(openDirectConnection(), invitedTcp);
    expect(canSwitchToForm(pasted)).toBe(false);
    expect(switchMode(pasted, "form")).toBe(pasted);
    expect(resolveConnection(pasted, LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://192.168.1.20:6767?ssl=true",
      endpoint: "192.168.1.20:6767",
      useTls: true,
      invite: "inv_direct_abc",
    });

    const typed = typeHost(openDirectConnection(), invitedTcp);
    expect(resolveConnection(typed, LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://192.168.1.20:6767?ssl=true",
      endpoint: "192.168.1.20:6767",
      useTls: true,
      invite: "inv_direct_abc",
    });
  });
});

describe("invited tcp:// links that cannot be redeemed", () => {
  it("refuses an empty invite with the localized message instead of connecting without enrolling", () => {
    expect(() => resolveConnection(uri("tcp://100.87.114.102:6767?invite="), LABELS)).toThrow(
      LABELS.emptyInvite,
    );
  });

  it.each([
    ["has no port", "tcp://100.87.114.102?invite=paseo_inv_test"],
    ["repeats the invite", "tcp://100.87.114.102:6767?invite=paseo_inv_a&invite=paseo_inv_b"],
    ["has an empty invite", "tcp://100.87.114.102:6767?invite="],
  ])("keeps a pasted link that %s in URI mode and refuses to connect", (_name, link) => {
    const pasted = pasteDirectConnection(openDirectConnection(), link);
    expect(pasted).toMatchObject({ mode: "uri", uri: link, prompt: null });
    expect(() => resolveConnection(pasted ?? openDirectConnection(), LABELS)).toThrow();
  });
});

describe("invited tcp:// links with an encoded query key", () => {
  it("keeps the invite instead of converting the link to host and port fields", () => {
    const link = "tcp://100.87.114.102:6767?%69nvite=paseo_inv_test";
    const pasted = pasteDirectConnection(openDirectConnection(), link);
    expect(pasted).toMatchObject({ mode: "uri", uri: link, prompt: null });
    expect(resolveConnection(pasted ?? openDirectConnection(), LABELS)).toMatchObject({
      kind: "direct",
      invite: "paseo_inv_test",
    });
  });

  it("does not read an invite out of the fragment", () => {
    const link = "tcp://100.87.114.102:6767#notes?invite=abc";
    expect(resolveConnection(uri(link), LABELS)).not.toHaveProperty("invite");
  });
});

describe("password prompt", () => {
  it("asks for the host's password and keeps it while the target stays the same", () => {
    const prompted = editPromptPassword(promptForPassword(uri("tcp://h:7000")), "pw");
    expect(prompted).toMatchObject({ prompt: { password: "pw" } });
    expect(editUri(prompted, "tcp://h:7000?foo=bar")).toMatchObject({
      prompt: { password: "pw" },
    });
    expect(editUri(prompted, "tcp://h:70")).toMatchObject({ prompt: null });
  });

  it("drops the password when the TLS setting changes, so it never goes over plaintext", () => {
    const link = "tcp://h:7000?ssl=true&invite=inv_abc";
    const prompted = editPromptPassword(promptForPassword(uri(link)), "pw");
    const plaintext = editUri(prompted, "tcp://h:7000?invite=inv_abc");
    expect(plaintext).toMatchObject({ prompt: null });
    expect(resolveConnection(plaintext, LABELS)).not.toHaveProperty("password");
    expect(editUri(prompted, "tcp://h:7000?ssl=true&invite=inv_other")).toMatchObject({
      prompt: null,
    });
  });

  it("drops the password when a relay link keeps its server but changes its key, as Paste does", () => {
    const prompted = editPromptPassword(promptForPassword(uri(RELAY_LINK)), "pw");
    expect(editUri(prompted, RELAY_LINK.replace("daemon-key", "other-key"))).toMatchObject({
      prompt: null,
    });
    expect(editUri(prompted, `${RELAY_LINK}&password=typed`)).toMatchObject({
      prompt: { password: "pw" },
    });
  });

  it("reads an invited tcp:// link that carries a pairing fragment as the direct host it dials", () => {
    const mixed = `tcp://h:7000?ssl=true&invite=inv_abc#${OFFER_LINK.split("#")[1]}`;
    const prompted = editPromptPassword(promptForPassword(uri(mixed)), "pw");

    expect(prompted).toMatchObject({ prompt: { password: "pw" } });
    expect(resolveConnection(prompted, LABELS)).toMatchObject({
      kind: "direct",
      endpoint: "h:7000",
      invite: "inv_abc",
      password: "pw",
    });
    expect(editUri(prompted, mixed.replace("ssl=true&", ""))).toMatchObject({ prompt: null });
    expect(editUri(prompted, mixed.replace("h:7000", "other:7000"))).toMatchObject({
      prompt: null,
    });
  });

  it("keeps the typed password through an incomplete URI, until another address is complete", () => {
    const prompted = editPromptPassword(promptForPassword(uri("tcp://h:7000")), "pw");
    const incomplete = editUri(prompted, "tcp://");

    expect(incomplete).toMatchObject({ prompt: { password: "pw" } });
    expect(editUri(incomplete, "tcp://h:7000")).toMatchObject({ prompt: { password: "pw" } });
    expect(editUri(incomplete, "tcp://other:7000")).toMatchObject({ prompt: null });
  });

  it("keeps a typed password when the host asks again", () => {
    const prompted = editPromptPassword(promptForPassword(uri("tcp://h:7000")), "wrong");
    expect(promptForPassword(prompted)).toBe(prompted);
  });
});

describe("resolving the connection", () => {
  it("connects to the form fields in Form mode", () => {
    expect(
      resolveConnection(form({ host: "h", port: "7000", useTls: true, password: "pw" }), LABELS),
    ).toEqual({
      kind: "direct",
      uri: "tcp://h:7000?ssl=true",
      endpoint: "h:7000",
      useTls: true,
      password: "pw",
    });
  });

  it("reports form validation errors", () => {
    expect(() => resolveConnection(openDirectConnection(), LABELS)).toThrow("Host is required");
    expect(() => resolveConnection(form({ host: "h", port: "abc" }), LABELS)).toThrow(
      "Port is invalid",
    );
  });

  it("connects to the URI in URI mode", () => {
    expect(resolveConnection(uri("tcp://127.0.0.1:7000?password=pw"), LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://127.0.0.1:7000",
      endpoint: "127.0.0.1:7000",
      useTls: false,
      password: "pw",
    });
    expect(resolveConnection(uri("tcp://127.0.0.1:7000?invite=inv_abc"), LABELS)).toEqual({
      kind: "direct",
      uri: "tcp://127.0.0.1:7000",
      endpoint: "127.0.0.1:7000",
      useTls: false,
      invite: "inv_abc",
    });
    expect(resolveConnection(uri("tcp://[::1]:7000"), LABELS)).toMatchObject({
      endpoint: "[::1]:7000",
    });
  });

  it("prefers the prompt password over the URI password", () => {
    const input = editPromptPassword(promptForPassword(uri("tcp://h:7000?password=old")), "new");
    expect(resolveConnection(input, LABELS)).toMatchObject({ password: "new" });
  });

  it("reports an invalid URI", () => {
    expect(() => resolveConnection(uri("tcp://host:abc"), LABELS)).toThrow();
    expect(() => resolveConnection(uri("tls://h:7000"), LABELS)).toThrow(
      "Connection URI protocol must be tcp:",
    );
    expect(() => resolveConnection(uri(""), LABELS)).toThrow("Connection URI is required");
  });

  it("pairs through an offer link", () => {
    expect(resolveConnection(uri(OFFER_LINK), LABELS)).toEqual({ kind: "relay", link: OFFER_LINK });
  });

  it("pairs through a relay link with the prompt password", () => {
    expect(resolveConnection(uri(`  ${RELAY_LINK} `), LABELS)).toEqual({
      kind: "relay",
      link: RELAY_LINK,
    });
    const prompted = editPromptPassword(promptForPassword(uri(RELAY_LINK)), "pw");
    expect(resolveConnection(prompted, LABELS)).toEqual({
      kind: "relay",
      link: RELAY_LINK,
      password: "pw",
    });
  });

  it("extracts a short host label from pairing links without exposing query credentials", () => {
    const relayWithPassword = `${RELAY_LINK}&password=top-secret`;
    expect(uriHostLabel(relayWithPassword)).toBe("srv_abc");
    expect(uriHostLabel(OFFER_LINK)).toBe("srv_offer");
    expect(uriHostLabel("relay://invalid?password=top-secret")).toBeNull();
  });
});

describe("the name shown for a link's host", () => {
  const saved = [
    { serverId: "srv_offer", label: "Studio" },
    { serverId: "srv_abc", label: "srv_abc" },
  ];

  it("is the saved name of a host a pairing link names by id", () => {
    expect(resolveFriendlyHostName(OFFER_LINK, saved)).toBe("Studio");
  });

  it("is the address of a direct link", () => {
    expect(resolveFriendlyHostName("tcp://10.0.0.2:6767?invite=inv_a", saved)).toBe(
      "10.0.0.2:6767",
    );
  });

  it("is nothing when only a server id is known", () => {
    expect(resolveFriendlyHostName(OFFER_LINK, [])).toBeNull();
    expect(resolveFriendlyHostName("relay://relay.example:443/srv_abc?key=AAAA", saved)).toBeNull();
    expect(resolveFriendlyHostName("not a link", saved)).toBeNull();
  });
});

describe("describeWrongHostLink", () => {
  const hosts = [
    { serverId: "srv_wanted", label: "Studio" },
    { serverId: "srv_other", label: "Laptop" },
    { serverId: "srv_blank", label: "  " },
  ];

  function describeLinkTo(serverId: string | null): string {
    return describeWrongHostLink({
      serverId,
      expectedServerId: "srv_wanted",
      hosts,
      t: i18n.t,
    });
  }

  it("names both hosts when the link's host is saved", () => {
    expect(describeLinkTo("srv_other")).toBe("This link is for Laptop, not Studio.");
  });

  it("says another host when the link's host has no name here", () => {
    for (const serverId of ["srv_blank", "srv_unsaved", null]) {
      expect(describeLinkTo(serverId)).toBe("This link is for another host, not Studio.");
    }
  });
});
