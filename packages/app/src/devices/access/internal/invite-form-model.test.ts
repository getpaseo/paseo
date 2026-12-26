import { describe, expect, it, vi } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import {
  ACCESS_PERMISSION_PRESETS,
  type AccessAccountEntry,
  type AccessInvitationRequest,
  type AccessInvitationSummary,
} from "@getpaseo/protocol/access";
import { composeInviteLinks } from "@getpaseo/protocol/invite-links";
import { en } from "@/i18n/resources/en";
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

/** Looks up a dotted key from the English resource bundle so capability copy and marks stay locked together. */
function englishCopy(key: string): string {
  let cursor: unknown = en;
  for (const part of key.split(".")) {
    if (cursor === null || typeof cursor !== "object" || !(part in cursor)) {
      throw new Error(`Missing English translation key: ${key}`);
    }
    cursor = (cursor as Record<string, unknown>)[part];
  }
  if (typeof cursor !== "string") {
    throw new Error(`Expected string for English translation key: ${key}`);
  }
  return cursor;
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
  retryAccount: ReturnType<typeof vi.fn<() => void>>;
  /**
   * Resolves or rejects the pending `createInvitation` request and waits for the model to leave
   * the `creating` step via its subscriber notification.
   */
  settle(
    result: { lifetimeMs: number } | { error: Error },
    options?: { beforeResolve?: () => void },
  ): Promise<void>;
  /** The invitation the host answered with. */
  issued(): AccessInvitationSummary;
}

const CONNECT_SELF: InviteFlow = { kind: "connect_device", targetAccount: null };
const INVITE_SOMEONE: InviteFlow = { kind: "invite_someone" };

/** A form whose host answers only when the test says so. */
function openForm(seed: Partial<InviteFormSeed> = {}): Harness {
  const clock = { now: START_MS, daemonOffsetMs: 0 };
  const requests: AccessInvitationRequest[] = [];
  const retryAccount = vi.fn<() => void>();
  let pending: { resolve(lifetimeMs: number): void; reject(error: Error): void } | null = null;
  let issued: AccessInvitationSummary | null = null;
  const model = openInviteForm(
    { flow: INVITE_SOMEONE, currentAccountId: "acct_me", endpoints: EVERYTHING, ...seed },
    {
      now: () => clock.now,
      retryAccount,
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
    retryAccount,
    async settle(result, options) {
      const current = pending;
      if (!current) {
        throw new Error("Expected a pending createInvitation request before calling settle()");
      }
      pending = null;
      const settled = new Promise<void>((resolve) => {
        const unsubscribe = model.subscribe(() => {
          if (model.getState().step !== "creating") {
            unsubscribe();
            resolve();
          }
        });
      });
      if ("error" in result) {
        current.reject(result.error);
      } else {
        current.resolve(result.lifetimeMs);
      }
      options?.beforeResolve?.();
      await settled;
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
  it("pairs each Collaborator permission with its exact allow/deny/host mark and copy", () => {
    const collaborator = INVITE_ROLE_CAPABILITIES.collaborator;
    expect(englishCopy(collaborator.summaryKey)).toBe("Works in every project on this host");
    expect(englishCopy(collaborator.headingKey)).toBe("What the app lets a Collaborator do");
    expect(
      collaborator.items.map((item) => ({ kind: item.kind, text: englishCopy(item.key) })),
    ).toEqual([
      {
        kind: "allow",
        text: "Run agents, use terminals, and edit files in every project",
      },
      {
        kind: "allow",
        text: "See every chat, and add or remove projects",
      },
      {
        kind: "deny",
        text: "Change host settings or install plugins",
      },
      {
        kind: "deny",
        text: "Invite or remove people, or sign in a second device",
      },
      {
        kind: "host",
        text: "Agents and terminals run as the host's own user, not as the Collaborator. They can use that user's files and commands, including ones that change host settings and who has access.",
      },
    ]);
  });

  it("pairs each Owner permission with its exact allow/deny mark and copy", () => {
    const owner = INVITE_ROLE_CAPABILITIES.owner;
    expect(englishCopy(owner.summaryKey)).toBe("Works in every project and manages this host");
    expect(englishCopy(owner.headingKey)).toBe("What the app lets an Owner do");
    expect(owner.items.map((item) => ({ kind: item.kind, text: englishCopy(item.key) }))).toEqual([
      {
        kind: "allow",
        text: "Run agents, use terminals, and edit files in every project",
      },
      {
        kind: "allow",
        text: "See every chat, and add or remove projects",
      },
      {
        kind: "allow",
        text: "Change host settings and install plugins",
      },
      {
        kind: "allow",
        text: "Invite or remove people, and sign in more devices",
      },
      {
        kind: "deny",
        text: "Remove this host's first Owner",
      },
    ]);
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
      retry: "hidden",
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
      retry: "hidden",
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
      retry: "hidden",
    });
  });

  it("never guesses an Owner from the directory when the signed-in account read fails, and retries on demand", async () => {
    const harness = openForm({
      flow: CONNECT_SELF,
      currentAccountId: null,
      endpoints: { ...EVERYTHING, current: false },
    });
    const builtInOwner = account("owner", [], { label: "Mo", permissions: OWNER_PERMISSIONS });
    harness.model.applyDirectory({ accounts: [ALEX, builtInOwner], invitations: [] });
    expect(harness.requests).toEqual([]);
    expect(harness.model.getState()).toMatchObject({ step: "creating", retry: "hidden" });

    harness.model.applyCurrentAccount(null, { current: false, error: "Failed to read account" });
    expect(harness.requests).toEqual([]);
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      loading: false,
      submitError: { kind: "failed", message: "Failed to read account" },
      retry: "ready",
    });

    harness.model.startOver();
    expect(harness.retryAccount).toHaveBeenCalledTimes(1);
    expect(harness.model.getState()).toMatchObject({
      step: "creating",
      submitError: null,
      retry: "hidden",
    });

    harness.model.applyCurrentAccount("acct_delegated_owner", { current: true, error: null });
    harness.model.applyEndpoints(EVERYTHING);
    expect(harness.requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "acct_delegated_owner",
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
      retry: "hidden",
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
      retry: "hidden",
    });
  });

  it("keeps the failure and retry button across route tab switches after a failed device invite", async () => {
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
      retry: "disabled",
    });
    expect(harness.requests).toHaveLength(1);

    harness.model.applyEndpoints(EVERYTHING);
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "connectionLost" },
      retry: "ready",
    });

    // Switching routes while showing the failure keeps both the error and Create new invite.
    harness.model.setConnection("direct");
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      connection: "direct",
      submitError: { kind: "connectionLost" },
      retry: "ready",
    });
    expect(harness.requests).toHaveLength(1);

    harness.model.startOver();
    expect(harness.requests).toHaveLength(2);
    expect(harness.model.getState()).toMatchObject({
      step: "creating",
      submitError: null,
      retry: "hidden",
    });

    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "live",
      connection: "direct",
      link: linkOver({ direct: LAN }),
      retry: "hidden",
    });
  });

  it("creates a fresh invite immediately when startOver is called on an expired Connect another device invite", async () => {
    const harness = openForm({ flow: CONNECT_SELF });
    await harness.settle({ lifetimeMs: 60_000 });

    harness.clock.now += 61_000;
    harness.model.refresh();
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "expired",
      retry: "ready",
    });

    harness.model.applyEndpoints({ ...EVERYTHING, current: false });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "expired",
      retry: "disabled",
    });

    harness.model.applyEndpoints(EVERYTHING);
    harness.model.startOver();
    expect(harness.model.getState()).toMatchObject({ step: "creating", retry: "hidden" });
    expect(harness.requests).toHaveLength(2);

    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      status: "live",
      expiry: { unit: "minutes", count: 10 },
      retry: "hidden",
    });
  });

  it("reports the signed-in device name when redeemed and hides retry", async () => {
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
      retry: "hidden",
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
      retry: "hidden",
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
      retry: "hidden",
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

  it("reports a lost connection separately from a host refusal so the sheet can tell the user", async () => {
    const harness = openForm();
    harness.model.setName("Alex");
    const submitting = harness.model.submit();
    await harness.settle({ error: new DaemonConnectionError("Transport closed (code 0)") });
    await submitting;

    expect(harness.model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "connectionLost" },
      canSubmit: true,
    });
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
    expect(harness.model.getState()).toMatchObject({
      status: "expired",
      step: "share",
      retry: "ready",
    });
  });
});

describe("what became of a shared invite", () => {
  /** An invite on show, after the directory that lists it has arrived. */
  async function shareListed(
    seed: Partial<InviteFormSeed> = {},
    invitee?: string,
  ): Promise<Harness> {
    if (invitee) {
      const harness = openForm({ flow: INVITE_SOMEONE, ...seed });
      harness.model.setName(invitee);
      await submitAndShare(harness);
      harness.model.applyDirectory({ accounts: [ME, ALEX], invitations: [harness.issued()] });
      return harness;
    }
    const harness = openForm({ flow: CONNECT_SELF, ...seed });
    await harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    harness.model.applyDirectory({ accounts: [ME, ALEX], invitations: [harness.issued()] });
    return harness;
  }

  function status(harness: Harness): string | null {
    const state = harness.model.getState();
    return state.step === "share" ? state.status : null;
  }

  it("is joined once the invite is gone and the target account has a new device", async () => {
    const harness = await shareListed();
    expect(status(harness)).toBe("live");

    harness.model.applyDirectory({
      accounts: [accountWithDevices("acct_me", "Me", "cred_laptop", "cred_phone"), ALEX],
      invitations: [],
    });

    expect(status(harness)).toBe("joined");
  });

  it("is joined once someone else's account appears under the name they were invited by", async () => {
    const harness = await shareListed({}, "Sam");

    harness.model.applyDirectory({
      accounts: [ME, ALEX, accountWithDevices("acct_sam", "Sam", "cred_sam")],
      invitations: [],
    });

    expect(harness.model.getState()).toMatchObject({
      status: "joined",
      recipient: "Sam",
      retry: "hidden",
    });
  });

  it("is no longer active when the invite is gone and no device came with it", async () => {
    const own = await shareListed();
    own.model.applyDirectory({ accounts: [ME, ALEX], invitations: [] });
    expect(own.model.getState()).toMatchObject({ status: "inactive", retry: "ready" });

    const other = await shareListed({}, "Sam");
    other.model.applyDirectory({ accounts: [ME, ALEX], invitations: [] });
    expect(other.model.getState()).toMatchObject({ status: "inactive", retry: "ready" });
  });

  it("is no longer active when the account it was for is deleted", async () => {
    const harness = await shareListed({
      flow: {
        kind: "connect_device",
        targetAccount: { id: "acct_alex", label: "Alex", role: "collaborator" },
      },
    });

    harness.model.applyDirectory({ accounts: [ME], invitations: [] });

    expect(status(harness)).toBe("inactive");
  });

  it("stays live while other accounts and other invites change", async () => {
    const harness = await shareListed();
    const theirs = { ...harness.issued(), id: "inv_2", targetAccountId: "acct_alex" };

    harness.model.applyDirectory({
      accounts: [ME, accountWithDevices("acct_alex", "Alex", "cred_alex", "cred_tablet")],
      invitations: [theirs, harness.issued()],
    });
    harness.model.applyDirectory({ accounts: [ME], invitations: [harness.issued()] });

    expect(status(harness)).toBe("live");
  });

  it("does not take a device that arrived while it was still pending for its own", async () => {
    const harness = await shareListed();
    const withPhone = accountWithDevices("acct_me", "Me", "cred_laptop", "cred_phone");
    harness.model.applyDirectory({ accounts: [withPhone], invitations: [harness.issued()] });

    harness.model.applyDirectory({ accounts: [withPhone], invitations: [] });

    expect(status(harness)).toBe("inactive");
  });

  it("does not take a device on another account for the invitee", async () => {
    const harness = await shareListed();
    const namesake = await shareListed({}, "Sam");
    const gained = [
      ME,
      accountWithDevices("acct_alex", "Alex", "cred_alex", "cred_tablet"),
      accountWithDevices("acct_robin", "Robin", "cred_robin"),
    ];

    harness.model.applyDirectory({ accounts: gained, invitations: [] });
    namesake.model.applyDirectory({ accounts: gained, invitations: [] });

    expect(status(harness)).toBe("inactive");
    expect(status(namesake)).toBe("inactive");
  });

  it("is settled by what a reconnect brings, however much was missed", async () => {
    const harness = await shareListed({}, "Sam");

    harness.model.applyDirectory({
      accounts: [
        accountWithDevices("acct_me", "Me", "cred_laptop", "cred_phone"),
        accountWithDevices("acct_sam", "Sam", "cred_sam"),
      ],
      invitations: [],
    });

    expect(status(harness)).toBe("joined");
  });

  it("is not judged by a directory read before the invite was made", async () => {
    const harness = openForm({ flow: INVITE_SOMEONE });
    harness.model.setName("Sam");
    harness.model.applyDirectory({ accounts: [ME], invitations: [] });
    await submitAndShare(harness);
    expect(status(harness)).toBe("live");

    harness.model.applyDirectory({ accounts: [ME, ALEX], invitations: [] });

    expect(status(harness)).toBe("live");
  });

  it("counts the directory that listed it before the host's answer reached the form", async () => {
    const harness = openForm({ flow: INVITE_SOMEONE });
    harness.model.setName("Sam");
    const submitting = harness.model.submit();
    await harness.settle(
      { lifetimeMs: INVITE_EXPIRES_IN_MS },
      {
        beforeResolve() {
          harness.model.applyDirectory({ accounts: [ME], invitations: [harness.issued()] });
        },
      },
    );
    await submitting;

    harness.model.applyDirectory({ accounts: [ME], invitations: [] });

    expect(status(harness)).toBe("inactive");
  });

  it("learns nothing from a directory that withholds invitations", async () => {
    const harness = await shareListed();

    harness.model.applyDirectory({ accounts: [ME] });

    expect(status(harness)).toBe("live");
  });

  it("keeps its ending when later directories and the clock move on", async () => {
    const harness = await shareListed();
    harness.model.applyDirectory({ accounts: [ME], invitations: [] });

    harness.model.applyDirectory({
      accounts: [accountWithDevices("acct_me", "Me", "cred_laptop", "cred_phone")],
      invitations: [],
    });
    harness.clock.now += INVITE_EXPIRES_IN_MS;
    harness.model.refresh();

    expect(status(harness)).toBe("inactive");
  });

  it("stays expired when the host drops the invite afterwards", async () => {
    const harness = await shareListed();
    harness.clock.now += INVITE_EXPIRES_IN_MS;
    harness.model.refresh();

    harness.model.applyDirectory({ accounts: [ME], invitations: [] });

    expect(status(harness)).toBe("expired");
  });

  it("stays expired when the account gains a device after the host dropped the invite", async () => {
    const harness = await shareListed();
    harness.clock.now += INVITE_EXPIRES_IN_MS;
    harness.model.refresh();
    harness.model.applyDirectory({ accounts: [ME], invitations: [] });

    harness.model.applyDirectory({
      accounts: [accountWithDevices("acct_me", "Me", "cred_laptop", "cred_phone")],
      invitations: [],
    });

    expect(status(harness)).toBe("expired");
  });

  it("is joined when the redemption is heard after this device's countdown ran out", async () => {
    const harness = await shareListed();
    harness.clock.now += INVITE_EXPIRES_IN_MS;
    harness.model.refresh();

    harness.model.applyDirectory({
      accounts: [accountWithDevices("acct_me", "Me", "cred_laptop", "cred_phone")],
      invitations: [],
    });

    expect(status(harness)).toBe("joined");
  });

  it("tells listeners only when the status changes", async () => {
    const harness = await shareListed();
    let calls = 0;
    harness.model.subscribe(() => {
      calls += 1;
    });

    harness.model.applyDirectory({ accounts: [ME], invitations: [harness.issued()] });
    expect(calls).toBe(0);
    harness.model.applyDirectory({ accounts: [ME], invitations: [] });
    expect(calls).toBe(1);
  });

  it("starts the next invite without the name of someone who already joined", async () => {
    const harness = await shareListed({}, "Sam");
    harness.model.applyDirectory({
      accounts: [ME, accountWithDevices("acct_sam", "Sam", "cred_sam")],
      invitations: [],
    });

    harness.model.startOver();

    expect(harness.model.getState()).toMatchObject({ step: "form", name: "", canSubmit: true });
  });

  it("starts over for the same person when the invite ended unused", async () => {
    const harness = await shareListed({}, "Sam");
    harness.model.applyDirectory({ accounts: [ME], invitations: [] });

    harness.model.startOver();

    expect(harness.model.getState()).toMatchObject({ step: "form", name: "Sam", canSubmit: true });
  });
});
