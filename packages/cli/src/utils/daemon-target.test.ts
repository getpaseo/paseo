import { parseHostTarget } from "@getpaseo/protocol/host-target";
import { test, expect } from "vitest";
import { selectDaemonTarget, describeDaemonTarget } from "./daemon-target.js";
import {
  resolveDaemonPassword,
  defaultConnectTimeout,
  resolveClientPaseoHome,
  buildDaemonConnectionCommandError,
  shouldAttachCliDeviceKeyStore,
} from "./client.js";
test("explicit selectors win over both environment selectors", () => {
  const env = { PASEO_HOME: "/tmp/a", PASEO_HOST: "unused:12345" };
  expect(selectDaemonTarget({ home: "/tmp/b" }, env)).toEqual({ kind: "instance", home: "/tmp/b" });
  expect(selectDaemonTarget({ host: "chosen:23456" }, env)).toEqual({
    kind: "endpoint",
    host: "chosen:23456",
  });
  expect(() => selectDaemonTarget({}, env)).toThrow();
  expect(() => selectDaemonTarget({ home: "/tmp/b", host: "chosen:23456" }, {})).toThrow();
});

test("slow relay connections get the full handshake budget, including status probes", () => {
  const relay = { kind: "endpoint", host: "relay://relay.example:443/srv?key=key" } as const;
  const direct = { kind: "endpoint", host: "127.0.0.1:6767" } as const;
  expect(defaultConnectTimeout(relay)).toBe(90_000);
  expect(defaultConnectTimeout(relay, 1_500)).toBe(90_000);
  expect(defaultConnectTimeout(direct)).toBe(15_000);
  expect(defaultConnectTimeout(direct, 1_500)).toBe(1_500);
});

test("endpoint connections resolve local credentials from PASEO_HOME", () => {
  expect(
    resolveClientPaseoHome(
      { kind: "endpoint", host: "localhost:6767" },
      { PASEO_HOME: "/tmp/custom-home" },
    ),
  ).toBe("/tmp/custom-home");
});

test("local operations ignore routing environment but reject an explicit endpoint", () => {
  expect(
    selectDaemonTarget({}, { PASEO_HOME: "/tmp/b", PASEO_HOST: "unused:12345" }, true),
  ).toEqual({ kind: "instance", home: "/tmp/b" });
  expect(() => selectDaemonTarget({ host: "chosen:23456" }, {}, true)).toThrow();
});

test("endpoint descriptions redact pairing material and credentials", () => {
  expect(
    describeDaemonTarget({
      kind: "endpoint",
      host: "tcp://user:private@example.test:23456?password=secret",
    }),
  ).not.toMatch(/private|secret/);
  expect(
    describeDaemonTarget({ kind: "endpoint", host: "https://app.paseo.sh/#offer=private" }),
  ).not.toContain("private");
  const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
  expect(
    describeDaemonTarget({
      kind: "endpoint",
      host: `relay://relay.paseo.sh:443/srv_example?key=pk&route=${routeId}&ssl=true`,
    }),
  ).toBe("relay://relay.paseo.sh:443/srv_example");
  expect(
    describeDaemonTarget({
      kind: "endpoint",
      host: `wss://relay.paseo.sh/ws?serverId=${routeId}&role=client&v=2`,
    }),
  ).not.toContain(routeId);
});

test("a pairing offer without a URL prefix still redacts its key", () => {
  const offer = {
    v: 2,
    serverId: "srv_example",
    daemonPublicKeyB64: "example-secret",
    relay: { endpoint: "localhost:6767", useTls: false },
  };
  const host = `#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
  expect(describeDaemonTarget({ kind: "endpoint", host })).toBe(
    "relay://localhost:6767/srv_example",
  );
});

test("malformed endpoint diagnostics never expose the supplied credential", () => {
  const target = { kind: "endpoint" as const, host: "alice:example-secret@localhost:6767" };
  expect(describeDaemonTarget(target)).not.toContain("example-secret");
  for (const message of [
    `Invalid connection ${target.host}`,
    `Cannot connect to daemon at ${target.host}`,
  ]) {
    const diagnostic = buildDaemonConnectionCommandError({ target, error: new Error(message) });
    expect(JSON.stringify(diagnostic)).not.toContain("example-secret");
  }
});

test("TLS guidance keeps port 80 from the bare endpoint", () => {
  const result = buildDaemonConnectionCommandError({
    target: { kind: "endpoint", host: "example.test:80" },
    error: new Error("Unexpected server response: 400"),
  });
  expect(result.details).toContain("wss://example.test:80/ws");
});

test("a refused connection points at the endpoint and credentials", () => {
  const result = buildDaemonConnectionCommandError({
    target: { kind: "endpoint", host: "example.test:12345" },
    error: new Error("connect ECONNREFUSED"),
  });
  expect(result.details).toContain("Check the selected endpoint and credentials");
});

test.each([
  "connect EPERM /tmp/paseo/owner.sock",
  "connect EACCES /tmp/paseo/owner.sock",
  "EPERM: operation not permitted, open '/tmp/paseo/home/cli-client-id'",
])("a process the system keeps from the daemon is not told to start one: %s", (message) => {
  const target = { kind: "instance", home: "/tmp/paseo/home" } as const;
  const result = buildDaemonConnectionCommandError({ target, error: new Error(message) });
  expect(result.details).toBe(
    "This process is not permitted to reach the daemon. If it runs in a sandbox, run the command outside it.",
  );
  // `paseo project` and `paseo auth` wrap the error a second time.
  expect(buildDaemonConnectionCommandError({ target, error: result })).toEqual(result);
});

test.each(["EPERM", "EACCES"])(
  "a structured %s error code gets permission advice without matching message text",
  (code) => {
    const target = { kind: "instance", home: "/tmp/paseo/home" } as const;
    const error = Object.assign(new Error("operation not permitted"), { code });
    const result = buildDaemonConnectionCommandError({ target, error });
    expect(result.details).toBe(
      "This process is not permitted to reach the daemon. If it runs in a sandbox, run the command outside it.",
    );
    expect(buildDaemonConnectionCommandError({ target, error: result })).toEqual(result);
  },
);

test("a path that only mentions EPERM keeps the usual advice", () => {
  const target = { kind: "instance", home: "/tmp/EPERM" } as const;
  const error = new Error("connect ENOENT /tmp/EPERM/owner.sock");
  const result = buildDaemonConnectionCommandError({ target, error });
  expect(result.details).toBe('Start with: paseo daemon start --home "/tmp/EPERM"');
  expect(buildDaemonConnectionCommandError({ target, error: result })).toEqual(result);
});

test("explicit network targets use the supplied password", () => {
  expect(resolveDaemonPassword("tcp://localhost:6767?password=explicit")).toBe("explicit");
});
test.each(["/tmp/paseo.sock", "\\\\.\\pipe\\paseo", "localhost:6767", "[::1]:6767", "6767"])(
  "validated bare target %s keeps its spelling in command hints",
  (host) => {
    expect(describeDaemonTarget({ kind: "endpoint", host })).toBe(host);
  },
);

test("validated URI command hints preserve their transport address without credentials", () => {
  const ssh = describeDaemonTarget({
    kind: "endpoint",
    host: "ssh://deploy@build-box:2222?daemonPort=7777&password=example-secret",
  });
  expect(ssh).not.toContain("example-secret");
  expect(parseHostTarget(ssh)).toMatchObject({
    kind: "ssh",
    ssh: { host: "deploy@build-box", sshPort: 2222, daemonPort: 7777 },
  });
  const ws = describeDaemonTarget({
    kind: "endpoint",
    host: "wss://example.test/custom-ws?authorization=example-secret",
  });
  expect(ws).not.toContain("example-secret");
  expect(new URL(ws).pathname).toBe("/custom-ws");
  expect(
    describeDaemonTarget({
      kind: "endpoint",
      host: "tcp://localhost:6767?daemonPort=example-secret&ssl=example-secret",
    }),
  ).not.toContain("example-secret");
});

test("omits CLI deviceKeyStore on owner IPC and password-only commands, keeping it for invites and key auth", () => {
  expect(shouldAttachCliDeviceKeyStore({ hasOwnerEndpoint: true })).toBe(false);
  expect(shouldAttachCliDeviceKeyStore({ hasOwnerEndpoint: false, password: "secret" })).toBe(
    false,
  );
  expect(
    shouldAttachCliDeviceKeyStore({
      hasOwnerEndpoint: false,
      password: "secret",
      invite: "inv_123",
    }),
  ).toBe(true);
  expect(shouldAttachCliDeviceKeyStore({ hasOwnerEndpoint: false, invite: "inv_123" })).toBe(true);
  expect(shouldAttachCliDeviceKeyStore({ hasOwnerEndpoint: false })).toBe(true);
});
