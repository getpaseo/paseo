import { describe, expect, test } from "vitest";
import { isLocalHostTarget, parseHostTarget, pinPairedHostLink } from "./host-target.js";

test.each([
  ["127.0.0.1:6767", "tcp://127.0.0.1:6767"],
  ["4321", "tcp://127.0.0.1:4321"],
  ["[::1]:4321", "tcp://[::1]:4321"],
  ["unix:///tmp/paseo.sock", "unix:///tmp/paseo.sock"],
  ["pipe://\\\\.\\pipe\\paseo", "pipe://\\\\.\\pipe\\paseo"],
  ["wss://example.com/custom?token=secret", "wss://example.com"],
  ["tcp://example.com:6767?password=secret", "tcp://example.com:6767"],
])(
  "the shared connector accepts %s and exposes only safe display text",
  (connection, description) => {
    expect(parseHostTarget(connection).description).toBe(description);
  },
);
test("SSH daemon credentials are separate from SSH authentication and excluded from display text", () => {
  expect(parseHostTarget("ssh://deploy@build-box:2222?daemonPort=7777&password=secret")).toEqual({
    kind: "ssh",
    ssh: { host: "deploy@build-box", sshPort: 2222, daemonPort: 7777 },
    password: "secret",
    description: "ssh://build-box:2222 (daemon port 7777)",
  });
});
test.each([
  "",
  "ssh://-bad",
  "ssh://user:secret@host",
  "ssh://host?unknown=secret",
  "unix://",
  "tcp://host:0",
  "C:\\Users\\socket",
  "alice:example-secret@localhost:6767",
  "not-a-scheme://localhost:6767",
  "localhost/path:6767",
  "localhost?password=example-secret:6767",
  "localhost#example-secret:6767",
  "tcp://localhost/path:6767",
  "relay://alice:example-secret@localhost:6767/server?key=private",
])("invalid target syntax is rejected without echoing %s", (connection) => {
  expect(() => parseHostTarget(connection)).toThrow("Invalid host connection");
});

test("SSH aliases and DNS names retain their connection semantics", () => {
  expect(parseHostTarget("build-box.example.:6767").description).toBe(
    "tcp://build-box.example.:6767",
  );
  expect(parseHostTarget("ssh://deploy@my_ssh-alias")).toMatchObject({
    kind: "ssh",
    ssh: { host: "deploy@my_ssh-alias" },
  });
});

test("encoded SSH usernames cannot leak into the target description", () => {
  expect(parseHostTarget("ssh://alice%3Aexample-secret@my-alias").description).toBe(
    "ssh://my-alias (daemon port 6767)",
  );
});

test("pairing offers cannot publish a credential-bearing or malformed relay authority", () => {
  for (const endpoint of [
    "alice:example-secret@localhost:6767",
    "localhost/path:6767",
    "localhost?token=example-secret:6767",
  ]) {
    const offer = {
      v: 2,
      serverId: "srv_test",
      daemonPublicKeyB64: "private-key",
      relay: { endpoint, useTls: false },
    };
    const url = `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
    expect(() => parseHostTarget(url)).toThrow("Invalid host connection");
  }
});

test("only targets whose bytes never leave this machine are local", () => {
  const local = (input: string) => isLocalHostTarget(parseHostTarget(input));
  expect(local("127.0.0.1:6767")).toBe(true);
  expect(local("6767")).toBe(true);
  expect(local("localhost:6767")).toBe(true);
  expect(local("ws://[::1]:6767/ws")).toBe(true);
  expect(local("unix:///tmp/paseo.sock")).toBe(true);
  expect(local("pipe://paseo")).toBe(true);
  expect(local("192.168.1.12:6767")).toBe(false);
  expect(local("wss://devbox.example.com/ws")).toBe(false);
  // The SSH tunnel endpoint is loopback, but the bytes cross the SSH connection.
  expect(local("ssh://devbox.example.com")).toBe(false);
  // A relay on this machine still forwards to a daemon that may be anywhere.
  const offer = {
    v: 2,
    serverId: "srv_local_relay",
    daemonPublicKeyB64: "a".repeat(44),
    relay: { endpoint: "127.0.0.1:8787" },
  };
  expect(
    local(
      `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`,
    ),
  ).toBe(false);
});

function requireSocketTarget(target: ReturnType<typeof parseHostTarget>) {
  if (target.kind !== "socket") {
    throw new Error(`Expected socket target, got ${target.kind}`);
  }
  return target;
}

test("v3 offers and relay://?route= URIs dial routeId while keeping HostTarget.description free of routeId", () => {
  const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
  const v3Offer = {
    v: 3,
    serverId: "srv_host",
    daemonPublicKeyB64: "pk_test",
    relay: { endpoint: "relay.paseo.sh:443", useTls: true, routeId },
    minimumSecurityMode: "protected",
  };
  const offerUrl = `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(v3Offer)).toString("base64url")}`;
  const offerTarget = requireSocketTarget(parseHostTarget(offerUrl));
  expect(offerTarget).toMatchObject({
    kind: "socket",
    offer: v3Offer,
    description: "relay://relay.paseo.sh:443/srv_host",
  });
  expect(new URL(offerTarget.url).searchParams.get("serverId")).toBe(routeId);
  expect(offerTarget.description).not.toContain(routeId);

  const relayUri = `relay://relay.paseo.sh:443/srv_host?key=pk_test&route=${routeId}&ssl=true&security=protected`;
  const uriTarget = requireSocketTarget(parseHostTarget(relayUri));
  expect(uriTarget).toMatchObject({
    kind: "socket",
    offer: v3Offer,
    description: "relay://relay.paseo.sh:443/srv_host",
  });
  expect(new URL(uriTarget.url).searchParams.get("serverId")).toBe(routeId);
  expect(uriTarget.description).not.toContain(routeId);
});

test("keeps HostTarget.description completely free of invite on tcp://, relay://, and #offer=", () => {
  const invite = "inv_secret_abc";
  const tcpTarget = requireSocketTarget(
    parseHostTarget(`tcp://example.com:6767?ssl=true&invite=${invite}`),
  );
  expect(tcpTarget.invite).toBe(invite);
  expect(tcpTarget.description).toBe("tcp://example.com:6767");
  expect(tcpTarget.description).not.toContain(invite);

  const relayUri = `relay://relay.paseo.sh:443/srv_host?key=pk_test&ssl=true&invite=${invite}`;
  const relayTarget = requireSocketTarget(parseHostTarget(relayUri));
  expect(relayTarget.invite).toBe(invite);
  expect(relayTarget.description).toBe("relay://relay.paseo.sh:443/srv_host");
  expect(relayTarget.description).not.toContain(invite);

  const offer = {
    v: 3,
    serverId: "srv_host",
    daemonPublicKeyB64: "pk_test",
    relay: {
      endpoint: "relay.paseo.sh:443",
      useTls: true,
      routeId: "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq",
    },
    invite,
  };
  const offerUrl = `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
  const offerTarget = requireSocketTarget(parseHostTarget(offerUrl));
  expect(offerTarget.invite).toBe(invite);
  expect(offerTarget.description).toBe("relay://relay.paseo.sh:443/srv_host");
  expect(offerTarget.description).not.toContain(invite);
});

describe("host pairing links", () => {
  const pair = "pair_secret_abc";
  const signingKeyB64 = Buffer.alloc(32, 251).toString("base64");
  const pinned = `pair=${pair}&signingKey=${encodeURIComponent(signingKeyB64)}`;
  const relay = { endpoint: "relay.paseo.sh:443", useTls: true };
  const offer = { v: 2, serverId: "srv_host", daemonPublicKeyB64: "pk_test", relay };
  const offerUrl = (payload: object) =>
    `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;

  test.each([
    `tcp://example.com:6767?ssl=true&${pinned}`,
    `ws://example.com:6767/ws?${pinned}`,
    `wss://example.com/custom?${pinned}`,
    `ssh://deploy@build-box?daemonPort=7777&${pinned}`,
    `relay://relay.paseo.sh:443/srv_host?key=pk_test&ssl=true&${pinned}`,
    offerUrl({ ...offer, pair, signingKeyB64 }),
  ])("%s yields the token and the key pin, and shows neither", (connection) => {
    const target = parseHostTarget(connection);
    expect(target).toMatchObject({ pair, signingKeyB64 });
    expect(target.description).not.toContain(pair);
    expect(target.description).not.toContain("signingKey");
    if (target.kind === "socket") {
      expect(target.url).not.toContain(pair);
      expect(target.url).not.toContain("signingKey");
    }
  });

  test.each(["tcp://example.com:6767", "ws://example.com/ws", "ssh://build-box"])(
    "%s without a pairing has no pairing fields",
    (connection) => {
      const target = parseHostTarget(connection);
      expect(target).not.toHaveProperty("pair");
      expect(target).not.toHaveProperty("signingKeyB64");
    },
  );

  test("a daemon password travels next to the pairing on an SSH link", () => {
    expect(parseHostTarget(`ssh://build-box?password=hunter2&${pinned}`)).toEqual({
      kind: "ssh",
      ssh: { host: "build-box", daemonPort: 6767 },
      password: "hunter2",
      pair,
      signingKeyB64,
      description: "ssh://build-box (daemon port 6767)",
    });
  });

  // A pin that is dropped instead of refused would dial without checking who answers.
  test.each([
    "tcp://example.com:6767?signingKey=nope",
    "tcp://example.com:6767?signingKey=",
    "ws://example.com/ws?signingKey=nope",
    "ssh://build-box?signingKey=nope",
    "relay://relay.paseo.sh:443/srv_host?key=pk_test&signingKey=nope",
    offerUrl({ ...offer, signingKeyB64: "nope" }),
    `ws://example.com/ws?${pinned}&${pinned}`,
    "ssh://build-box?pair=one&pair=two",
    "tcp://example.com:6767?pair=one&pair=two",
    "relay://relay.paseo.sh:443/srv_host?key=pk_test&pair=one&pair=two",
    "tcp://example.com:6767?pair=",
    offerUrl({ ...offer, pair: "" }),
  ])("%s is refused rather than dialed without its pairing", (connection) => {
    expect(() => parseHostTarget(connection)).toThrow("Invalid host connection");
  });

  test.each([
    `tcp://example.com:6767?ssl=true&password=a%20b&pair=${pair}`,
    `ws://example.com:6767/ws?tenant=7&${pinned}`,
    `wss://example.com/custom?pair=${pair}`,
    `ssh://deploy@build-box:2222?daemonPort=7777&password=hunter2&pair=${pair}`,
    `relay://relay.paseo.sh:443/srv_host?key=pk_test&ssl=true&password=x&pair=${pair}`,
    `https://app.paseo.sh/#connect=${encodeURIComponent(`relay://relay.paseo.sh:443/srv_host?key=pk_test&pair=${pair}`)}`,
    offerUrl({ ...offer, pair }),
    offerUrl({ ...offer, minimumSecurityMode: "protected", pair, signingKeyB64 }),
  ])("%s keeps its destination once paired, pinned and without the token", (link) => {
    const { pair: _spent, ...before } = parseHostTarget(link);
    const kept = pinPairedHostLink(link, signingKeyB64);
    expect(kept).not.toContain(pair);
    const after = parseHostTarget(kept);
    expect(after).toMatchObject({ kind: before.kind, signingKeyB64 });
    expect(after).not.toHaveProperty("pair");
    expect(after.description).toBe(before.description);
    expect(after.password).toBe(before.password);
    if (before.kind === "socket" && after.kind === "socket") {
      expect(after.url).toBe(before.url);
      expect(after.offer?.daemonPublicKeyB64).toBe(before.offer?.daemonPublicKeyB64);
      expect(after.offer?.minimumSecurityMode).toBe(before.offer?.minimumSecurityMode);
    }
    if (before.kind === "ssh" && after.kind === "ssh") expect(after.ssh).toEqual(before.ssh);
  });

  test.each(["example.com:6767", "unix:///tmp/paseo.sock", "tcp://example.com:6767?password=x"])(
    "%s has no token to drop and is kept as it is",
    (link) => {
      expect(pinPairedHostLink(link, signingKeyB64)).toBe(link);
    },
  );
});
