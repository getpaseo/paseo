import { describe, expect, it } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessAccountEntry,
  type AccessInvitationRequest,
  type AccessInvitationSummary,
} from "@getpaseo/protocol/access";
import { composeInviteLinks } from "@getpaseo/protocol/invite-links";
import {
  INVITE_EXPIRES_IN_MS,
  INVITE_ROLE_CAPABILITIES,
  openInviteForm,
  type InviteEndpoints,
  type InviteFlow,
  type InviteFormModel,
  type InviteFormSeed,
} from "./invite-form-model";
import { account, credential } from "./test-fixtures";

const OFFER_URL =
  "https://app.paseo.sh/#offer=eyJ2IjoyLCJzZXJ2ZXJJZCI6InNydl90ZXN0IiwiZGFlbW9uUHVibGljS2V5QjY0IjoiYWFhYSIsInJlbGF5Ijp7ImVuZHBvaW50IjoicmVsYXkucGFzZW8uc2g6NDQzIn19";
const START_MS = Date.parse("2026-12-19T10:00:00.000Z");
const TOKEN = "inv_token_1";
const LAN = { hostPort: "192.168.1.20:6767", useTls: false };
const TAILNET = { hostPort: "100.101.102.103:6767", useTls: false };

const RELAY_ONLY: InviteEndpoints = {
  current: true,
  relayPairingUrl: OFFER_URL,
  canEnableRelay: false,
  directEndpoints: [],
  tailscaleEndpoint: null,
};
const EVERYTHING: InviteEndpoints = {
  ...RELAY_ONLY,
  directEndpoints: [LAN],
  tailscaleEndpoint: TAILNET,
};
const RELAY_OFF: InviteEndpoints = { ...RELAY_ONLY, relayPairingUrl: null, canEnableRelay: true };
const NOTHING: InviteEndpoints = { ...RELAY_ONLY, relayPairingUrl: null };

function linkOver(endpoints: { relay?: true; direct?: typeof LAN }): string | undefined {
  const links = composeInviteLinks({
    token: TOKEN,
    relayPairingUrl: endpoints.relay ? OFFER_URL : null,
    directEndpoint: endpoints.direct ?? null,
  });
  return endpoints.relay ? links.app : links.direct;
}

/** The invitation as the daemon stamps it, on the daemon's clock. */
function invitationFor(
  request: AccessInvitationRequest,
  daemonNowMs: number,
  lifetimeMs: number,
): AccessInvitationSummary {
  return {
    id: "inv_1",
    targetKind: request.targetKind,
    targetAccountId: request.targetAccountId ?? null,
    targetLabel: request.targetLabel ?? null,
    targetPermissions: request.targetPermissions ?? null,
    createdByAccountId: "acct_me",
    createdAt: new Date(daemonNowMs).toISOString(),
    expiresAt: new Date(daemonNowMs + lifetimeMs).toISOString(),
  };
}

interface Harness {
  model: InviteFormModel;
  clock: { now: number; daemonOffsetMs: number };
  requests: AccessInvitationRequest[];
  /** Settles the invite the form is waiting for. */
  settle(result: { lifetimeMs: number } | { error: Error }): Promise<void>;
  /** The invitation the host answered with. */
  issued(): AccessInvitationSummary;
}

const CONNECT_SELF: InviteFlow = { kind: "connect_device", targetAccount: null };
const INVITE_SOMEONE: InviteFlow = { kind: "invite_someone" };

/** A form whose host answers only when the test says so. */
function openForm(seed: Partial<InviteFormSeed> = {}): Harness {
  const clock = { now: START_MS, daemonOffsetMs: 0 };
  const requests: AccessInvitationRequest[] = [];
  let pending: { resolve(lifetimeMs: number): void; reject(error: Error): void } | null = null;
  let issued: AccessInvitationSummary | null = null;
  const model = openInviteForm(
    { flow: INVITE_SOMEONE, currentAccountId: "acct_me", endpoints: EVERYTHING, ...seed },
    {
      now: () => clock.now,
      createInvitation(request) {
        requests.push(request);
        return new Promise((resolve, reject) => {
          pending = {
            reject,
            resolve: (lifetimeMs) => {
              issued = invitationFor(request, clock.now + clock.daemonOffsetMs, lifetimeMs);
              resolve({ token: TOKEN, invitation: issued });
            },
          };
        });
      },
    },
  );
  return {
    model,
    clock,
    requests,
    async settle(result) {
      const current = pending;
      pending = null;
      if ("error" in result) current?.reject(result.error);
      else current?.resolve(result.lifetimeMs);
      await Promise.resolve();
      await Promise.resolve();
    },
    issued() {
      if (!issued) throw new Error("The host has not answered with an invite");
      return issued;
    },
  };
}

/** Submits Invite someone and lets the host answer with a normal invite. */
async function submitAndShare(harness: Harness, lifetimeMs = INVITE_EXPIRES_IN_MS): Promise<void> {
  const submitting = harness.model.submit();
  await harness.settle({ lifetimeMs });
  await submitting;
}

function accountWithDevices(
  id: string,
  label: string,
  ...devices: (string | { id: string; label: string })[]
): AccessAccountEntry {
  return account(
    id,
    devices.map((device) =>
      typeof device === "string"
        ? credential(device, id)
        : credential(device.id, id, { label: device.label }),
    ),
    { label },
  );
}

const OWNER_PERMISSIONS = [...ACCESS_PERMISSION_PRESETS.owner];
const ME = accountWithDevices("acct_me", "Me", "cred_laptop");
const ALEX = accountWithDevices("acct_alex", "Alex", "cred_alex");

describe("role selector capabilities", () => {
  it("lists what a Collaborator can and cannot do, including the honest host-user statement", () => {
    const collaborator = INVITE_ROLE_CAPABILITIES.collaborator;
    expect(collaborator.items.map((item) => item.kind)).toEqual([
      "allow",
      "allow",
      "deny",
      "deny",
      "host",
    ]);
    expect(collaborator.items.at(-1)?.key).toBe("devices.invite.capabilityHostUserStatement");
  });

  it("lists what an Owner can and cannot do without the Collaborator caveat", () => {
    const owner = INVITE_ROLE_CAPABILITIES.owner;
    expect(owner.items.map((item) => item.kind)).toEqual([
      "allow",
      "allow",
      "allow",
      "allow",
      "deny",
    ]);
    expect(owner.items.at(-1)?.key).toBe("devices.invite.capabilityRemoveFirstOwner");
  });
});

describe("Connect another device", () => {
  it("opens straight on creating and sharing an invite for the signed-in account", async () => {
    const harness = openForm({ flow: CONNECT_SELF });
    expect(harness.model.getState()).toMatchObject({
      step: "creating",
      recipient: null,
      connections: ["relay", "direct", "tailscale"],
      connection: "relay",
    });
    expect(harness.requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "acct_me",
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);

    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "live",
      connection: "relay",
      link: linkOver({ relay: true }),
      linkKind: "open",
      expiry: { unit: "minutes", count: 10 },
    });
  });

  it("connects a device for another person straight on QR without a form step", async () => {
    const harness = openForm({
      flow: {
        kind: "connect_device",
        targetAccount: { id: "acct_alex", label: "Alex", role: "collaborator" },
      },
    });
    expect(harness.model.getState()).toMatchObject({
      step: "creating",
      recipient: "Alex",
    });
    expect(harness.requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "acct_alex",
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);

    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      recipient: "Alex",
      link: linkOver({ relay: true }),
      linkKind: "open",
    });
  });

  it("falls back to the host's first Owner account when the Owner session has no currentAccountId", async () => {
    const harness = openForm({
      flow: CONNECT_SELF,
      currentAccountId: null,
      endpoints: EVERYTHING,
    });
    // Waiting until the directory identifies the first Owner account.
    expect(harness.requests).toEqual([]);
    expect(harness.model.getState().step).toBe("creating");

    const builtInOwner = account("owner", [], { label: "Mo", permissions: OWNER_PERMISSIONS });
    harness.model.applyDirectory({ accounts: [ALEX, builtInOwner], invitations: [] });

    expect(harness.requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "owner",
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "live",
      link: linkOver({ relay: true }),
    });
  });

  it("switches routes on the share step using the same invite token without creating another invite", async () => {
    const harness = openForm({ flow: CONNECT_SELF });
    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.requests).toHaveLength(1);

    harness.model.setConnection("direct");
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      connection: "direct",
      link: linkOver({ direct: LAN }),
      linkKind: "paste",
    });

    harness.model.setConnection("tailscale");
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      connection: "tailscale",
      link: linkOver({ direct: TAILNET }),
      linkKind: "paste",
    });

    harness.model.setConnection("relay");
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      connection: "relay",
      link: linkOver({ relay: true }),
      linkKind: "open",
    });
    expect(harness.requests).toHaveLength(1);
  });

  it("waits when relay is off and auto-creates as soon as relay turns on", async () => {
    const harness = openForm({ flow: CONNECT_SELF, endpoints: RELAY_OFF });
    expect(harness.requests).toEqual([]);
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      relayIsOff: true,
      connections: ["relay"],
      connection: "relay",
    });

    harness.model.applyEndpoints(RELAY_ONLY);
    expect(harness.requests).toHaveLength(1);
    expect(harness.model.getState().step).toBe("creating");

    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      link: linkOver({ relay: true }),
    });
  });

  it("reports noAddress when the host has no route to share", () => {
    const harness = openForm({ flow: CONNECT_SELF, endpoints: NOTHING });
    expect(harness.requests).toEqual([]);
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      connections: [],
      connection: null,
      relayIsOff: false,
    });
  });

  it("reports a lost connection without auto-retrying, and creates a fresh invite on explicit retry once back online", async () => {
    const harness = openForm({
      flow: {
        kind: "connect_device",
        targetAccount: { id: "acct_alex", label: "Alex", role: "collaborator" },
      },
    });
    expect(harness.requests).toHaveLength(1);

    harness.model.applyEndpoints({ ...EVERYTHING, current: false });
    await harness.settle({ error: new DaemonConnectionError("Transport closed (code 0)") });
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "connectionLost" },
      canRetry: false,
    });
    expect(harness.requests).toHaveLength(1);

    harness.model.applyEndpoints(EVERYTHING);
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "connectionLost" },
      canRetry: true,
    });
    expect(harness.requests).toHaveLength(1);

    harness.model.startOver();
    expect(harness.requests).toHaveLength(2);
    expect(harness.model.getState().step).toBe("creating");

    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "live",
      link: linkOver({ relay: true }),
    });
  });

  it("creates a fresh invite immediately when startOver is called on an expired Connect another device invite", async () => {
    const harness = openForm({ flow: CONNECT_SELF });
    await harness.settle({ lifetimeMs: 60_000 });

    harness.clock.now += 61_000;
    harness.model.refresh();
    expect(harness.model.getState()).toMatchObject({ step: "share", status: "expired" });

    harness.model.startOver();
    expect(harness.model.getState().step).toBe("creating");
    expect(harness.requests).toHaveLength(2);

    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "live",
      expiry: { unit: "minutes", count: 10 },
    });
  });

  it("reports the signed-in device name when redeemed", async () => {
    const harness = openForm({ flow: CONNECT_SELF });
    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    harness.model.applyDirectory({ accounts: [ME], invitations: [harness.issued()] });

    harness.model.applyDirectory({
      accounts: [
        accountWithDevices("acct_me", "Me", "cred_laptop", { id: "cred_pixel", label: "Pixel 10" }),
      ],
      invitations: [],
    });

    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "joined",
      joinedDeviceLabel: "Pixel 10",
    });
  });
});

describe("Invite someone", () => {
  it("starts on the form step as Collaborator with empty name", () => {
    expect(openForm().model.getState()).toMatchObject({
      step: "form",
      role: "collaborator",
      name: "",
      recipient: null,
      canSubmit: true,
    });
  });

  it("invites a new account with the trimmed name and chosen role permissions", async () => {
    const harness = openForm();
    harness.model.setName("  Sam ");
    harness.model.setRole("owner");
    expect(harness.model.getState()).toMatchObject({ recipient: "Sam", role: "owner" });
    await submitAndShare(harness);
    expect(harness.requests).toEqual([
      {
        targetKind: "new_account",
        targetLabel: "Sam",
        targetPermissions: [...ACCESS_PERMISSION_PRESETS.owner],
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      recipient: "Sam",
      link: linkOver({ relay: true }),
      linkKind: "open",
    });
  });

  it("validates the name before creating an invite", async () => {
    const harness = openForm();
    harness.model.setName("   ");
    await harness.model.submit();
    expect(harness.model.getState().nameError).toBe("required");

    harness.model.setName("a".repeat(129));
    await harness.model.submit();
    expect(harness.model.getState().nameError).toBe("tooLong");
    expect(harness.requests).toEqual([]);

    harness.model.setName("Alex");
    expect(harness.model.getState().nameError).toBeNull();
  });

  it("sends one request when submitted twice", async () => {
    const harness = openForm();
    harness.model.setName("Alex");
    const first = harness.model.submit();
    const second = harness.model.submit();
    expect(harness.requests).toHaveLength(1);
    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    await Promise.all([first, second]);
    expect(harness.requests).toHaveLength(1);
  });

  it("keeps what was typed when the invite is refused, and clears the error on the next edit", async () => {
    const harness = openForm();
    harness.model.setName("Alex");
    const submitting = harness.model.submit();
    await harness.settle({ error: new Error("Permission denied") });
    await submitting;
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      name: "Alex",
      submitError: { kind: "failed", message: "Permission denied" },
    });

    harness.model.setName("Alexa");
    expect(harness.model.getState().submitError).toBeNull();
  });

  it("returns to the form step with the same name when an unused invite ends and startOver is called", async () => {
    const harness = openForm();
    harness.model.setName("Sam");
    await submitAndShare(harness);
    harness.model.applyDirectory({ accounts: [ME, ALEX], invitations: [harness.issued()] });
    harness.model.applyDirectory({ accounts: [ME, ALEX], invitations: [] });
    expect(harness.model.getState()).toMatchObject({ step: "share", status: "inactive" });

    harness.model.startOver();
    expect(harness.model.getState()).toMatchObject({ step: "form", name: "Sam", canSubmit: true });
  });
});

describe("connections and expiry", () => {
  it("lists available connections in display order and hides loopback/unspecified addresses", () => {
    expect(openForm().model.getState().connections).toEqual(["relay", "direct", "tailscale"]);
    expect(openForm({ endpoints: RELAY_ONLY }).model.getState().connections).toEqual(["relay"]);
    const { model } = openForm({
      endpoints: {
        ...RELAY_ONLY,
        directEndpoints: [
          { hostPort: "127.0.0.1:6767", useTls: false },
          { hostPort: "0.0.0.0:6767", useTls: false },
        ],
      },
    });
    expect(model.getState().connections).toEqual(["relay"]);
  });

  it("prefers a ready connection over relay that is still off", () => {
    const { model } = openForm({
      endpoints: { ...EVERYTHING, relayPairingUrl: null, canEnableRelay: true },
    });
    expect(model.getState()).toMatchObject({
      connection: "direct",
      relayIsOff: false,
      canSubmit: true,
    });
  });

  it("shows relayIsOff on the share step if the user switches to an off relay tab, and resolves once enabled", async () => {
    const harness = openForm({
      flow: CONNECT_SELF,
      endpoints: { ...EVERYTHING, relayPairingUrl: null, canEnableRelay: true },
    });
    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      connection: "direct",
      link: linkOver({ direct: LAN }),
      relayIsOff: false,
    });

    harness.model.setConnection("relay");
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      connection: "relay",
      link: null,
      relayIsOff: true,
    });

    harness.model.applyEndpoints(EVERYTHING);
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      connection: "relay",
      link: linkOver({ relay: true }),
      linkKind: "open",
      relayIsOff: false,
    });
  });

  it("counts down on this device's clock regardless of host clock skew and notifies only when display changes", async () => {
    const harness = openForm({ flow: CONNECT_SELF, endpoints: RELAY_ONLY });
    harness.clock.daemonOffsetMs = 15 * 60_000;
    await harness.settle({ lifetimeMs: 10 * 60_000 });
    expect(harness.model.getState()).toMatchObject({
      status: "live",
      expiry: { unit: "minutes", count: 10 },
    });

    let calls = 0;
    harness.model.subscribe(() => {
      calls += 1;
    });
    harness.clock.now += 10_000;
    harness.model.refresh();
    expect(calls).toBe(0);
    harness.clock.now += 60_000;
    harness.model.refresh();
    expect(calls).toBe(1);
    expect(harness.model.getState()).toMatchObject({ expiry: { unit: "minutes", count: 9 } });

    harness.clock.now += 10 * 60_000;
    harness.model.refresh();
    expect(harness.model.getState()).toMatchObject({ status: "expired", step: "share" });
  });

  it("tracks invite redemption and revocation across directory updates and reconnects", async () => {
    const harness = openForm();
    harness.model.setName("Sam");
    await submitAndShare(harness);
    harness.model.applyDirectory({ accounts: [ME, ALEX], invitations: [harness.issued()] });

    // Other accounts changing does not settle this invite.
    harness.model.applyDirectory({
      accounts: [ME, accountWithDevices("acct_alex", "Alex", "cred_alex", "cred_tablet")],
      invitations: [harness.issued()],
    });
    expect(harness.model.getState()).toMatchObject({ status: "live" });

    // Invitee joins after reconnect.
    harness.model.applyDirectory({
      accounts: [ME, ALEX, accountWithDevices("acct_sam", "Sam", "cred_sam")],
      invitations: [],
    });
    expect(harness.model.getState()).toMatchObject({ status: "joined", recipient: "Sam" });
  });
});
