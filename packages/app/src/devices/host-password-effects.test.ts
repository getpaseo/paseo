import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import { describe, expect, test } from "vitest";
import {
  describePasswordChange,
  type PasswordHost,
  type PasswordHostAccounts,
} from "./host-password-effects";
import type { LiveClients } from "./live-clients";

const OPEN = { mode: "open", relayRequiresAuth: false } as const;
const RELAY_INVITE_ONLY = { mode: "open", relayRequiresAuth: true } as const;
const ACCESS_CONTROL_ON = { mode: "protected", relayRequiresAuth: true } as const;

function session(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    principalId: "owner",
    isCurrentSession: false,
    name: sessionId,
    platform: null,
    clientType: "browser",
    appVersion: null,
    transport: "direct",
    authMethod: "unprotected",
    permissions: [],
    connectedAt: "2026-12-25T00:00:00Z",
    socketCount: 1,
    ...overrides,
  };
}

function connected(...sessions: DaemonSessionSummary[]): LiveClients {
  return { status: "ready", sessions };
}

/** This device came in with the host password and has no saved sign-in. */
const HERE_BY_PASSWORD = connected(
  session("here", { isCurrentSession: true, authMethod: "password" }),
);

const STABLE: PasswordHost = {
  isLocalCredential: false,
  clients: HERE_BY_PASSWORD,
  accounts: null,
};

/** A host whose password and access control do not change each other. */
function independent(
  accounts: Partial<PasswordHostAccounts> = {},
  host: Partial<PasswordHost> = {},
): PasswordHost {
  return {
    isLocalCredential: false,
    clients: HERE_BY_PASSWORD,
    ...host,
    accounts: {
      independentHostPassword: true,
      policy: OPEN,
      accountLabel: "Mo",
      currentCredentialId: null,
      ...accounts,
    },
  };
}

/** A host whose password holds access control on, and leaves it on when it goes. */
function coupled(
  accounts: Partial<PasswordHostAccounts> = {},
  host: Partial<PasswordHost> = {},
): PasswordHost {
  return independent({ independentHostPassword: false, ...accounts }, host);
}

describe("setting the host password", () => {
  test("lists every other connection made without signing in, command line and MCP included", () => {
    const clients = connected(
      session("here", { isCurrentSession: true }),
      session("phone"),
      session("cli", { clientType: "cli" }),
      session("mcp", { clientType: "mcp" }),
      // Came in with a password this host no longer has.
      session("stale", { authMethod: "password" }),
      session("signed-in", { authMethod: "device_key", credentialId: "cred" }),
      session("desktop", { authMethod: "local_credential" }),
      session("hub", { authMethod: "hub" }),
      session("plugin", { authMethod: "plugin" }),
    );
    expect(describePasswordChange("set", independent({}, { clients }))).toMatchObject({
      sentence: "set",
      accountName: null,
      warning: null,
      impact: { clientsStatus: "ready" },
      signInAfter: null,
    });
    expect(
      describePasswordChange("set", independent({}, { clients })).impact?.disconnects.map(
        (item) => item.sessionId,
      ),
    ).toEqual(["phone", "cli", "mcp", "stale"]);
  });

  test("says so while the connected devices are not known", () => {
    const loading = independent({}, { clients: { status: "loading" } });
    const failed = independent({}, { clients: { status: "error", message: "gone" } });
    expect(describePasswordChange("set", loading).impact).toMatchObject({
      clientsStatus: "loading",
      disconnects: [],
    });
    expect(describePasswordChange("set", failed).impact).toMatchObject({
      clientsStatus: "error",
      disconnects: [],
    });
  });

  test("a host without accounts gets the same sentence", () => {
    expect(describePasswordChange("set", STABLE)).toMatchObject({ sentence: "set", warning: null });
  });

  test("a host whose password holds access control on says so, and warns before the relay closes", () => {
    expect(describePasswordChange("set", coupled({ policy: OPEN }))).toMatchObject({
      sentence: "set_holds_access_control",
      warning: "relay_stays_invite_only",
    });
    expect(describePasswordChange("set", coupled({ policy: RELAY_INVITE_ONLY }))).toMatchObject({
      sentence: "set_holds_access_control",
      warning: null,
    });
  });
});

describe("changing the host password", () => {
  test("everyone using it is signed out, except where devices keep a saved sign-in", () => {
    const signsOut = { sentence: "change", warning: null, impact: null, signInAfter: null };
    expect(describePasswordChange("change", STABLE)).toMatchObject(signsOut);
    expect(describePasswordChange("change", independent())).toMatchObject(signsOut);
    expect(describePasswordChange("change", coupled({ policy: ACCESS_CONTROL_ON }))).toMatchObject({
      sentence: "change_keeps_signed_in_devices",
    });
  });
});

describe("removing the host password", () => {
  test("a host without accounts keeps its warning and gets no status", () => {
    expect(describePasswordChange("remove", STABLE)).toEqual({
      sentence: null,
      isChecking: false,
      accountName: null,
      warning: "opens_host",
      impact: null,
      signInAfter: null,
    });
  });

  test("with access control off and no invite needed, the status stands alone", () => {
    expect(describePasswordChange("remove", independent())).toEqual({
      sentence: null,
      isChecking: false,
      accountName: null,
      warning: null,
      impact: null,
      signInAfter: "not_required",
    });
  });

  test("this device signs in when the relay will need an invite", () => {
    expect(
      describePasswordChange("remove", independent({ policy: RELAY_INVITE_ONLY })),
    ).toMatchObject({
      sentence: "remove_signs_in",
      accountName: "Mo",
      signInAfter: "not_required_on_direct",
    });
  });

  test("with access control on, everyone using the password is signed out", () => {
    const policy = ACCESS_CONTROL_ON;
    expect(describePasswordChange("remove", independent({ policy }))).toMatchObject({
      sentence: "remove_signs_out_and_in",
      accountName: "Mo",
      signInAfter: "invite_required",
    });
    expect(
      describePasswordChange("remove", independent({ policy, currentCredentialId: "cred" })),
    ).toMatchObject({ sentence: "remove_signs_out", accountName: null });
  });

  test("a host whose password held access control on says that it stays on", () => {
    const policy = ACCESS_CONTROL_ON;
    expect(
      describePasswordChange("remove", coupled({ policy, currentCredentialId: "cred" })),
    ).toMatchObject({
      sentence: "remove_keeps_access_control",
      accountName: null,
      warning: null,
      signInAfter: "invite_required",
    });
    expect(describePasswordChange("remove", coupled({ policy }))).toMatchObject({
      sentence: "remove_keeps_access_control_and_signs_in",
      accountName: "Mo",
    });
  });

  test.each<[string, PasswordHost]>([
    ["is on the host machine", independent({}, { isLocalCredential: true })],
    [
      "was let in by a sign-in plugin",
      independent(
        {},
        { clients: connected(session("here", { isCurrentSession: true, authMethod: "plugin" })) },
      ),
    ],
    [
      "was let in some way this app does not know",
      independent(
        {},
        { clients: connected(session("here", { isCurrentSession: true, authMethod: "passkey" })) },
      ),
    ],
    ["may already be signed in", independent({ currentCredentialId: undefined })],
    ["is not in the list of connected devices", independent({}, { clients: connected() })],
    [
      "cannot list the connected devices",
      independent({}, { clients: { status: "error", message: "lost" } }),
    ],
    ["belongs to an account with no name", independent({ accountLabel: null })],
  ])("does not say this device signs in when it %s", (_reason, host) => {
    const accounts = host.accounts && { ...host.accounts, policy: ACCESS_CONTROL_ON };
    expect(describePasswordChange("remove", { ...host, accounts })).toMatchObject({
      sentence: "remove_signs_out",
      isChecking: false,
      accountName: null,
    });
  });

  test("does not say what happens to this device until it knows how the device came in", () => {
    const clients = { status: "loading" } as const;
    for (const host of [independent, coupled]) {
      expect(
        describePasswordChange("remove", host({ policy: ACCESS_CONTROL_ON }, { clients })),
      ).toMatchObject({ isChecking: true });
    }
  });

  test("claims nothing while the host's access settings are not known", () => {
    expect(describePasswordChange("remove", independent({ policy: null }))).toEqual({
      sentence: null,
      isChecking: false,
      accountName: null,
      warning: null,
      impact: null,
      signInAfter: null,
    });
  });
});
