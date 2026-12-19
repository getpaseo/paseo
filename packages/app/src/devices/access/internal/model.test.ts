import { describe, expect, it } from "vitest";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type {
  AccessAccountEntry,
  AccessCredentialSummary,
  AccessInvitationSummary,
} from "@getpaseo/protocol/access";
import {
  buildDevicesScreenModel,
  describeInviteExpiry,
  type DevicesScreenInput,
  type DevicesScreenModel,
} from "./model";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const MINUTE = 60_000;

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function credential(
  overrides: Partial<AccessCredentialSummary> & Pick<AccessCredentialSummary, "id" | "accountId">,
): AccessCredentialSummary {
  return {
    alg: "ed25519",
    publicKeyB64: `key-${overrides.id}`,
    label: `Device ${overrides.id}`,
    clientType: "mobile",
    createdAt: iso(-60 * MINUTE),
    lastUsedAt: iso(-10 * MINUTE),
    revokedAt: null,
    ...overrides,
  };
}

function account(
  overrides: Partial<AccessAccountEntry> & Pick<AccessAccountEntry, "id" | "label">,
): AccessAccountEntry {
  return {
    kind: "user",
    avatarRevision: null,
    permissions: ["daemon.read"],
    credentials: [],
    ...overrides,
  };
}

function session(
  overrides: Partial<DaemonSessionSummary> & Pick<DaemonSessionSummary, "sessionId">,
): DaemonSessionSummary {
  return {
    principalId: "principal",
    isCurrentSession: false,
    name: null,
    platform: null,
    clientType: "mobile",
    appVersion: null,
    transport: "relay",
    permissions: [],
    connectedAt: iso(-5 * MINUTE),
    socketCount: 1,
    authMethod: "device_key",
    ...overrides,
  };
}

function invitation(
  overrides: Partial<AccessInvitationSummary> & Pick<AccessInvitationSummary, "id">,
): AccessInvitationSummary {
  return {
    targetKind: "new_account",
    targetAccountId: null,
    targetLabel: "Jordan",
    targetPermissions: ["daemon.read"],
    expiresAt: iso(8 * MINUTE),
    createdByAccountId: "owner",
    createdAt: iso(-MINUTE),
    ...overrides,
  };
}

function input(overrides: Partial<DevicesScreenInput> = {}): DevicesScreenInput {
  return {
    daemonAccounts: true,
    serverPermissions: undefined,
    policy: { mode: "protected", relayRequiresAuth: false },
    currentAccount: {
      id: "owner",
      kind: "owner",
      label: "Mo",
      avatarRevision: null,
      permissions: ["daemon.read", "access.manage"],
    },
    accounts: [
      account({
        id: "owner",
        kind: "owner",
        label: "Mo",
        permissions: ["daemon.read", "access.manage"],
        credentials: [
          credential({ id: "mac", accountId: "owner", label: "Mo's MacBook Pro" }),
          credential({ id: "iphone", accountId: "owner", label: "Mo's iPhone" }),
        ],
      }),
    ],
    invitations: [],
    liveSessions: [],
    currentDevicePublicKeyB64: null,
    nowMs: NOW,
    ...overrides,
  };
}

function expectMode<M extends DevicesScreenModel["mode"]>(
  model: DevicesScreenModel,
  mode: M,
): Extract<DevicesScreenModel, { mode: M }> {
  expect(model.mode).toBe(mode);
  return model as Extract<DevicesScreenModel, { mode: M }>;
}

describe("buildDevicesScreenModel mode", () => {
  it("is legacy when the daemon has no accounts", () => {
    expect(buildDevicesScreenModel(input({ daemonAccounts: false })).mode).toBe("legacy");
  });

  it("is owner_protected for a manager of a protected daemon", () => {
    expect(buildDevicesScreenModel(input()).mode).toBe("owner_protected");
  });

  it("is owner_open for a manager of an open daemon", () => {
    const model = buildDevicesScreenModel(
      input({ policy: { mode: "open", relayRequiresAuth: true } }),
    );
    expect(expectMode(model, "owner_open").relayRequiresAuth).toBe(true);
  });

  it("is collaborator when serverInfo permissions lack access.manage", () => {
    const model = buildDevicesScreenModel(input({ serverPermissions: ["daemon.read"] }));
    expect(model.mode).toBe("collaborator");
  });

  it("treats omitted serverInfo permissions as a full-access owner", () => {
    expect(buildDevicesScreenModel(input({ serverPermissions: undefined })).mode).toBe(
      "owner_protected",
    );
  });

  it("does not guess the collaborator mode from missing invitations", () => {
    const model = buildDevicesScreenModel(
      input({ serverPermissions: ["access.manage"], invitations: undefined }),
    );
    expect(model.mode).toBe("owner_protected");
  });
});

describe("your account and shared accounts", () => {
  it("separates your account from shared accounts and derives roles", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({
              id: "owner",
              kind: "owner",
              label: "Mo",
              permissions: ["access.manage"],
            }),
            account({ id: "alex", label: "Alex" }),
            account({
              id: "delegate",
              label: "Delegate",
              permissions: ["daemon.read", "access.manage"],
            }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.yourAccount.label).toBe("Mo");
    expect(model.yourAccount.role).toBe("owner");
    expect(model.sharedAccounts.map((entry) => [entry.label, entry.role])).toEqual([
      ["Alex", "collaborator"],
      ["Delegate", "owner"],
    ]);
  });

  it("derives a shared account's owner role from kind even when permissions are redacted", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({ id: "owner", kind: "owner", label: "Mo" }),
            account({ id: "co", kind: "owner", label: "Co-owner", permissions: undefined }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.sharedAccounts[0]?.role).toBe("owner");
  });

  it("builds your account from the status even before the directory lists it", () => {
    const model = expectMode(buildDevicesScreenModel(input({ accounts: [] })), "owner_protected");
    expect(model.yourAccount).toMatchObject({ id: "owner", label: "Mo", devices: [] });
  });

  it("drops revoked credentials", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({
              id: "owner",
              kind: "owner",
              label: "Mo",
              credentials: [
                credential({ id: "mac", accountId: "owner" }),
                credential({ id: "old", accountId: "owner", revokedAt: iso(-MINUTE) }),
              ],
            }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.yourAccount.devices.map((device) => device.credentialId)).toEqual(["mac"]);
  });
});

describe("device merge", () => {
  it("marks a device online when a live session authenticated with its credential", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({ liveSessions: [session({ sessionId: "s1", credentialId: "iphone" })] }),
      ),
      "owner_protected",
    );
    const devices = model.yourAccount.devices;
    expect(devices.find((device) => device.credentialId === "iphone")?.presence).toBe("online");
    expect(devices.find((device) => device.credentialId === "mac")?.presence).toBe("offline");
    expect(model.yourAccount.onlineCount).toBe(1);
  });

  it("recognizes this device by its public key", () => {
    const model = expectMode(
      buildDevicesScreenModel(input({ currentDevicePublicKeyB64: "key-mac" })),
      "owner_protected",
    );
    const mac = model.yourAccount.devices.find((device) => device.credentialId === "mac");
    expect(mac).toMatchObject({ isThisDevice: true, presence: "online", canRevoke: false });
  });

  it("recognizes this device from the live current session", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          liveSessions: [
            session({ sessionId: "s1", credentialId: "iphone", isCurrentSession: true }),
          ],
        }),
      ),
      "owner_protected",
    );
    const iphone = model.yourAccount.devices.find((device) => device.credentialId === "iphone");
    expect(iphone).toMatchObject({ isThisDevice: true, canRevoke: false });
  });

  it("lists this device first, then online devices, then the most recently used", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({
              id: "owner",
              kind: "owner",
              label: "Mo",
              credentials: [
                credential({ id: "old", accountId: "owner", lastUsedAt: iso(-90 * MINUTE) }),
                credential({ id: "recent", accountId: "owner", lastUsedAt: iso(-5 * MINUTE) }),
                credential({ id: "live", accountId: "owner", lastUsedAt: iso(-60 * MINUTE) }),
                credential({ id: "self", accountId: "owner", lastUsedAt: iso(-120 * MINUTE) }),
              ],
            }),
          ],
          currentDevicePublicKeyB64: "key-self",
          liveSessions: [session({ sessionId: "s1", credentialId: "live" })],
        }),
      ),
      "owner_protected",
    );
    expect(model.yourAccount.devices.map((device) => device.credentialId)).toEqual([
      "self",
      "live",
      "recent",
      "old",
    ]);
  });

  it("lets a shared account's devices be revoked", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({ id: "owner", kind: "owner", label: "Mo" }),
            account({
              id: "alex",
              label: "Alex",
              credentials: [credential({ id: "alex-mac", accountId: "alex" })],
            }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.sharedAccounts[0]?.devices[0]?.canRevoke).toBe(true);
  });
});

describe("collaborator", () => {
  it("shows only the caller's account and never invites", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          serverPermissions: ["daemon.read"],
          currentAccount: {
            id: "alex",
            kind: "user",
            label: "Alex",
            avatarRevision: null,
            permissions: ["daemon.read"],
          },
          accounts: [
            account({
              id: "alex",
              label: "Alex",
              permissions: undefined,
              credentials: [
                credential({ id: "alex-mac", accountId: "alex" }),
                credential({ id: "alex-phone", accountId: "alex" }),
              ],
            }),
          ],
          invitations: undefined,
          currentDevicePublicKeyB64: "key-alex-mac",
        }),
      ),
      "collaborator",
    );
    expect(model.yourAccount.role).toBe("collaborator");
    expect(
      model.yourAccount.devices.map((device) => [device.credentialId, device.isThisDevice]),
    ).toEqual([
      ["alex-mac", true],
      ["alex-phone", false],
    ]);
  });
});

describe("pending invitations", () => {
  it("keeps only unexpired invitations, soonest expiring first", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          invitations: [
            invitation({ id: "later", targetLabel: "Later", expiresAt: iso(30 * MINUTE) }),
            invitation({ id: "expired", targetLabel: "Expired", expiresAt: iso(-MINUTE) }),
            invitation({ id: "at-now", targetLabel: "AtNow", expiresAt: iso(0) }),
            invitation({ id: "soon", targetLabel: "Soon", expiresAt: iso(8 * MINUTE) }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.pendingInvitations.map((entry) => entry.id)).toEqual(["soon", "later"]);
  });

  it("names an existing-account invite after the account and derives the role", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({ id: "owner", kind: "owner", label: "Mo" }),
            account({ id: "alex", label: "Alex" }),
          ],
          invitations: [
            invitation({
              id: "device",
              targetKind: "existing_account",
              targetAccountId: "alex",
              targetLabel: null,
              targetPermissions: null,
            }),
            invitation({
              id: "admin",
              targetLabel: "Sam",
              targetPermissions: ["daemon.read", "access.manage"],
            }),
          ],
        }),
      ),
      "owner_protected",
    );
    const byId = new Map(model.pendingInvitations.map((entry) => [entry.id, entry]));
    expect(byId.get("device")).toMatchObject({ label: "Alex", role: "collaborator" });
    expect(byId.get("admin")).toMatchObject({ label: "Sam", role: "owner" });
  });
});

describe("protectionImpact", () => {
  const impactOf = (liveSessions: DaemonSessionSummary[]) =>
    expectMode(
      buildDevicesScreenModel(
        input({ policy: { mode: "open", relayRequiresAuth: false }, liveSessions }),
      ),
      "owner_open",
    ).protectionImpact;

  it("keeps this session and sessions the daemon does not evict, and disconnects unprotected ones", () => {
    const impact = impactOf([
      session({
        sessionId: "me",
        name: "Mo's MacBook Pro",
        isCurrentSession: true,
        authMethod: "unprotected",
        transport: "local",
      }),
      session({
        sessionId: "cli",
        name: "CLI",
        authMethod: "local_credential",
        transport: "local_ipc",
      }),
      session({
        sessionId: "enrolled",
        name: "Alex's iPhone",
        authMethod: "device_key",
        credentialId: "iphone",
      }),
      session({
        sessionId: "pixel",
        name: "Pixel 8",
        authMethod: "unprotected",
        transport: "relay",
      }),
      session({
        sessionId: "safari",
        name: "Safari",
        authMethod: "password",
        transport: "tailscale",
      }),
      session({
        sessionId: "ipad",
        name: "iPad",
        authMethod: "unprotected",
        transport: "tailscale",
      }),
    ]);
    expect(impact.staysConnected.map((item) => [item.sessionId, item.isThisDevice])).toEqual([
      ["me", true],
      ["cli", false],
      ["enrolled", false],
      ["safari", false],
    ]);
    expect(impact.disconnects.map((item) => [item.sessionId, item.transport])).toEqual([
      ["pixel", "relay"],
      ["ipad", "tailscale"],
    ]);
  });

  it("judges a host link and a routed session by their own authentication", () => {
    const impact = impactOf([
      session({ sessionId: "daemon", servesHostLink: true, authMethod: "unprotected" }),
      session({ sessionId: "routed", viaSessionId: "daemon", authMethod: "hub" }),
    ]);
    expect(impact.disconnects.map((item) => item.sessionId)).toEqual(["daemon"]);
    expect(impact.staysConnected.map((item) => item.sessionId)).toEqual(["routed"]);
  });
});

describe("owner's own device invite", () => {
  it("shows the owner's label and Owner role on a pending My device invite", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          invitations: [
            invitation({
              id: "mine",
              targetKind: "existing_account",
              targetAccountId: "owner",
              targetLabel: null,
              targetPermissions: null,
            }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.pendingInvitations[0]).toMatchObject({ label: "Mo", role: "owner" });
  });
});

describe("delegated owner", () => {
  const delegated = () =>
    input({
      currentAccount: {
        id: "sam",
        kind: "user",
        label: "Sam",
        avatarRevision: null,
        permissions: ["daemon.read", "access.manage"],
      },
      accounts: [
        account({
          id: "owner",
          kind: "owner",
          label: "Mo",
          credentials: [credential({ id: "mac", accountId: "owner" })],
        }),
        account({
          id: "sam",
          label: "Sam",
          permissions: ["daemon.read", "access.manage"],
        }),
        account({
          id: "alex",
          label: "Alex",
          credentials: [credential({ id: "alex-mac", accountId: "alex" })],
        }),
      ],
      invitations: [
        invitation({
          id: "owner-device",
          targetKind: "existing_account",
          targetAccountId: "owner",
          targetLabel: null,
          targetPermissions: null,
        }),
        invitation({
          id: "alex-device",
          targetKind: "existing_account",
          targetAccountId: "alex",
          targetLabel: null,
          targetPermissions: null,
        }),
        invitation({ id: "new", targetLabel: "Jordan" }),
      ],
    });

  it("offers no change to the built-in owner, which the daemon refuses", () => {
    const model = expectMode(buildDevicesScreenModel(delegated()), "owner_protected");
    const owner = model.sharedAccounts.find((entry) => entry.id === "owner");
    expect(owner).toMatchObject({ canAddDevice: false, canRevokeAccount: false });
    expect(owner?.devices.map((device) => device.canRevoke)).toEqual([false]);
    const byId = new Map(model.pendingInvitations.map((entry) => [entry.id, entry.canRevoke]));
    expect(byId.get("owner-device")).toBe(false);
  });

  it("still manages other accounts and invitations", () => {
    const model = expectMode(buildDevicesScreenModel(delegated()), "owner_protected");
    const alex = model.sharedAccounts.find((entry) => entry.id === "alex");
    expect(alex).toMatchObject({ canAddDevice: true, canRevokeAccount: true });
    expect(alex?.devices.map((device) => device.canRevoke)).toEqual([true]);
    const byId = new Map(model.pendingInvitations.map((entry) => [entry.id, entry.canRevoke]));
    expect(byId.get("alex-device")).toBe(true);
    expect(byId.get("new")).toBe(true);
  });

  it("lets the built-in owner manage every shared account", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({ id: "owner", kind: "owner", label: "Mo" }),
            account({
              id: "sam",
              label: "Sam",
              permissions: ["daemon.read", "access.manage"],
              credentials: [credential({ id: "sam-mac", accountId: "sam" })],
            }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.sharedAccounts[0]).toMatchObject({ canAddDevice: true, canRevokeAccount: true });
    expect(model.sharedAccounts[0]?.devices[0]?.canRevoke).toBe(true);
  });
});

describe("open mode shared access", () => {
  it("lists shared accounts and pending invites so an owner can revoke them without protection", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          policy: { mode: "open", relayRequiresAuth: true },
          accounts: [
            account({ id: "owner", kind: "owner", label: "Mo" }),
            account({
              id: "alex",
              label: "Alex",
              credentials: [credential({ id: "alex-mac", accountId: "alex" })],
            }),
          ],
          invitations: [invitation({ id: "new", targetLabel: "Jordan" })],
        }),
      ),
      "owner_open",
    );
    expect(model.sharedAccounts.map((entry) => entry.id)).toEqual(["alex"]);
    expect(model.pendingInvitations.map((entry) => entry.id)).toEqual(["new"]);
  });
});

describe("other connections", () => {
  it("lists live sessions no enrolled device credential stands behind", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          liveSessions: [
            session({ sessionId: "enrolled", credentialId: "iphone" }),
            session({ sessionId: "cli", authMethod: "local_credential", transport: "local_ipc" }),
            session({ sessionId: "safari", authMethod: "password" }),
            session({ sessionId: "link", servesHostLink: true, authMethod: "hub" }),
          ],
        }),
      ),
      "owner_protected",
    );
    expect(model.otherConnections.map((entry) => entry.sessionId)).toEqual(["cli", "safari"]);
  });
});

describe("describeInviteExpiry", () => {
  it("counts whole minutes rounded up, then whole hours, then whole days", () => {
    expect(describeInviteExpiry(30_000)).toEqual({ unit: "minutes", count: 1 });
    expect(describeInviteExpiry(8 * MINUTE)).toEqual({ unit: "minutes", count: 8 });
    expect(describeInviteExpiry(59 * MINUTE)).toEqual({ unit: "minutes", count: 59 });
    expect(describeInviteExpiry(59 * MINUTE + 30_000)).toEqual({ unit: "hours", count: 1 });
    expect(describeInviteExpiry(60 * MINUTE)).toEqual({ unit: "hours", count: 1 });
    expect(describeInviteExpiry(90 * MINUTE)).toEqual({ unit: "hours", count: 1 });
    expect(describeInviteExpiry(5 * 60 * MINUTE)).toEqual({ unit: "hours", count: 5 });
    expect(describeInviteExpiry(48 * 60 * MINUTE)).toEqual({ unit: "days", count: 2 });
  });
});

describe("open mode with relay authentication", () => {
  const openWithRelayAuth = (relayRequiresAuth: boolean) =>
    input({
      policy: { mode: "open", relayRequiresAuth },
      accounts: [
        account({
          id: "owner",
          kind: "owner",
          label: "Mo",
          permissions: ["daemon.read", "access.manage"],
          credentials: [
            credential({ id: "mac", accountId: "owner" }),
            credential({ id: "iphone", accountId: "owner" }),
          ],
        }),
      ],
      currentDevicePublicKeyB64: "key-mac",
    });

  it("shows the owner their own account so a paired device can be revoked", () => {
    const model = expectMode(buildDevicesScreenModel(openWithRelayAuth(true)), "owner_open");
    expect(model.yourAccount?.devices.map((device) => device.credentialId)).toEqual([
      "mac",
      "iphone",
    ]);
    expect(model.yourAccount?.devices.map((device) => device.canRevoke)).toEqual([false, true]);
  });

  it("keeps showing enrolled devices after relay authentication is turned off", () => {
    const model = expectMode(buildDevicesScreenModel(openWithRelayAuth(false)), "owner_open");
    expect(model.yourAccount?.devices.map((device) => device.credentialId)).toEqual([
      "mac",
      "iphone",
    ]);
  });

  it("has no account to show while nothing is enrolled and relay needs no authentication", () => {
    const model = expectMode(
      buildDevicesScreenModel({
        ...openWithRelayAuth(false),
        accounts: [account({ id: "owner", kind: "owner", label: "Mo", credentials: [] })],
      }),
      "owner_open",
    );
    expect(model.yourAccount).toBeNull();
  });
});

describe("permission ceiling", () => {
  const manager = ["daemon.read", "access.manage"] as const;
  const withCeiling = () =>
    input({
      serverPermissions: [...manager],
      currentAccount: {
        id: "sam",
        kind: "user",
        label: "Sam",
        avatarRevision: null,
        permissions: [...manager],
      },
      accounts: [
        account({ id: "sam", label: "Sam", permissions: [...manager] }),
        account({ id: "alex", label: "Alex", permissions: ["daemon.read"] }),
        account({ id: "ops", label: "Ops", permissions: ["daemon.read", "workspace.manage"] }),
      ],
    });

  it("offers Add device only for accounts within the caller's permissions", () => {
    const model = expectMode(buildDevicesScreenModel(withCeiling()), "owner_protected");
    const byId = new Map(model.sharedAccounts.map((entry) => [entry.id, entry.canAddDevice]));
    expect(byId.get("alex")).toBe(true);
    expect(byId.get("ops")).toBe(false);
  });
});

describe("device presence", () => {
  const collaboratorWithTwoDevices = () =>
    input({
      serverPermissions: ["daemon.read"],
      currentAccount: {
        id: "alex",
        kind: "user",
        label: "Alex",
        avatarRevision: null,
        permissions: ["daemon.read"],
      },
      accounts: [
        account({
          id: "alex",
          label: "Alex",
          credentials: [
            credential({ id: "phone", accountId: "alex" }),
            credential({ id: "laptop", accountId: "alex" }),
          ],
        }),
      ],
      currentDevicePublicKeyB64: "key-phone",
      liveSessions: null,
    });

  it("does not call a device offline when the caller cannot see live sessions", () => {
    const model = expectMode(buildDevicesScreenModel(collaboratorWithTwoDevices()), "collaborator");
    const byId = new Map(model.yourAccount.devices.map((device) => [device.credentialId, device]));
    expect(byId.get("phone")?.presence).toBe("online");
    expect(byId.get("laptop")?.presence).toBe("unknown");
  });

  it("does not call a device online while its session is reconnecting", () => {
    const model = expectMode(
      buildDevicesScreenModel(
        input({
          accounts: [
            account({
              id: "owner",
              kind: "owner",
              label: "Mo",
              permissions: ["daemon.read", "access.manage"],
              credentials: [credential({ id: "iphone", accountId: "owner" })],
            }),
          ],
          liveSessions: [session({ sessionId: "s1", credentialId: "iphone", socketCount: 0 })],
        }),
      ),
      "owner_protected",
    );
    expect(model.yourAccount.devices[0]?.presence).toBe("offline");
    expect(model.yourAccount.onlineCount).toBe(0);
  });
});
