import { describe, expect, it } from "vitest";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessAccountEntry,
  type AccessInvitationSummary,
} from "@getpaseo/protocol/access";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import {
  buildDevicesScreenModel,
  describeInviteExpiry,
  describeSignedInAccount,
  type AccessSnapshot,
  type AccountView,
  type DevicesScreenInput,
  type DevicesScreenModel,
} from "./model";
import type { AccessControlEffects } from "./access-control-effects";
import type { SignOutEffects } from "./sign-out-effects";
import { account, credential } from "./test-fixtures";
import type { LiveClients } from "@/devices/live-clients";

const NOW = Date.parse("2026-12-19T12:00:00Z");
const OWNER_PERMISSIONS = [...ACCESS_PERMISSION_PRESETS.owner];
const COLLABORATOR_PERMISSIONS = [...ACCESS_PERMISSION_PRESETS.collaborator];
const MINUTE = 60_000;

function invitation(
  id: string,
  overrides: Partial<AccessInvitationSummary> = {},
): AccessInvitationSummary {
  return {
    id,
    targetKind: "new_account",
    targetAccountId: null,
    targetLabel: null,
    targetPermissions: null,
    expiresAt: new Date(NOW + 30 * MINUTE).toISOString(),
    createdByAccountId: "owner",
    createdAt: "2026-12-19T11:30:00Z",
    ...overrides,
  };
}

function session(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    principalId: `principal-${sessionId}`,
    isCurrentSession: false,
    name: sessionId,
    platform: null,
    clientType: "browser",
    appVersion: null,
    transport: "relay",
    permissions: [],
    connectedAt: "2026-12-19T11:00:00Z",
    socketCount: 1,
    ...overrides,
  };
}

/** An owner signed in as the built-in owner account, with access control on. */
function snapshot(overrides: Partial<AccessSnapshot> = {}): AccessSnapshot {
  return {
    policy: { mode: "protected", relayRequiresAuth: false },
    currentAccount: {
      id: "owner",
      service: false,
      label: "Mo",
      avatarRevision: null,
      permissions: OWNER_PERMISSIONS,
    },
    accounts: [account("owner", [credential("mac", "owner")], { permissions: OWNER_PERMISSIONS })],
    invitations: [],
    ...overrides,
  };
}

function build(overrides: Partial<DevicesScreenInput> = {}): DevicesScreenModel {
  const model = buildDevicesScreenModel({
    daemonAccounts: true,
    serverPermissions: OWNER_PERMISSIONS,
    access: snapshot(),
    clients: { status: "ready", sessions: [] },
    connections: { status: "ready", sessions: [] },
    deviceKey: { status: "ready", publicKeyB64: "key-mac" },
    currentCredentialId: undefined,
    isLocalCredential: false,
    passwordConfigured: false,
    independentHostPassword: false,
    nowMs: NOW,
    ...overrides,
  });
  if (model === null) throw new Error("expected a model");
  return model;
}

function protectedModel(overrides: Partial<DevicesScreenInput> = {}) {
  const model = build(overrides);
  if (model.mode !== "owner_protected") throw new Error(`got ${model.mode}`);
  return model;
}

function openModel(overrides: Partial<DevicesScreenInput> = {}) {
  const model = build(overrides);
  if (model.mode !== "owner_open") throw new Error(`got ${model.mode}`);
  return model;
}

const ready = (...sessions: DaemonSessionSummary[]): LiveClients => ({ status: "ready", sessions });

describe("host access", () => {
  const open = (relayRequiresAuth: boolean) =>
    snapshot({ policy: { mode: "open", relayRequiresAuth } });
  const inviteOnly = snapshot({ policy: { mode: "protected", relayRequiresAuth: true } });

  it("follows access control and the relay on a host without a password", () => {
    expect(openModel({ access: open(false) })).toMatchObject({
      hostAccess: {
        signIn: "not_required",
        accessControl: { on: false, effect: "requires_sign_in" },
      },
      requireRelayInvites: { signInAfter: "not_required_on_direct" },
    });
    expect(openModel({ access: open(true) })).toMatchObject({
      hostAccess: { signIn: "not_required_on_direct" },
      requireRelayInvites: null,
    });
    expect(protectedModel({ access: inviteOnly }).hostAccess).toEqual({
      signIn: "invite_required",
      accessControl: { on: true, effect: "requires_sign_in" },
    });
  });

  it("holds access control on while a host that ties it to the password has one", () => {
    const hostAccess = {
      signIn: "password_or_invite_required",
      accessControl: { on: true, effect: "held_on_by_password" },
    };
    const input = { passwordConfigured: true };
    expect(protectedModel({ access: inviteOnly, ...input }).hostAccess).toEqual(hostAccess);
    // A new password reaches the app before the policy it turned on does.
    expect(openModel({ access: open(false), ...input })).toMatchObject({
      hostAccess,
      requireRelayInvites: null,
    });
  });

  it("leaves access control to the owner on a host that keeps its password apart", () => {
    const input = { passwordConfigured: true, independentHostPassword: true };
    expect(openModel({ access: open(false), ...input })).toMatchObject({
      hostAccess: {
        signIn: "password_or_invite_required",
        accessControl: { on: false, effect: "adds_invites" },
      },
      requireRelayInvites: null,
    });
    expect(protectedModel({ access: inviteOnly, ...input }).hostAccess).toEqual({
      signIn: "password_or_invite_required",
      accessControl: { on: true, effect: "adds_invites" },
    });
  });
});

describe("screen mode", () => {
  it("is legacy on a host without accounts, before it has answered", () => {
    expect(build({ daemonAccounts: false, access: null })).toEqual({ mode: "legacy" });
  });

  it("has no model while a host with accounts has not answered", () => {
    expect(
      buildDevicesScreenModel({
        daemonAccounts: true,
        serverPermissions: OWNER_PERMISSIONS,
        access: null,
        clients: { status: "loading" },
        connections: { status: "loading" },
        deviceKey: { status: "loading" },
        currentCredentialId: null,
        isLocalCredential: false,
        passwordConfigured: false,
        independentHostPassword: false,
        nowMs: NOW,
      }),
    ).toBeNull();
  });

  it("shows a caller without access.manage only their own account", () => {
    const model = build({
      serverPermissions: COLLABORATOR_PERMISSIONS,
      access: snapshot({
        // The host sends invitations only to a caller that can manage access.
        invitations: undefined,
        currentAccount: {
          id: "alex",
          service: false,
          label: "Alex",
          avatarRevision: null,
          permissions: COLLABORATOR_PERMISSIONS,
        },
        // The host lists every active account to a collaborator, but only Alex's own is shown.
        accounts: [
          account("alex", [credential("mac", "alex")]),
          account("jordan", [credential("phone", "jordan")]),
        ],
      }),
      clients: { status: "unavailable", reason: "forbidden" },
    });
    expect(model).toEqual({
      mode: "collaborator",
      yourAccount: expect.objectContaining({
        id: "alex",
        devices: [expect.objectContaining({ credentialId: "mac" })],
        pendingInvitations: [],
      }),
    });
  });

  it.each([
    ["nothing needs it", { relayRequiresAuth: false }, [], undefined],
    ["relay needs authentication", { relayRequiresAuth: true }, [], "owner"],
    [
      "the account has an enrolled device",
      { relayRequiresAuth: false },
      [credential("mac", "owner")],
      "owner",
    ],
  ])("in an open host, shows your account when %s", (_name, policy, credentials, expectedId) => {
    const model = openModel({
      access: snapshot({
        policy: { mode: "open", ...policy },
        accounts: [account("owner", credentials, { permissions: OWNER_PERMISSIONS })],
      }),
    });
    expect(model.yourAccount?.id).toBe(expectedId);
    expect(model.sharedAccounts).toEqual([]);
  });

  it("keeps shared accounts and pending invites visible in an open host", () => {
    const model = openModel({
      access: snapshot({
        policy: { mode: "open", relayRequiresAuth: false },
        accounts: [
          account("owner", [], { permissions: OWNER_PERMISSIONS }),
          account("sam", [credential("sam-phone", "sam")]),
        ],
        invitations: [invitation("inv-1")],
      }),
    });
    expect(model.sharedAccounts.map((entry) => entry.id)).toEqual(["sam"]);
    expect(model.sharedInvitations.map((entry) => entry.id)).toEqual(["inv-1"]);
    // Once a shared account has a saved device, Other connections replaces the Devices card,
    // so Your account stays visible to keep Connect another device reachable.
    expect(model.yourAccount?.id).toBe("owner");
  });

  describe("Invite someone visibility", () => {
    const open = (relayRequiresAuth: boolean) => ({ mode: "open" as const, relayRequiresAuth });
    const protectedPolicy = { mode: "protected" as const, relayRequiresAuth: true };

    it("hides Invite someone while access control is off, even with a host password or existing people", () => {
      const noPeople = openModel({
        access: snapshot({ policy: open(false) }),
        passwordConfigured: false,
        independentHostPassword: true,
      });
      const passwordNoPeople = openModel({
        access: snapshot({ policy: open(false) }),
        passwordConfigured: true,
        independentHostPassword: true,
      });
      const passwordWithPeople = openModel({
        access: snapshot({
          policy: open(true),
          accounts: [
            account("owner", [credential("mac", "owner")], { permissions: OWNER_PERMISSIONS }),
            account("alex", [credential("phone", "alex")]),
          ],
        }),
        passwordConfigured: true,
        independentHostPassword: true,
      });

      expect(noPeople.canInvitePeople).toBe(false);
      expect(passwordNoPeople.canInvitePeople).toBe(false);
      expect(passwordWithPeople.canInvitePeople).toBe(false);
    });

    it("shows Invite someone while access control is on, with or without a password or invited people", () => {
      const noPeople = protectedModel({
        access: snapshot({ policy: protectedPolicy }),
        passwordConfigured: false,
        independentHostPassword: true,
      });
      const passwordWithIndependentFlag = protectedModel({
        access: snapshot({ policy: protectedPolicy }),
        passwordConfigured: true,
        independentHostPassword: true,
      });
      const olderHostLocked = protectedModel({
        access: snapshot({ policy: protectedPolicy }),
        passwordConfigured: true,
        independentHostPassword: false,
      });

      expect(noPeople.canInvitePeople).toBe(true);
      expect(passwordWithIndependentFlag.canInvitePeople).toBe(true);
      expect(olderHostLocked.canInvitePeople).toBe(true);
    });
  });

  it("shows your account in an open host while an invite to it is pending", () => {
    const model = openModel({
      access: snapshot({
        policy: { mode: "open", relayRequiresAuth: false },
        accounts: [account("owner", [], { permissions: OWNER_PERMISSIONS })],
        invitations: [
          invitation("mine", { targetKind: "existing_account", targetAccountId: "owner" }),
        ],
      }),
    });
    expect(model.yourAccount?.pendingInvitations.map((entry) => entry.id)).toEqual(["mine"]);
    expect(model.sharedInvitations).toEqual([]);
  });
});

describe("an account's image", () => {
  it("reaches both your account and the shared ones, so each row can draw it", () => {
    const sam = account("sam", [], { avatarRevision: "custom:sam" });
    const model = protectedModel({
      access: snapshot({
        currentAccount: {
          id: "owner",
          service: false,
          label: "Mo",
          avatarRevision: "custom:mo",
          permissions: OWNER_PERMISSIONS,
        },
        accounts: [
          account("owner", [], {
            label: "Mo",
            avatarRevision: "custom:mo",
            permissions: OWNER_PERMISSIONS,
          }),
          sam,
        ],
      }),
    });

    expect(model.yourAccount.avatarRevision).toBe("custom:mo");
    expect(model.sharedAccounts[0].avatarRevision).toBe("custom:sam");
  });
});

describe("your account after an edit", () => {
  it("follows the live directory, which arrives before the status is read again", () => {
    const model = protectedModel({
      access: snapshot({
        currentAccount: {
          id: "owner",
          service: false,
          label: "Mo",
          avatarRevision: null,
          permissions: OWNER_PERMISSIONS,
        },
        accounts: [
          account("owner", [], {
            label: "Moe",
            avatarRevision: "custom:2",
            permissions: OWNER_PERMISSIONS,
          }),
        ],
      }),
    });

    expect(model.yourAccount).toMatchObject({ label: "Moe", avatarRevision: "custom:2" });
  });
});

describe("service accounts", () => {
  const ci = account("ci", [credential("ci-runner", "ci")], { service: true });
  const solo = [account("owner", [credential("mac", "owner")], { permissions: OWNER_PERMISSIONS })];

  it.each(["open", "protected"] as const)(
    "are never listed as people with access on a %s host",
    (mode) => {
      const model = build({
        access: snapshot({
          policy: { mode, relayRequiresAuth: false },
          accounts: [...solo, ci],
        }),
      });

      expect(model).toMatchObject({ sharedAccounts: [] });
    },
  );

  it("keeps their live sessions visible as other connections", () => {
    const model = protectedModel({
      access: snapshot({ accounts: [...solo, ci] }),
      clients: ready(
        session("this", { credentialId: "mac" }),
        session("ci", { credentialId: "ci-runner" }),
      ),
    });

    expect(model.otherConnections.map((entry) => entry.sessionId)).toEqual(["ci"]);
  });
});

describe("what the caller may change", () => {
  const sam = account("sam", [credential("sam-phone", "sam")]);

  it("lets the built-in owner extend and remove any shared account", () => {
    const model = protectedModel({
      access: snapshot({
        accounts: [account("owner", [], { permissions: OWNER_PERMISSIONS }), sam],
      }),
    });
    expect(model.sharedAccounts[0]).toMatchObject({
      canAddDevice: true,
      removal: expect.any(Object),
      devices: [{ signOut: expect.any(Object) }],
    });
    expect(model.yourAccount).toMatchObject({ canAddDevice: false, removal: null });
  });

  it("never offers a change to the built-in owner to another owner", () => {
    const model = protectedModel({
      access: snapshot({
        currentAccount: {
          id: "sam",
          service: false,
          label: "Sam",
          avatarRevision: null,
          permissions: OWNER_PERMISSIONS,
        },
        accounts: [
          // Not this device's key, so only the account restriction can hide Sign out.
          account("owner", [credential("laptop", "owner", { publicKeyB64: "key-laptop" })], {
            permissions: OWNER_PERMISSIONS,
          }),
          account("sam", [], { permissions: OWNER_PERMISSIONS }),
        ],
        invitations: [
          invitation("to-owner", { targetKind: "existing_account", targetAccountId: "owner" }),
        ],
      }),
    });
    expect(model.sharedAccounts[0]).toMatchObject({
      id: "owner",
      canAddDevice: false,
      removal: null,
      devices: [{ isThisDevice: false, signOut: null }],
    });
    expect(model.sharedInvitations[0].canRevoke).toBe(false);
  });

  it("offers Add device only for an account whose permissions the caller holds", () => {
    const heldByCaller: readonly DaemonPermission[] = COLLABORATOR_PERMISSIONS;
    const model = protectedModel({
      serverPermissions: [...heldByCaller, "access.manage"],
      access: snapshot({
        accounts: [
          account("owner", [], { permissions: OWNER_PERMISSIONS }),
          account("peer", [], { permissions: COLLABORATOR_PERMISSIONS }),
          account("admin", [], { permissions: OWNER_PERMISSIONS }),
        ],
      }),
    });
    const byId = Object.fromEntries(model.sharedAccounts.map((entry) => [entry.id, entry]));
    expect(byId.peer.canAddDevice).toBe(true);
    expect(byId.admin.canAddDevice).toBe(false);
  });

  it.each([
    ["by this device's key", { deviceKey: { status: "ready", publicKeyB64: "key-mac" } }, []],
    [
      "by the live session the host marks as ours",
      { deviceKey: { status: "ready", publicKeyB64: null } },
      [session("s1", { credentialId: "mac", isCurrentSession: true })],
    ],
    ["until this device's key is known", { deviceKey: { status: "loading" } }, []],
  ] satisfies [string, Partial<DevicesScreenInput>, DaemonSessionSummary[]][])(
    "cannot sign out the device in use %s",
    (_name, input, sessions) => {
      const device = protectedModel({ ...input, connections: ready(...sessions) }).yourAccount
        .devices[0];
      expect(device.signOut).toBeNull();
    },
  );
});

describe("this device", () => {
  const accounts = [
    account("owner", [credential("mac", "owner"), credential("phone", "owner")], {
      permissions: OWNER_PERMISSIONS,
    }),
  ];

  function thisDevices(overrides: Partial<DevicesScreenInput>) {
    return protectedModel({ access: snapshot({ accounts }), ...overrides })
      .yourAccount.devices.filter((device) => device.isThisDevice)
      .map((device) => device.credentialId);
  }

  it("is the credential the host admitted this connection with, whatever key is saved", () => {
    expect(thisDevices({ currentCredentialId: "phone" })).toEqual(["phone"]);
    expect(thisDevices({ currentCredentialId: "phone", deviceKey: { status: "loading" } })).toEqual(
      ["phone"],
    );
  });

  it("is found by the saved key when the host does not name the credential", () => {
    expect(thisDevices({ currentCredentialId: undefined })).toEqual(["mac"]);
  });

  it("is none of them when the host admitted this connection without a credential", () => {
    const overrides = { currentCredentialId: null };

    expect(thisDevices(overrides)).toEqual([]);
    const { devices } = protectedModel({
      access: snapshot({ accounts }),
      ...overrides,
    }).yourAccount;
    expect(devices.map((device) => device.signOut !== null)).toEqual([true, true]);
  });
});

describe("device presence", () => {
  const phone = credential("phone", "owner", { lastUsedAt: "2026-12-19T10:00:00Z" });
  const laptop = credential("laptop", "owner", { lastUsedAt: "2026-12-19T09:00:00Z" });
  const accounts = [
    account("owner", [laptop, phone, credential("mac", "owner")], {
      permissions: OWNER_PERMISSIONS,
    }),
  ];

  function devices(connections: LiveClients) {
    return protectedModel({ access: snapshot({ accounts }), connections }).yourAccount.devices;
  }

  it("is online only while a socket is open, and offline otherwise", () => {
    const result = devices(
      ready(
        session("s1", { credentialId: "phone", socketCount: 2 }),
        session("s2", { credentialId: "laptop", socketCount: 0 }),
      ),
    );
    expect(result.map((device) => [device.credentialId, device.presence])).toEqual([
      ["mac", "online"],
      ["phone", "online"],
      ["laptop", "offline"],
    ]);
  });

  it("is online on the page and in the sheet while any session signed in as it has a socket", () => {
    const cli = { credentialId: "phone", clientType: "cli" } as const;
    const model = openModel({
      access: snapshot({ policy: { mode: "open", relayRequiresAuth: true }, accounts }),
      // The page does not list command line sessions.
      clients: ready(),
      connections: ready(
        session("dropped", { ...cli, socketCount: 0 }),
        session("cli", { ...cli, socketCount: 1 }),
      ),
    });
    const onPage = model.yourAccount?.devices.map((device) => [
      device.credentialId,
      device.presence,
    ]);
    expect(onPage).toEqual([
      ["mac", "online"],
      ["phone", "online"],
      ["laptop", "offline"],
    ]);
    expect(summarize(model.turnOn).staysSignedIn).toEqual([
      "phone device, owner, online",
      "laptop device, owner, offline",
    ]);
  });

  it.each<LiveClients>([
    { status: "unavailable", reason: "forbidden" },
    { status: "loading" },
    { status: "error", message: "lost" },
  ])("is unknown, never offline, while connections are %j", (connections) => {
    const result = devices(connections);
    expect(result.find((device) => device.credentialId === "phone")?.presence).toBe("unknown");
    expect(result.find((device) => device.credentialId === "mac")?.presence).toBe("online");
  });
});

describe("live sessions on an open host", () => {
  const open = (accounts: AccessAccountEntry[]) =>
    build({
      access: snapshot({ policy: { mode: "open", relayRequiresAuth: true }, accounts }),
      clients: {
        status: "ready",
        sessions: [session("mine", { credentialId: "mac" }), session("stranger")],
      },
    });

  it("lists only the sessions no account card stands for", () => {
    const model = open([account("owner", [credential("mac", "owner")])]);
    if (model.mode !== "owner_open") throw new Error(`got ${model.mode}`);
    expect(model.otherConnections?.map((entry) => entry.sessionId)).toEqual(["stranger"]);
  });

  it("leaves every client to the full list while no card lists a device", () => {
    const model = open([account("owner")]);
    if (model.mode !== "owner_open") throw new Error(`got ${model.mode}`);
    expect(model.otherConnections).toBeNull();
  });
});

describe("pending invitations", () => {
  it("lists invites to your account under it, and everyone else's under shared access", () => {
    const model = protectedModel({
      access: snapshot({
        accounts: [
          account("owner", [], { permissions: OWNER_PERMISSIONS }),
          account("sam", [credential("sam-phone", "sam")]),
        ],
        invitations: [
          invitation("newcomer", { targetLabel: "Jordan" }),
          invitation("mine", { targetKind: "existing_account", targetAccountId: "owner" }),
          invitation("sams", { targetKind: "existing_account", targetAccountId: "sam" }),
        ],
      }),
    });
    expect(model.yourAccount.pendingInvitations.map((entry) => entry.id)).toEqual(["mine"]);
    expect(model.sharedInvitations.map((entry) => [entry.id, entry.label])).toEqual([
      ["newcomer", "Jordan"],
      ["sams", "sam"],
    ]);
  });

  it("names an invite to your own account by that account and its role", () => {
    const model = protectedModel({
      access: snapshot({
        accounts: [account("owner", [], { label: "Mo", permissions: OWNER_PERMISSIONS })],
        invitations: [
          invitation("mine", { targetKind: "existing_account", targetAccountId: "owner" }),
        ],
      }),
    });
    expect(model.yourAccount.pendingInvitations[0]).toMatchObject({
      label: "Mo",
      role: "owner",
      canRevoke: true,
    });
  });

  it("takes an invite's role from the permissions it grants, and its label from the invite", () => {
    const model = protectedModel({
      access: snapshot({
        invitations: [
          invitation("a", { targetLabel: "Jordan", targetPermissions: COLLABORATOR_PERMISSIONS }),
          invitation("b", { targetLabel: "Riley", targetPermissions: OWNER_PERMISSIONS }),
          invitation("c"),
        ],
      }),
    });
    expect(model.sharedInvitations.map((entry) => [entry.label, entry.role])).toEqual([
      ["Jordan", "collaborator"],
      ["Riley", "owner"],
      [null, "collaborator"],
    ]);
  });

  it("drops expired invites and lists the soonest to expire first", () => {
    const model = protectedModel({
      access: snapshot({
        invitations: [
          invitation("later", { expiresAt: new Date(NOW + 50 * MINUTE).toISOString() }),
          invitation("gone", { expiresAt: new Date(NOW - MINUTE).toISOString() }),
          invitation("soon", { expiresAt: new Date(NOW + 5 * MINUTE).toISOString() }),
        ],
      }),
    });
    expect(model.sharedInvitations.map((entry) => entry.id)).toEqual(["soon", "later"]);
  });
});

describe("other connections", () => {
  it("lists live sessions no enrolled device stands behind, reconnecting ones included", () => {
    const model = protectedModel({
      clients: ready(
        session("device", { credentialId: "mac" }),
        session("password", { authMethod: "password" }),
        session("local", { credentialId: null, transport: "local_ipc" }),
        session("dropped", { authMethod: "password", socketCount: 0 }),
        session("host-link", { servesHostLink: true }),
      ),
    });
    expect(model.otherConnections.map((entry) => entry.sessionId)).toEqual([
      "password",
      "local",
      "dropped",
    ]);
  });
});

/** Mo's laptop is this browser's saved sign-in once it has one. Mo also has a phone, Alex a tablet. */
const PEOPLE = {
  accounts: [
    account("owner", [credential("laptop", "owner"), credential("phone", "owner")], {
      label: "Mo",
      permissions: OWNER_PERMISSIONS,
    }),
    account("acct_alex", [credential("tablet", "acct_alex")], { label: "Alex" }),
  ],
};
const NOBODY = {
  accounts: [account("owner", [], { permissions: OWNER_PERMISSIONS, label: "Mo" })],
};
const OPEN = { mode: "open", relayRequiresAuth: false } as const;
const RELAY_INVITE_ONLY = { mode: "open", relayRequiresAuth: true } as const;
const ACCESS_CONTROL_ON = { mode: "protected", relayRequiresAuth: true } as const;

/** This browser came in the way `authMethod` says and has no saved sign-in. */
const here = (authMethod: string, transport: DaemonSessionSummary["transport"] = "direct") =>
  session("here", { authMethod, transport, isCurrentSession: true, credentialId: null });
const NOT_SIGNED_IN = {
  access: snapshot({ policy: OPEN, ...NOBODY }),
  currentCredentialId: null,
  connections: ready(here("unprotected")),
};

function summarize(effects: AccessControlEffects | null) {
  if (!effects?.connections) throw new Error("expected effects on connections");
  const { staysSignedIn, disconnects } = effects.connections;
  return {
    staysSignedIn: staysSignedIn.map((device) =>
      device.kind === "signed_in"
        ? `${device.label}, ${device.accountLabel}, ${device.isOnline ? "online" : "offline"}`
        : `${device.session.sessionId}, host password`,
    ),
    disconnects: disconnects.map((item) => item.sessionId),
  };
}

describe("turning access control on", () => {
  it("says this device signs in, and that the relay stays invite-only from then on", () => {
    expect(openModel(NOT_SIGNED_IN).turnOn).toMatchObject({
      sentence: "turn_on_signs_in_and_closes_relay",
      accountName: "Mo",
      signInAfter: "invite_required",
    });
  });

  it("says the same on a host with a password, where that takes removing the password too", () => {
    const passwordHost = {
      ...NOT_SIGNED_IN,
      passwordConfigured: true,
      independentHostPassword: true,
      connections: ready(here("password")),
    };
    expect(openModel(passwordHost).turnOn).toMatchObject({
      sentence: "turn_on_signs_in_and_closes_relay_behind_password",
      accountName: "Mo",
      signInAfter: "password_or_invite_required",
    });
    expect(openModel({ ...passwordHost, currentCredentialId: "laptop" }).turnOn).toMatchObject({
      sentence: "turn_on_stays_signed_in_and_closes_relay_behind_password",
      accountName: null,
    });
  });

  it.each([false, true])(
    "leaves the relay out where it already needs an invite (host password: %s)",
    (passwordConfigured) => {
      const { turnOn } = openModel({
        ...NOT_SIGNED_IN,
        access: snapshot({ policy: RELAY_INVITE_ONLY, ...NOBODY }),
        passwordConfigured,
        independentHostPassword: true,
      });
      expect(turnOn).toMatchObject({ sentence: "turn_on_signs_in", accountName: "Mo" });
    },
  );

  it.each<[string, Partial<DevicesScreenInput>]>([
    ["is on the host machine", { isLocalCredential: true }],
    ["is already signed in", { currentCredentialId: "laptop" }],
    ["may already be signed in", { currentCredentialId: undefined }],
    ["was let in by a sign-in plugin", { connections: ready(here("plugin")) }],
    ["has no list of connections", { connections: { status: "loading" } }],
  ])("says you stay signed in when this device %s", (_reason, overrides) => {
    expect(openModel({ ...NOT_SIGNED_IN, ...overrides }).turnOn).toMatchObject({
      sentence: "turn_on_stays_signed_in_and_closes_relay",
      accountName: null,
    });
  });

  it("disconnects whoever brought nothing, command line and MCP included", () => {
    const { turnOn } = openModel({
      ...NOT_SIGNED_IN,
      connections: ready(
        here("unprotected"),
        session("pixel", { authMethod: "unprotected" }),
        session("cli", { authMethod: "unprotected", clientType: "cli" }),
        session("mcp", { authMethod: "unprotected", clientType: "mcp" }),
        session("host-link", { authMethod: "unprotected", servesHostLink: true }),
        session("local-cli", { authMethod: "local_credential", clientType: "cli" }),
        session("hub", { authMethod: "hub" }),
        session("plugin", { authMethod: "plugin", appKind: "plugin" }),
        // Signed in on this connection, so the host keeps it although it came in with nothing.
        session("signed-in", { authMethod: "unprotected", credentialId: "gone" }),
      ),
    });
    expect(summarize(turnOn)).toEqual({
      staysSignedIn: [],
      disconnects: ["pixel", "cli", "mcp", "host-link"],
    });
  });

  it("lists the other devices that stay signed in, whether or not they are connected", () => {
    const { turnOn } = openModel({
      access: snapshot({ policy: OPEN, ...PEOPLE }),
      currentCredentialId: "laptop",
      connections: ready(
        session("here", { isCurrentSession: true, credentialId: "laptop" }),
        session("tablet", { authMethod: "device_key", credentialId: "tablet" }),
        session("pixel", { authMethod: "unprotected" }),
      ),
    });
    expect(summarize(turnOn)).toEqual({
      staysSignedIn: ["phone device, Mo, offline", "tablet device, Alex, online"],
      disconnects: ["pixel"],
    });
  });

  it("keeps the devices using the host password", () => {
    const { turnOn } = openModel({
      ...NOT_SIGNED_IN,
      passwordConfigured: true,
      independentHostPassword: true,
      connections: ready(
        here("password"),
        session("pixel", { authMethod: "password" }),
        session("script", { authMethod: "header_bearer", clientType: "cli" }),
      ),
    });
    expect(summarize(turnOn)).toEqual({
      staysSignedIn: ["pixel, host password", "script, host password"],
      disconnects: [],
    });
  });

  it.each<[LiveClients, string]>([
    [{ status: "loading" }, "loading"],
    [{ status: "error", message: "lost" }, "error"],
    [{ status: "unavailable", reason: "unsupported" }, "error"],
  ])("names nobody while connections are %j", (connections, clientsStatus) => {
    const access = snapshot({ policy: OPEN, ...PEOPLE });
    expect(openModel({ access, connections }).turnOn.connections).toEqual({
      clientsStatus,
      staysSignedIn: [],
      disconnects: [],
    });
  });
});

describe("turning access control off", () => {
  const access = snapshot({ policy: ACCESS_CONTROL_ON, ...PEOPLE });

  it("signs nobody out, and says what a new device needs from then on", () => {
    expect(protectedModel({ access }).turnOff).toEqual({
      sentence: "turn_off",
      accountName: null,
      signInAfter: "not_required_on_direct",
      connections: null,
    });
  });

  it("does not open a host that has a password", () => {
    expect(
      protectedModel({ access, passwordConfigured: true, independentHostPassword: true }).turnOff,
    ).toMatchObject({ signInAfter: "password_or_invite_required" });
  });

  it("is not offered while the host password holds access control on", () => {
    expect(protectedModel({ access, passwordConfigured: true }).turnOff).toBeNull();
  });
});

describe("describeInviteExpiry", () => {
  it.each([
    [30 * MINUTE, { unit: "minutes", count: 30 }],
    [59 * MINUTE + 30_000, { unit: "hours", count: 1 }],
    [90 * MINUTE, { unit: "hours", count: 1 }],
    [3 * 24 * 60 * MINUTE, { unit: "days", count: 3 }],
  ])("describes %i ms left as %j", (remainingMs, expected) => {
    expect(describeInviteExpiry(remainingMs)).toEqual(expected);
  });
});

describe("requiring invites over the relay", () => {
  it("says this device signs in, even when it is not using the relay", () => {
    expect(openModel(NOT_SIGNED_IN).requireRelayInvites).toMatchObject({
      sentence: "require_relay_invites_signs_in",
      accountName: "Mo",
      signInAfter: "not_required_on_direct",
    });
  });

  it("lists only relay connections, since direct and Tailscale ones stay as they are", () => {
    const { requireRelayInvites } = openModel({
      access: snapshot({ policy: OPEN, ...PEOPLE }),
      currentCredentialId: "laptop",
      connections: ready(
        session("here", { isCurrentSession: true, credentialId: "laptop" }),
        session("phone", { authMethod: "device_key", credentialId: "phone" }),
        session("tablet", {
          authMethod: "device_key",
          credentialId: "tablet",
          transport: "direct",
        }),
        session("pixel", { authMethod: "unprotected" }),
        session("cli", { authMethod: "unprotected", clientType: "cli" }),
        session("lan", { authMethod: "unprotected", transport: "direct" }),
        session("tailnet", { authMethod: "unprotected", transport: "tailscale" }),
      ),
    });
    expect(requireRelayInvites?.sentence).toBe("require_relay_invites_stays_signed_in");
    expect(summarize(requireRelayInvites)).toEqual({
      staysSignedIn: ["phone device, Mo, online"],
      disconnects: ["pixel", "cli"],
    });
  });

  it("is not offered once the relay needs an invite, or on a host with a password", () => {
    const access = snapshot({ policy: RELAY_INVITE_ONLY, ...NOBODY });
    expect(openModel({ ...NOT_SIGNED_IN, access }).requireRelayInvites).toBeNull();
    expect(
      openModel({ ...NOT_SIGNED_IN, passwordConfigured: true, independentHostPassword: true })
        .requireRelayInvites,
    ).toBeNull();
  });
});

describe("signing out a device and removing a person", () => {
  const alex = account(
    "alex",
    [credential("pixel", "alex"), credential("macbook", "alex"), credential("ipad", "alex")],
    { label: "Alex" },
  );
  const accounts = [
    account("owner", [credential("mac", "owner")], { permissions: OWNER_PERMISSIONS }),
    alex,
  ];
  const CONNECTIONS = ready(
    session("pixel", { credentialId: "pixel", transport: "relay" }),
    session("macbook", { credentialId: "macbook", transport: "tailscale" }),
  );
  const PROTECTED = { mode: "protected", relayRequiresAuth: true } as const;

  function alexOn(
    policy: AccessSnapshot["policy"],
    overrides: Partial<DevicesScreenInput> = {},
    entry: AccessAccountEntry = alex,
  ) {
    const model = build({
      access: snapshot({ policy, accounts: [accounts[0], entry] }),
      independentHostPassword: true,
      connections: CONNECTIONS,
      ...overrides,
    });
    if (model.mode !== "owner_open" && model.mode !== "owner_protected") throw new Error();
    return model.sharedAccounts[0];
  }

  /** Each device a sheet lists, and how its row says it is or was connected. */
  function listed(effects: SignOutEffects | null) {
    if (effects?.kind !== "may_return") throw new Error("expected a sheet with a status");
    return effects.lockedOut.map(
      ({ label, transport, presence }) => `${label}, ${transport ?? "last seen"}, ${presence}`,
    );
  }

  function signOutOf(person: AccountView, credentialId: string) {
    const device = person.devices.find((entry) => entry.credentialId === credentialId);
    if (!device) throw new Error(`no device ${credentialId}`);
    return device.signOut;
  }

  it("lists every device that goes when access control asks for an invite on every route", () => {
    const person = alexOn(PROTECTED);
    expect(person.removal).toMatchObject({ signInAfter: "invite_required" });
    expect(listed(person.removal)).toEqual([
      "pixel device, relay, online",
      "macbook device, tailscale, online",
      "ipad device, last seen, offline",
    ]);
    expect(signOutOf(person, "macbook")).toMatchObject({ signInAfter: "invite_required" });
    expect(listed(signOutOf(person, "macbook"))).toEqual(["macbook device, tailscale, online"]);
    expect(listed(signOutOf(person, "ipad"))).toEqual(["ipad device, last seen, offline"]);
  });

  it("leaves out a device on the host machine, which the host always lets in", () => {
    const person = alexOn(PROTECTED, {
      connections: ready(
        session("pixel", { credentialId: "pixel", transport: "local_ipc" }),
        session("macbook", { credentialId: "macbook", transport: "local" }),
      ),
    });
    expect(listed(signOutOf(person, "pixel"))).toEqual([]);
    expect(listed(person.removal)).toEqual([
      "macbook device, local, online",
      "ipad device, last seen, offline",
    ]);
  });

  it("goes by the open connections of a device that also has one the host still keeps", () => {
    const dropped = (transport: DaemonSessionSummary["transport"]) =>
      session(`dropped-${transport}`, { credentialId: "pixel", transport, socketCount: 0 });
    const open = (transport: DaemonSessionSummary["transport"]) =>
      session(`open-${transport}`, { credentialId: "pixel", transport });
    const pixelWith = (...sessions: DaemonSessionSummary[]) =>
      listed(signOutOf(alexOn(PROTECTED, { connections: ready(...sessions) }), "pixel"));

    expect(pixelWith(dropped("relay"))).toEqual(["pixel device, relay, offline"]);
    expect(pixelWith(dropped("local_ipc"), open("relay"))).toEqual(["pixel device, relay, online"]);
    expect(pixelWith(dropped("relay"), open("local_ipc"))).toEqual([]);
  });

  // A device on the relay may also know a direct address, which the host cannot see. It comes back
  // that way with nothing, so naming it as kept out would be wrong.
  it.each([
    ["without a password or invites", OPEN, false, "not_required"],
    ["with invites on the relay only", RELAY_INVITE_ONLY, false, "not_required_on_direct"],
    ["with a password", OPEN, true, "password_or_invite_required"],
    ["with a password and relay invites", RELAY_INVITE_ONLY, true, "password_or_invite_required"],
    ["with a password and access control", PROTECTED, true, "password_or_invite_required"],
  ] as const)("lists nobody on a host %s", (_name, policy, passwordConfigured, signInAfter) => {
    const person = alexOn(policy, { passwordConfigured });
    for (const effects of [person.removal, signOutOf(person, "pixel")]) {
      expect(effects).toEqual({ kind: "may_return", signInAfter, lockedOut: [] });
    }
  });

  it("removes a person who has no devices", () => {
    const person = alexOn(PROTECTED, {}, account("alex", [], { label: "Alex" }));
    expect(person.removal).toMatchObject({ signInAfter: "invite_required", lockedOut: [] });
  });

  it.each([
    ["loading", { status: "loading" }],
    ["error", { status: "error", message: "timeout" }],
  ] satisfies [string, LiveClients][])(
    "lists the devices before the connections are known (%s)",
    (_status, connections) => {
      expect(listed(alexOn(PROTECTED, { connections }).removal)).toEqual([
        "pixel device, last seen, unknown",
        "macbook device, last seen, unknown",
        "ipad device, last seen, unknown",
      ]);
    },
  );

  it("tells a collaborator, who cannot see connections, about their own other device", () => {
    const own = account("sam", [credential("sam-mac", "sam"), credential("sam-phone", "sam")]);
    const signOutOn = (policy: AccessSnapshot["policy"]) => {
      const model = build({
        serverPermissions: COLLABORATOR_PERMISSIONS,
        access: snapshot({
          policy,
          currentAccount: {
            id: "sam",
            service: false,
            label: "Sam",
            avatarRevision: null,
            permissions: COLLABORATOR_PERMISSIONS,
          },
          accounts: [own],
        }),
        independentHostPassword: true,
        currentCredentialId: "sam-mac",
        connections: { status: "unavailable", reason: "forbidden" },
      });
      if (model.mode !== "collaborator") throw new Error(`got ${model.mode}`);
      return signOutOf(model.yourAccount, "sam-phone");
    };
    expect(signOutOn(PROTECTED)).toMatchObject({ signInAfter: "invite_required" });
    expect(listed(signOutOn(PROTECTED))).toEqual(["sam-phone device, last seen, unknown"]);
    expect(signOutOn(RELAY_INVITE_ONLY)).toMatchObject({
      signInAfter: "not_required_on_direct",
      lockedOut: [],
    });
  });

  it.each([true, false])(
    "does not say a device can come back on a host that refuses it for good (password: %s)",
    (passwordConfigured) => {
      const person = alexOn(PROTECTED, { independentHostPassword: false, passwordConfigured });
      const refused = { kind: "refused", passwordStillAdmits: passwordConfigured };
      expect(person.removal).toEqual(refused);
      expect(signOutOf(person, "pixel")).toEqual(refused);
    },
  );
});

describe("the signed-in account on the host page", () => {
  const alex = { id: "acct_alex", label: "Alex", avatarRevision: null };

  function describeAccount(overrides: Partial<Parameters<typeof describeSignedInAccount>[0]> = {}) {
    return describeSignedInAccount({
      isConnected: true,
      currentAccount: alex,
      serverPermissions: COLLABORATOR_PERMISSIONS,
      ...overrides,
    });
  }

  it("names an owner who may manage access", () => {
    expect(describeAccount({ serverPermissions: OWNER_PERMISSIONS })).toEqual({
      ...alex,
      role: "owner",
    });
  });

  it("names a collaborator who may not", () => {
    expect(describeAccount()).toEqual({ ...alex, role: "collaborator" });
  });

  it("says nothing while the host is disconnected", () => {
    expect(describeAccount({ isConnected: false })).toBeNull();
  });

  it("says nothing on a host that names no account", () => {
    expect(describeAccount({ currentAccount: undefined })).toBeNull();
  });
});
