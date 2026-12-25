import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import type { AccessPolicy } from "@getpaseo/protocol/access";
import { render } from "../../output/render.js";
import {
  runDisableCommand,
  runEnableCommand,
  runRequireRelayInvitesCommand,
  runStatusCommand,
} from "./commands.js";

interface HostState {
  independentHostPassword: boolean;
  passwordConfigured: boolean;
  mode: AccessPolicy["mode"];
  relayRequiresAuth: boolean;
}

const UPDATED_AT = "2026-01-01T00:00:00.000Z";
const OWNER = { id: "owner", service: false, label: "Owner" };
const DISCONNECTED = 2;

/** A running host, in any state, that answers what the access policy commands ask. */
async function startFakeHost(state: HostState) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws" });
  await once(server, "listening");
  server.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        type: string;
        message?: {
          type?: string;
          requestId?: string;
          mode?: AccessPolicy["mode"];
          relayRequiresAuth?: boolean;
        };
      };
      const reply = (message: unknown) => socket.send(JSON.stringify({ type: "session", message }));
      if (frame.type === "hello") {
        reply({
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_cli_access_test",
            passwordConfigured: state.passwordConfigured,
            features: {
              daemonAccounts: true,
              ...(state.independentHostPassword ? { independentHostPassword: true } : {}),
            },
          },
        });
      } else if (frame.message?.type === "access.status.get.request") {
        reply({
          type: "access.status.get.response",
          payload: {
            requestId: frame.message.requestId,
            policy: policyOf(state),
            currentAccount: { ...OWNER, avatarRevision: null, permissions: [] },
          },
        });
      } else if (frame.message?.type === "access.policy.set.request") {
        const { requestId, mode, relayRequiresAuth } = frame.message;
        // Turning access control on also makes the relay invite-only, as on a real host.
        const after = {
          ...state,
          ...definedOnly({ mode, relayRequiresAuth }),
          ...(mode === "protected" ? { relayRequiresAuth: true } : {}),
        };
        reply({
          type: "access.policy.set.response",
          payload: {
            requestId,
            policy: policyOf(after),
            disconnectedSessionCount: DISCONNECTED,
          },
        });
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fake host has no port");
  return {
    host: `127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function policyOf({ mode, relayRequiresAuth }: HostState): AccessPolicy {
  return { mode, relayRequiresAuth, updatedAt: UPDATED_AT };
}

function definedOnly(change: Partial<HostState>): Partial<HostState> {
  return Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined));
}

const PASSWORD_NOTE =
  "A daemon password also admits its holder and keeps access control on. Manage it with: paseo daemon set-password";

function statusText(accessControl: string, ...notes: string[]): string {
  return [
    `Access control: ${accessControl}`,
    "Account:        Owner (owner)",
    "Daemon:         running",
    ...notes,
  ].join("\n");
}

const ON_TIED = "on (clients must be paired devices or hold an invitation)";
const OFF_TIED = "off (no pairing required)";
const OFF_RELAY_TIED = "off for direct connections, the relay requires an invitation";

const EITHER = "(host password or invite required: anyone with either can connect)";
const INVITE = "(invite required: only people you invite can connect)";
const RELAY_ONLY = "(no sign-in required on direct connections: invite required over the relay)";
const ANYONE = "(no sign-in required: anyone who can reach this host can connect)";

/** [host password set, access control, invites required over relay, "Access control:" text] */
type Row = [boolean, AccessPolicy["mode"], boolean, string];

const hostsThatKeepThemApart: Row[] = [
  [false, "open", false, `off ${ANYONE}`],
  [false, "open", true, `off ${RELAY_ONLY}`],
  [false, "protected", false, `on ${INVITE}`],
  [false, "protected", true, `on ${INVITE}`],
  [true, "open", false, `off ${EITHER}`],
  [true, "open", true, `off ${EITHER}`],
  [true, "protected", false, `on ${EITHER}`],
  [true, "protected", true, `on ${EITHER}`],
];

const hostsThatTieThem: Row[] = [
  [false, "open", false, OFF_TIED],
  [false, "open", true, OFF_RELAY_TIED],
  [false, "protected", false, ON_TIED],
  [false, "protected", true, ON_TIED],
  [true, "open", false, OFF_TIED],
  [true, "open", true, OFF_RELAY_TIED],
  [true, "protected", false, ON_TIED],
  [true, "protected", true, ON_TIED],
];

type Policy = Pick<HostState, "mode" | "relayRequiresAuth">;

/** What each command leaves the host's policy as. Only the ones that change it report sessions. */
const COMMANDS = {
  status: { run: runStatusCommand, changes: null },
  enable: { run: runEnableCommand, changes: { mode: "protected", relayRequiresAuth: true } },
  disable: { run: runDisableCommand, changes: { mode: "open" } },
  "require-relay-invites": {
    run: runRequireRelayInvitesCommand,
    changes: { relayRequiresAuth: true },
  },
} satisfies Record<string, { run: typeof runStatusCommand; changes: Partial<Policy> | null }>;

function accessLine(rows: Row[], passwordConfigured: boolean, policy: Policy): string {
  const row = rows.find(
    ([password, mode, relay]) =>
      password === passwordConfigured && mode === policy.mode && relay === policy.relayRequiresAuth,
  );
  if (!row) throw new Error("no row for this state");
  return row[3];
}

describe.each(Object.entries(COMMANDS))("access %s command", (_name, command) => {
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

  async function runAgainst(state: HostState) {
    fakeHost = await startFakeHost(state);
    const result = await command.run(
      { daemonTarget: { kind: "endpoint", host: fakeHost.host } },
      new Command(),
    );
    return {
      human: render(result, { format: "table" }),
      json: JSON.parse(render(result, { format: "json" })) as unknown,
    };
  }

  /** The output for a host that ends up with `policy`: the access line, then `notes`. */
  function expected(accessControl: string, policy: Policy, notes: string[]) {
    const disconnected = command.changes ? [`Disconnected ${DISCONNECTED} other session(s).`] : [];
    return {
      human: statusText(accessControl, ...notes, ...disconnected),
      json: {
        ...policy,
        updatedAt: UPDATED_AT,
        account: OWNER,
        offline: false,
        ...(command.changes ? { disconnectedSessionCount: DISCONNECTED } : {}),
      },
    };
  }

  test.each(hostsThatKeepThemApart)(
    "on a host keeping them apart: password %s, access %s, relay invites %s",
    async (passwordConfigured, mode, relayRequiresAuth) => {
      const after = { mode, relayRequiresAuth, ...command.changes };

      const output = await runAgainst({
        independentHostPassword: true,
        passwordConfigured,
        mode,
        relayRequiresAuth,
      });

      const line = accessLine(hostsThatKeepThemApart, passwordConfigured, after);
      expect(output).toEqual(expected(line, after, []));
    },
  );

  test.each(hostsThatTieThem)(
    "on a host tying them together: password %s, access %s, relay invites %s",
    async (passwordConfigured, mode, relayRequiresAuth) => {
      const after = { mode, relayRequiresAuth, ...command.changes };

      const output = await runAgainst({
        independentHostPassword: false,
        passwordConfigured,
        mode,
        relayRequiresAuth,
      });

      const line = accessLine(hostsThatTieThem, passwordConfigured, after);
      expect(output).toEqual(expected(line, after, [PASSWORD_NOTE]));
    },
  );
});
