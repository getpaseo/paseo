import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { AccessPolicy } from "@getpaseo/protocol/access";
import { render } from "../../output/render.js";
import {
  runDisableCommand,
  runEnableCommand,
  runInviteCommand,
  runListCommand,
  runRequireRelayInvitesCommand,
  runRevokeCommand,
  runStatusCommand,
} from "./commands.js";

interface Policy {
  mode: AccessPolicy["mode"];
  relayRequiresAuth: boolean;
}

interface DaemonStatusReply {
  listen: string | null;
  extraListeners?: Array<{ address: string; state: "waiting" | "listening" }>;
  tailscale?: {
    ip: string | null;
    address: string | null;
    state: "unavailable" | "off" | "waiting" | "on";
    lockedBy?: "main" | "launch";
  };
}

interface HostState {
  independentHostPassword: boolean;
  passwordConfigured: boolean;
  policy: Policy;
  /** What the host answers a policy change with, and reports from then on. */
  policyAfterChange?: Policy;
  disconnectedSessionCount?: number;
  /** When set, answers `daemon.get_status.request` with this payload (or closes without replying if `"fail"`). */
  daemonStatus?: DaemonStatusReply | "fail";
  /** Server features reported during hello. */
  daemonStatusRpc?: boolean;
}

const UPDATED_AT = "2026-01-01T00:00:00.000Z";
const OWNER = { id: "owner", service: false, label: "Owner" };
const DISCONNECTED = 2;

function replyDaemonStatus(
  reply: (message: unknown) => void,
  requestId: string | undefined,
  daemonStatus: HostState["daemonStatus"],
) {
  if (daemonStatus === "fail") {
    reply({
      type: "rpc_error",
      payload: { requestId, error: "status unavailable", code: "internal_error" },
    });
    return;
  }
  reply({
    type: "daemon.get_status.response",
    payload: {
      requestId,
      serverId: "srv_cli_access_test",
      pid: process.pid,
      nodePath: process.execPath,
      providers: [],
      ...(daemonStatus ?? { listen: null }),
    },
  });
}

function replyHello(reply: (message: unknown) => void, state: HostState) {
  reply({
    type: "status",
    payload: {
      status: "server_info",
      serverId: "srv_cli_access_test",
      passwordConfigured: state.passwordConfigured,
      features: {
        daemonAccounts: true,
        ...(state.daemonStatusRpc ? { daemonStatusRpc: true } : {}),
        ...(state.independentHostPassword ? { independentHostPassword: true } : {}),
      },
    },
  });
}

/** A running host that answers the access policy commands with the policies it is given. */
async function startFakeHost(state: HostState) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws" });
  await once(server, "listening");
  let policy = state.policy;
  const changeRequests: unknown[] = [];
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        type: string;
        message?: { type?: string; requestId?: string };
      };
      const reply = (message: unknown) => socket.send(JSON.stringify({ type: "session", message }));
      if (frame.type === "hello") {
        replyHello(reply, state);
      } else if (frame.message?.type === "access.status.get.request") {
        reply({
          type: "access.status.get.response",
          payload: {
            requestId: frame.message.requestId,
            policy: { ...policy, updatedAt: UPDATED_AT },
            currentAccount: { ...OWNER, avatarRevision: null, permissions: [] },
          },
        });
      } else if (frame.message?.type === "access.policy.set.request") {
        const { type: _type, requestId, ...change } = frame.message;
        changeRequests.push(change);
        policy = state.policyAfterChange ?? policy;
        reply({
          type: "access.policy.set.response",
          payload: {
            requestId,
            policy: { ...policy, updatedAt: UPDATED_AT },
            disconnectedSessionCount: state.disconnectedSessionCount ?? DISCONNECTED,
          },
        });
      } else if (frame.message?.type === "access.accounts.list.request") {
        reply({
          type: "access.accounts.list.response",
          payload: {
            requestId: frame.message.requestId,
            accounts: [
              {
                ...OWNER,
                avatarRevision: null,
                permissions: ["daemon.read", "daemon.manage", "access.manage"],
                credentials: [
                  {
                    id: "cred_owner_1",
                    accountId: "owner",
                    alg: "ed25519",
                    publicKeyB64: "pk_owner",
                    label: "MacBook Pro",
                    clientType: "desktop",
                    createdAt: UPDATED_AT,
                    lastUsedAt: UPDATED_AT,
                    revokedAt: null,
                  },
                ],
              },
              {
                id: "acc_coowner",
                service: false,
                label: "Sam",
                avatarRevision: null,
                permissions: ["daemon.read", "daemon.manage", "access.manage"],
                credentials: [],
              },
              {
                id: "acc_alex",
                service: false,
                label: "Alex",
                avatarRevision: null,
                permissions: ["daemon.read", "workspace.read", "workspace.write"],
                credentials: [],
              },
              {
                id: "plugin:ci",
                service: true,
                label: "CI",
                avatarRevision: null,
                permissions: ["daemon.read"],
                credentials: [],
              },
            ],
            invitations: [
              {
                id: "inv_1",
                targetKind: "new_account",
                targetAccountId: null,
                targetLabel: "Jordan",
                targetPermissions: ["daemon.read", "workspace.read"],
                expiresAt: UPDATED_AT,
                createdByAccountId: "owner",
                createdAt: UPDATED_AT,
              },
            ],
          },
        });
      } else if (frame.message?.type === "access.credential.revoke.request") {
        reply({
          type: "access.credential.revoke.response",
          payload: { requestId: frame.message.requestId, revoked: true },
        });
      } else if (frame.message?.type === "access.invitation.revoke.request") {
        reply({
          type: "access.invitation.revoke.response",
          payload: { requestId: frame.message.requestId, revoked: true },
        });
      } else if (frame.message?.type === "access.invitation.create.request") {
        reply({
          type: "access.invitation.create.response",
          payload: {
            requestId: frame.message.requestId,
            token: "tok_simulated_invite_123456",
            invitation: {
              id: "inv_sim_1",
              targetKind: "existing_account",
              targetAccountId: "owner",
              targetLabel: null,
              targetPermissions: null,
              createdByAccountId: "owner",
              createdAt: UPDATED_AT,
              expiresAt: "2026-12-31T00:00:00.000Z",
            },
          },
        });
      } else if (frame.message?.type === "daemon.get_pairing_offer.request") {
        reply({
          type: "daemon.get_pairing_offer.response",
          payload: {
            requestId: frame.message.requestId,
            relayEnabled: false,
            url: "",
          },
        });
      } else if (frame.message?.type === "daemon.get_status.request") {
        replyDaemonStatus(reply, frame.message.requestId, state.daemonStatus);
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake host has no port");
  return {
    host: `127.0.0.1:${address.port}`,
    changeRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const PASSWORD_NOTE =
  "A host password also admits its holder and keeps access control on. Manage it with: paseo daemon set-password";

function statusText(accessControl: string, ...notes: string[]): string {
  return [
    `Access control: ${accessControl}`,
    "Account:        Owner (owner)",
    "Daemon:         running",
    ...notes,
  ].join("\n");
}

const ON_TIED = "on (devices must be signed in or hold an invite)";
const OFF_TIED = "off (no sign-in required)";
const OFF_RELAY_TIED = "off for direct connections, the relay requires an invite";

const EITHER = "(host password or invite required: anyone with either can connect)";
const INVITE = "(invite required: only invited accounts can connect)";
const RELAY_ONLY = "(no sign-in required on direct connections: invite required over the relay)";
const ANYONE = "(no sign-in required: anyone who can reach this host can connect)";

const OPEN: Policy = { mode: "open", relayRequiresAuth: false };
const OPEN_RELAY_INVITES: Policy = { mode: "open", relayRequiresAuth: true };
const PROTECTED: Policy = { mode: "protected", relayRequiresAuth: true };
const PROTECTED_WITHOUT_RELAY_INVITES: Policy = { mode: "protected", relayRequiresAuth: false };

/** [host password set, the host's policy, "Access control:" text] */
type StatusRow = [boolean, Policy, string];

const statusOnHostsThatKeepThemApart: StatusRow[] = [
  [false, OPEN, `off ${ANYONE}`],
  [false, OPEN_RELAY_INVITES, `off ${RELAY_ONLY}`],
  [false, PROTECTED_WITHOUT_RELAY_INVITES, `on ${INVITE}`],
  [false, PROTECTED, `on ${INVITE}`],
  [true, OPEN, `off ${EITHER}`],
  [true, OPEN_RELAY_INVITES, `off ${EITHER}`],
  [true, PROTECTED_WITHOUT_RELAY_INVITES, `on ${EITHER}`],
  [true, PROTECTED, `on ${EITHER}`],
];

const statusOnHostsThatTieThem: StatusRow[] = [
  [false, OPEN, OFF_TIED],
  [false, OPEN_RELAY_INVITES, OFF_RELAY_TIED],
  [false, PROTECTED_WITHOUT_RELAY_INVITES, ON_TIED],
  [false, PROTECTED, ON_TIED],
  [true, OPEN, OFF_TIED],
  [true, OPEN_RELAY_INVITES, OFF_RELAY_TIED],
  [true, PROTECTED_WITHOUT_RELAY_INVITES, ON_TIED],
  [true, PROTECTED, ON_TIED],
];

/** Each command that changes the policy, what it asks the host, and what the host answers. */
const CHANGES = {
  enable: {
    run: runEnableCommand,
    request: { mode: "protected" },
    before: OPEN,
    after: PROTECTED,
  },
  disable: {
    run: runDisableCommand,
    request: { mode: "open" },
    before: PROTECTED,
    after: OPEN_RELAY_INVITES,
  },
  "require-relay-invites": {
    run: runRequireRelayInvitesCommand,
    request: { relayRequiresAuth: true },
    before: OPEN,
    after: OPEN_RELAY_INVITES,
  },
};

/** [command, host password set, text on a host keeping them apart, on a host tying them] */
const changeRows: Array<[keyof typeof CHANGES, boolean, string, string]> = [
  ["enable", false, `on ${INVITE}`, ON_TIED],
  ["enable", true, `on ${EITHER}`, ON_TIED],
  ["disable", false, `off ${RELAY_ONLY}`, OFF_RELAY_TIED],
  ["disable", true, `off ${EITHER}`, OFF_RELAY_TIED],
  ["require-relay-invites", false, `off ${RELAY_ONLY}`, OFF_RELAY_TIED],
  ["require-relay-invites", true, `off ${EITHER}`, OFF_RELAY_TIED],
];

describe("access policy commands", () => {
  let home: string;
  let fakeHost: Awaited<ReturnType<typeof startFakeHost>> | null = null;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paseo-cli-access-"));
    // A `--host` command keeps its client id in the caller's home.
    vi.stubEnv("PASEO_HOME", home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fakeHost?.close();
    fakeHost = null;
    await rm(home, { recursive: true, force: true });
  });

  async function runAgainst(command: typeof runStatusCommand, state: HostState) {
    fakeHost = await startFakeHost(state);
    const result = await command(
      { daemonTarget: { kind: "endpoint", host: fakeHost.host } },
      new Command(),
    );
    return {
      human: render(result, { format: "table" }),
      json: JSON.parse(render(result, { format: "json" })) as unknown,
      changeRequests: fakeHost.changeRequests,
    };
  }

  function statusData(policy: Policy) {
    return { ...policy, updatedAt: UPDATED_AT, account: OWNER, offline: false };
  }

  test.each(statusOnHostsThatKeepThemApart)(
    "status on a host keeping them apart: password %s, %o",
    async (passwordConfigured, policy, accessControl) => {
      const output = await runAgainst(runStatusCommand, {
        independentHostPassword: true,
        passwordConfigured,
        policy,
      });

      expect(output.human).toBe(statusText(accessControl));
      expect(output.json).toEqual(statusData(policy));
    },
  );

  test.each(statusOnHostsThatTieThem)(
    "status on a host tying them together: password %s, %o",
    async (passwordConfigured, policy, accessControl) => {
      const output = await runAgainst(runStatusCommand, {
        independentHostPassword: false,
        passwordConfigured,
        policy,
      });

      expect(output.human).toBe(statusText(accessControl, PASSWORD_NOTE));
      expect(output.json).toEqual(statusData(policy));
    },
  );

  const disconnected = `Disconnected ${DISCONNECTED} other connections.`;

  test.each(changeRows)(
    "%s on a host keeping them apart: password %s",
    async (name, passwordConfigured, accessControl) => {
      const { run, request, before, after } = CHANGES[name];

      const output = await runAgainst(run, {
        independentHostPassword: true,
        passwordConfigured,
        policy: before,
        policyAfterChange: after,
      });

      expect(output.changeRequests).toEqual([request]);
      expect(output.human).toBe(statusText(accessControl, disconnected));
      expect(output.json).toEqual({
        ...statusData(after),
        disconnectedSessionCount: DISCONNECTED,
      });
    },
  );

  test.each(changeRows)(
    "%s on a host tying them together: password %s",
    async (name, passwordConfigured, _apart, accessControl) => {
      const { run, request, before, after } = CHANGES[name];

      const output = await runAgainst(run, {
        independentHostPassword: false,
        passwordConfigured,
        policy: before,
        policyAfterChange: after,
      });

      expect(output.changeRequests).toEqual([request]);
      expect(output.human).toBe(statusText(accessControl, PASSWORD_NOTE, disconnected));
      expect(output.json).toEqual({
        ...statusData(after),
        disconnectedSessionCount: DISCONNECTED,
      });
    },
  );

  test("uses singular wording when exactly one other connection disconnects", async () => {
    const output = await runAgainst(runEnableCommand, {
      independentHostPassword: true,
      passwordConfigured: false,
      policy: OPEN,
      policyAfterChange: PROTECTED,
      disconnectedSessionCount: 1,
    });

    expect(output.human).toBe(statusText(`on ${INVITE}`, "Disconnected 1 other connection."));
  });

  test("ls reports owner, collaborator, and service roles in table and JSON output", async () => {
    fakeHost = await startFakeHost({
      independentHostPassword: true,
      passwordConfigured: false,
      policy: PROTECTED,
    });
    const result = await runListCommand(
      { daemonTarget: { kind: "endpoint", host: fakeHost.host } },
      new Command(),
    );
    const human = render(result, { format: "table" });
    const json = JSON.parse(render(result, { format: "json" })) as {
      accounts: Array<{ id: string; label: string; role: string; service: boolean }>;
    };

    expect(human).toMatch(/ACCOUNT\s+NAME\s+ROLE\s+DEVICES/);
    expect(human).toMatch(/^owner\s+Owner\s+owner\s+1\s*$/m);
    expect(human).toMatch(/^acc_coowner\s+Sam\s+owner\s+0\s*$/m);
    expect(human).toMatch(/^acc_alex\s+Alex\s+collaborator\s+0\s*$/m);
    expect(human).toMatch(/^plugin:ci\s+CI\s+service\s+0\s*$/m);
    expect(human).toMatch(/DEVICE\s+ACCOUNT\s+NAME\s+TYPE\s+LAST USED/);
    expect(human).toMatch(/INVITE\s+FOR\s+EXPIRES/);
    expect(human).not.toMatch(/\buser\b/);

    expect(json.accounts.map(({ id, role, service }) => ({ id, role, service }))).toEqual([
      { id: "owner", role: "owner", service: false },
      { id: "acc_coowner", role: "owner", service: false },
      { id: "acc_alex", role: "collaborator", service: false },
      { id: "plugin:ci", role: "service", service: true },
    ]);
  });

  test("revoke uses device and invite wording in human output while keeping JSON kind", async () => {
    fakeHost = await startFakeHost({
      independentHostPassword: true,
      passwordConfigured: false,
      policy: PROTECTED,
    });
    const cred = await runRevokeCommand(
      "cred_owner_1",
      { daemonTarget: { kind: "endpoint", host: fakeHost.host } },
      new Command(),
    );
    expect(render(cred, { format: "table" })).toBe("Revoked device cred_owner_1.");
    expect(JSON.parse(render(cred, { format: "json" }))).toEqual({
      id: "cred_owner_1",
      kind: "credential",
      revoked: true,
    });

    const inv = await runRevokeCommand(
      "inv_1",
      { daemonTarget: { kind: "endpoint", host: fakeHost.host } },
      new Command(),
    );
    expect(render(inv, { format: "table" })).toBe("Revoked invite inv_1.");
    expect(JSON.parse(render(inv, { format: "json" }))).toEqual({
      id: "inv_1",
      kind: "invitation",
      revoked: true,
    });
  });

  async function writeInstancePidLock(instanceHome: string, listen: string, ownerEndpoint: string) {
    await writeFile(
      path.join(instanceHome, "paseo.pid"),
      JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        hostname: hostname(),
        uid: typeof process.getuid === "function" ? process.getuid() : 0,
        listen,
        ownerEndpoint,
      }),
    );
  }

  test("invite falls back to Tailscale when main listen is 0.0.0.0", async () => {
    fakeHost = await startFakeHost({
      independentHostPassword: true,
      passwordConfigured: false,
      policy: PROTECTED,
      daemonStatusRpc: true,
      daemonStatus: {
        listen: "0.0.0.0:6767",
        extraListeners: [],
        tailscale: {
          ip: "100.64.0.7",
          address: "100.64.0.7:6767",
          state: "on",
          lockedBy: "main",
        },
      },
    });
    await writeInstancePidLock(home, "0.0.0.0:6767", fakeHost.host);

    const result = await runInviteCommand(
      { daemonTarget: { kind: "instance", home }, addDevice: "owner" },
      new Command(),
    );
    expect(result.data.links.direct).toBe(`tcp://100.64.0.7:6767?invite=${result.data.token}`);
  });

  test("invite prefers an active LAN extra listener over Tailscale", async () => {
    fakeHost = await startFakeHost({
      independentHostPassword: true,
      passwordConfigured: false,
      policy: PROTECTED,
      daemonStatusRpc: true,
      daemonStatus: {
        listen: "127.0.0.1:6767",
        extraListeners: [{ address: "192.0.2.10:6767", state: "listening" }],
        tailscale: {
          ip: "100.64.0.7",
          address: "100.64.0.7:6767",
          state: "on",
        },
      },
    });
    await writeInstancePidLock(home, "127.0.0.1:6767", fakeHost.host);

    const result = await runInviteCommand(
      { daemonTarget: { kind: "instance", home }, addDevice: "owner" },
      new Command(),
    );
    expect(result.data.links.direct).toBe(`tcp://192.0.2.10:6767?invite=${result.data.token}`);
  });

  test("invite skips a waiting extra listener and uses Tailscale", async () => {
    fakeHost = await startFakeHost({
      independentHostPassword: true,
      passwordConfigured: false,
      policy: PROTECTED,
      daemonStatusRpc: true,
      daemonStatus: {
        listen: "127.0.0.1:6767",
        extraListeners: [{ address: "192.0.2.10:6767", state: "waiting" }],
        tailscale: {
          ip: "100.64.0.7",
          address: "100.64.0.7:6767",
          state: "on",
        },
      },
    });
    await writeInstancePidLock(home, "127.0.0.1:6767", fakeHost.host);

    const result = await runInviteCommand(
      { daemonTarget: { kind: "instance", home }, addDevice: "owner" },
      new Command(),
    );
    expect(result.data.links.direct).toBe(`tcp://100.64.0.7:6767?invite=${result.data.token}`);
  });

  test("invite falls back to instance listen address when daemon status fails", async () => {
    fakeHost = await startFakeHost({
      independentHostPassword: true,
      passwordConfigured: false,
      policy: PROTECTED,
      daemonStatusRpc: true,
      daemonStatus: "fail",
    });
    await writeInstancePidLock(home, "192.0.2.10:6767", fakeHost.host);

    const result = await runInviteCommand(
      { daemonTarget: { kind: "instance", home }, addDevice: "owner" },
      new Command(),
    );
    expect(result.data.links.direct).toBe(`tcp://192.0.2.10:6767?invite=${result.data.token}`);
  });

  test("invite with explicit --host never substitutes daemon-reported private addresses", async () => {
    fakeHost = await startFakeHost({
      independentHostPassword: true,
      passwordConfigured: false,
      policy: PROTECTED,
      daemonStatusRpc: true,
      daemonStatus: {
        listen: "0.0.0.0:6767",
        extraListeners: [{ address: "192.0.2.10:6767", state: "listening" }],
        tailscale: {
          ip: "100.64.0.7",
          address: "100.64.0.7:6767",
          state: "on",
          lockedBy: "main",
        },
      },
    });

    const result = await runInviteCommand(
      { daemonTarget: { kind: "endpoint", host: fakeHost.host }, addDevice: "owner" },
      new Command(),
    );
    expect(result.data.links.direct).toBeUndefined();
  });
});
