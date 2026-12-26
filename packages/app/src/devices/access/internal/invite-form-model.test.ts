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
  openInviteForm,
  type InviteEndpoints,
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
  signInRules: null,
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
  settle(result: { lifetimeMs: number } | { error: Error }): void;
  /** The invitation the host answered with. */
  issued(): AccessInvitationSummary;
}

/** A form whose host answers only when the test says so. */
function openForm(seed: Partial<InviteFormSeed> = {}): Harness {
  const clock = { now: START_MS, daemonOffsetMs: 0 };
  const requests: AccessInvitationRequest[] = [];
  let pending: { resolve(lifetimeMs: number): void; reject(error: Error): void } | null = null;
  let issued: AccessInvitationSummary | null = null;
  const model = openInviteForm(
    { currentAccountId: "acct_me", targetAccount: null, endpoints: EVERYTHING, ...seed },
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
    settle(result) {
      if ("error" in result) pending?.reject(result.error);
      else pending?.resolve(result.lifetimeMs);
    },
    issued() {
      if (!issued) throw new Error("The host has not answered with an invite");
      return issued;
    },
  };
}

/** Submits and lets the host answer with a normal invite. */
async function submitAndShare(harness: Harness, lifetimeMs = INVITE_EXPIRES_IN_MS): Promise<void> {
  const submitting = harness.model.submit();
  harness.settle({ lifetimeMs });
  await submitting;
}

describe("who the invite is for", () => {
  it("starts on My device as a collaborator, on the first ready connection", () => {
    expect(openForm().model.getState()).toMatchObject({
      audience: "self",
      role: "collaborator",
      connection: "relay",
      showAudience: true,
      showNameAndRole: false,
      recipient: null,
      canSubmit: true,
    });
  });

  it("invites this account's own device for My device, ignoring a name typed for Someone else", async () => {
    const harness = openForm();
    harness.model.setAudience("other");
    harness.model.setName("Alex");
    harness.model.setAudience("self");
    await submitAndShare(harness);
    expect(harness.requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "acct_me",
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
  });

  it("invites a new account with the trimmed name and the role's permissions for Someone else", async () => {
    const harness = openForm();
    harness.model.setAudience("other");
    harness.model.setName("  Sam ");
    harness.model.setRole("owner");
    expect(harness.model.getState()).toMatchObject({ showNameAndRole: true, recipient: "Sam" });
    await submitAndShare(harness);
    expect(harness.requests).toEqual([
      {
        targetKind: "new_account",
        targetLabel: "Sam",
        targetPermissions: [...ACCESS_PERMISSION_PRESETS.owner],
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
  });

  it("adds a device to the account Add device was opened for, without asking who", async () => {
    const harness = openForm({
      targetAccount: { id: "acct_alex", label: "Alex", role: "collaborator" },
    });
    expect(harness.model.getState()).toMatchObject({
      showAudience: false,
      showNameAndRole: false,
      recipient: "Alex",
    });
    await submitAndShare(harness);
    expect(harness.requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "acct_alex",
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
  });

  it("asks for a name the daemon would accept before inviting someone else", async () => {
    const harness = openForm();
    harness.model.setAudience("other");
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
});

describe("what the creating and share steps describe", () => {
  it("is the form as it was submitted, whatever is edited afterwards", async () => {
    const harness = openForm();
    harness.model.setAudience("other");
    harness.model.setName("Alex");
    harness.model.setRole("owner");
    harness.model.setConnection("direct");
    const submitting = harness.model.submit();

    harness.model.setAudience("self");
    harness.model.setName("Someone Else");
    harness.model.setRole("collaborator");
    harness.model.setConnection("tailscale");
    expect(harness.model.getState()).toMatchObject({
      step: "creating",
      audience: "other",
      name: "Alex",
      role: "owner",
      recipient: "Alex",
      connection: "direct",
      canSubmit: false,
    });

    harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    await submitting;
    expect(harness.model.getState()).toMatchObject({
      step: "share",
      recipient: "Alex",
      link: linkOver({ direct: LAN }),
    });
  });

  it("sends one request when submitted twice", async () => {
    const harness = openForm();
    const first = harness.model.submit();
    const second = harness.model.submit();
    expect(harness.requests).toHaveLength(1);
    harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    await Promise.all([first, second]);
    expect(harness.requests).toHaveLength(1);
  });
});

describe("a collaborator link over a route that is open", () => {
  const OPEN = { hostPassword: false, accessControl: false, relayInviteOnly: false };

  function warned(
    signInRules: InviteEndpoints["signInRules"],
    connection: "relay" | "direct" | "tailscale",
    role: "collaborator" | "owner" = "collaborator",
  ): boolean {
    const { model } = openForm({ endpoints: { ...EVERYTHING, signInRules } });
    model.setAudience("other");
    model.setRole(role);
    model.setConnection(connection);
    return model.getState().openRouteWarning;
  }

  it.each(["relay", "direct", "tailscale"] as const)(
    "warns over %s while access control is off",
    (connection) => {
      expect(warned(OPEN, connection)).toBe(true);
    },
  );

  it.each([
    ["access control is on", { ...OPEN, accessControl: true, relayInviteOnly: true }, "direct"],
    ["a password is set", { ...OPEN, hostPassword: true }, "direct"],
    ["the relay asks for an invite, over relay", { ...OPEN, relayInviteOnly: true }, "relay"],
    ["the host did not say", null, "direct"],
  ] as const)("does not warn when %s", (_case, signInRules, connection) => {
    expect(warned(signInRules, connection)).toBe(false);
  });

  it("still warns over Direct when only the relay asks for an invite", () => {
    expect(warned({ ...OPEN, relayInviteOnly: true }, "direct")).toBe(true);
  });

  it("warns when a device is added to an existing Collaborator account, not an Owner one", () => {
    const addDeviceTo = (role: "collaborator" | "owner") => {
      const { model } = openForm({
        targetAccount: { id: "acct_alex", label: "Alex", role },
        endpoints: { ...EVERYTHING, signInRules: OPEN },
      });
      return model.getState().openRouteWarning;
    };
    expect(addDeviceTo("collaborator")).toBe(true);
    expect(addDeviceTo("owner")).toBe(false);
  });

  it("does not warn for an owner, or for My device", () => {
    expect(warned(OPEN, "direct", "owner")).toBe(false);
    const { model } = openForm({ endpoints: { ...EVERYTHING, signInRules: OPEN } });
    expect(model.getState().openRouteWarning).toBe(false);
  });
});

describe("the host's answers arriving again unchanged", () => {
  it("does not wake listeners when the same connections are applied again", () => {
    const { model } = openForm();
    let heard = 0;
    model.subscribe(() => {
      heard += 1;
    });
    model.applyEndpoints(structuredClone(EVERYTHING));
    model.applyCurrentAccount("acct_me");
    expect(heard).toBe(0);
    model.applyEndpoints({ ...EVERYTHING, directEndpoints: [] });
    expect(heard).toBe(1);
  });
});

describe("loading", () => {
  it("waits for the host's connections and for who is signed in", async () => {
    const harness = openForm({ currentAccountId: null, endpoints: null });
    expect(harness.model.getState()).toMatchObject({ loading: true, connections: [] });
    await harness.model.submit();
    expect(harness.requests).toEqual([]);

    harness.model.applyEndpoints(EVERYTHING);
    expect(harness.model.getState().loading).toBe(true);
    harness.model.applyCurrentAccount("acct_me");
    expect(harness.model.getState()).toMatchObject({ loading: false, canSubmit: true });
  });

  it("returns to loading when either answer is withdrawn", () => {
    const harness = openForm();
    harness.model.applyEndpoints(null);
    expect(harness.model.getState()).toMatchObject({ loading: true, canSubmit: false });
    harness.model.applyEndpoints(EVERYTHING);
    harness.model.applyCurrentAccount(null);
    expect(harness.model.getState()).toMatchObject({ loading: true, canSubmit: false });
  });

  it("does not need to know who is signed in to invite someone else", () => {
    const harness = openForm({ currentAccountId: null });
    expect(harness.model.getState().loading).toBe(true);
    harness.model.setAudience("other");
    expect(harness.model.getState().loading).toBe(false);
  });
});

describe("connections", () => {
  it("lists what the host can be reached by in display order and hides the rest", () => {
    expect(openForm().model.getState().connections).toEqual(["relay", "direct", "tailscale"]);
    expect(openForm({ endpoints: RELAY_ONLY }).model.getState().connections).toEqual(["relay"]);
    expect(openForm({ endpoints: NOTHING }).model.getState()).toMatchObject({
      connections: [],
      connection: null,
      canSubmit: false,
    });
  });

  it("hides an address a teammate could not reach", () => {
    const loopback = { hostPort: "127.0.0.1:6767", useTls: false };
    const unspecified = { hostPort: "0.0.0.0:6767", useTls: false };
    const { model } = openForm({
      endpoints: { ...RELAY_ONLY, directEndpoints: [loopback, unspecified] },
    });
    expect(model.getState().connections).toEqual(["relay"]);
  });

  it("builds the Direct link from the first listener a teammate could reach", async () => {
    const harness = openForm({
      endpoints: {
        ...RELAY_ONLY,
        directEndpoints: [{ hostPort: "127.0.0.1:6767", useTls: false }, LAN],
      },
    });
    harness.model.setConnection("direct");
    await submitAndShare(harness);
    expect(harness.model.getState()).toMatchObject({ link: linkOver({ direct: LAN }) });
  });

  it("says whether the recipient opens the link or pastes it into Add host", async () => {
    const relay = openForm({ endpoints: EVERYTHING });
    await submitAndShare(relay);
    expect(relay.model.getState()).toMatchObject({ linkKind: "open" });
    const direct = openForm({ endpoints: EVERYTHING });
    direct.model.setConnection("direct");
    await submitAndShare(direct);
    expect(direct.model.getState()).toMatchObject({ linkKind: "paste" });
  });

  it("hands out the link of the chosen connection", async () => {
    const relay = openForm();
    await submitAndShare(relay);
    expect(relay.model.getState()).toMatchObject({ link: linkOver({ relay: true }) });

    const tailscale = openForm();
    tailscale.model.setConnection("tailscale");
    await submitAndShare(tailscale);
    expect(tailscale.model.getState()).toMatchObject({ link: linkOver({ direct: TAILNET }) });
  });

  it("ignores a connection the host does not offer", () => {
    const { model } = openForm({ endpoints: RELAY_ONLY });
    model.setConnection("tailscale");
    expect(model.getState().connection).toBe("relay");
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

  it("offers turning relay on when nothing else is ready, and waits for it", async () => {
    const harness = openForm({ endpoints: RELAY_OFF });
    expect(harness.model.getState()).toMatchObject({
      connections: ["relay"],
      connection: "relay",
      relayIsOff: true,
      canSubmit: false,
    });
    await harness.model.submit();
    expect(harness.requests).toEqual([]);

    harness.model.applyEndpoints(RELAY_ONLY);
    expect(harness.model.getState()).toMatchObject({ relayIsOff: false, canSubmit: true });
  });

  it("drops relay when it is off and the caller cannot turn it on", () => {
    const { model } = openForm({
      endpoints: { ...EVERYTHING, relayPairingUrl: null, canEnableRelay: false },
    });
    expect(model.getState()).toMatchObject({
      connections: ["direct", "tailscale"],
      connection: "direct",
    });
  });
});

describe("a connection that goes away while the form is open", () => {
  it("leaves none chosen instead of falling back to another", async () => {
    const harness = openForm();
    harness.model.setConnection("tailscale");
    harness.model.applyEndpoints(RELAY_ONLY);
    expect(harness.model.getState()).toMatchObject({
      connection: null,
      connectionLost: "tailscale",
      connections: ["relay"],
      canSubmit: false,
    });
    await harness.model.submit();
    expect(harness.requests).toEqual([]);

    harness.model.setConnection("relay");
    expect(harness.model.getState()).toMatchObject({
      connection: "relay",
      connectionLost: null,
      canSubmit: true,
    });
  });

  it("does the same for the connection the form started on", () => {
    const { model } = openForm();
    model.applyEndpoints({ ...EVERYTHING, relayPairingUrl: null, canEnableRelay: false });
    expect(model.getState()).toMatchObject({ connection: null, connectionLost: "relay" });
  });

  it("returns to the chosen connection when it comes back", () => {
    const { model } = openForm();
    model.setConnection("tailscale");
    model.applyEndpoints({ ...EVERYTHING, tailscaleEndpoint: null });
    model.applyEndpoints(EVERYTHING);
    expect(model.getState()).toMatchObject({ connection: "tailscale", connectionLost: null });
  });

  it("reports an address that vanished while the invite was created, and keeps the form", async () => {
    const harness = openForm();
    const submitting = harness.model.submit();
    harness.model.applyEndpoints(NOTHING);
    harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    await submitting;
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "noLink" },
    });
  });
});

describe("a refused invite", () => {
  it("keeps what was typed and shows the host's message until the next edit", async () => {
    const harness = openForm();
    harness.model.setAudience("other");
    harness.model.setName("Alex");
    const submitting = harness.model.submit();
    harness.settle({ error: new Error("Permission denied") });
    await submitting;
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      name: "Alex",
      submitError: { kind: "failed", message: "Permission denied" },
    });

    harness.model.setName("Alexa");
    expect(harness.model.getState().submitError).toBeNull();
  });
});

describe("how long the invite lasts", () => {
  it("counts down on this device's clock and reports expiry", async () => {
    const harness = openForm();
    await submitAndShare(harness, 10 * 60_000);
    expect(harness.model.getState()).toMatchObject({
      status: "live",
      expiry: { unit: "minutes", count: 10 },
    });

    harness.clock.now += 4 * 60_000;
    harness.model.refresh();
    expect(harness.model.getState()).toMatchObject({ expiry: { unit: "minutes", count: 6 } });

    harness.clock.now += 6 * 60_000;
    harness.model.refresh();
    expect(harness.model.getState()).toMatchObject({ status: "expired", step: "share" });
  });

  it.each([15 * 60_000, -15 * 60_000])(
    "shows the full lifetime when the host's clock is %i ms from this device's",
    async (daemonOffsetMs) => {
      const harness = openForm({ endpoints: RELAY_ONLY });
      harness.clock.daemonOffsetMs = daemonOffsetMs;
      await submitAndShare(harness);
      expect(harness.model.getState()).toMatchObject({
        status: "live",
        expiry: { unit: "minutes", count: 10 },
      });
    },
  );

  it("tells listeners only when what they show changed", async () => {
    const harness = openForm();
    await submitAndShare(harness);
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
  });

  it("starts over with a fresh form once it expired", async () => {
    const harness = openForm();
    await submitAndShare(harness, 60_000);
    harness.clock.now += 61_000;
    harness.model.refresh();
    harness.model.startOver();
    expect(harness.model.getState()).toMatchObject({
      step: "form",
      canSubmit: true,
    });
  });
});

function accountWithDevices(id: string, label: string, ...devices: string[]): AccessAccountEntry {
  return account(
    id,
    devices.map((deviceId) => credential(deviceId, id)),
    { label },
  );
}

const ME = accountWithDevices("acct_me", "Me", "cred_laptop");
const ALEX = accountWithDevices("acct_alex", "Alex", "cred_alex");

describe("what became of a shared invite", () => {
  /** An invite on show, after the directory that lists it has arrived. */
  async function shareListed(
    seed: Partial<InviteFormSeed> = {},
    invitee?: string,
  ): Promise<Harness> {
    const harness = openForm(seed);
    if (invitee) {
      harness.model.setAudience("other");
      harness.model.setName(invitee);
    }
    await submitAndShare(harness);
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

    expect(harness.model.getState()).toMatchObject({ status: "joined", recipient: "Sam" });
  });

  it("is no longer active when the invite is gone and no device came with it", async () => {
    const own = await shareListed();
    own.model.applyDirectory({ accounts: [ME, ALEX], invitations: [] });
    expect(status(own)).toBe("inactive");

    const other = await shareListed({}, "Sam");
    other.model.applyDirectory({ accounts: [ME, ALEX], invitations: [] });
    expect(status(other)).toBe("inactive");
  });

  it("is no longer active when the account it was for is deleted", async () => {
    const harness = await shareListed({
      targetAccount: { id: "acct_alex", label: "Alex", role: "collaborator" },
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
    const harness = openForm();
    harness.model.applyDirectory({ accounts: [ME], invitations: [] });
    await submitAndShare(harness);
    expect(status(harness)).toBe("live");

    harness.model.applyDirectory({ accounts: [ME, ALEX], invitations: [] });

    expect(status(harness)).toBe("live");
  });

  it("counts the directory that listed it before the host's answer reached the form", async () => {
    const harness = openForm();
    const submitting = harness.model.submit();
    harness.settle({ lifetimeMs: INVITE_EXPIRES_IN_MS });
    harness.model.applyDirectory({ accounts: [ME], invitations: [harness.issued()] });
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

    expect(harness.model.getState()).toMatchObject({ step: "form", audience: "other", name: "" });
  });

  it("starts over for the same person when the invite ended unused", async () => {
    const harness = await shareListed({}, "Sam");
    harness.model.applyDirectory({ accounts: [ME], invitations: [] });

    harness.model.startOver();

    expect(harness.model.getState()).toMatchObject({ step: "form", name: "Sam", canSubmit: true });
  });

  it("reports a lost connection separately from a host refusal so the sheet can tell the user", async () => {
    const harness = openForm({
      targetAccount: { id: "acct_alex", label: "Alex", role: "collaborator" },
    });
    const submitting = harness.model.submit();
    harness.settle({ error: new DaemonConnectionError("Transport closed (code 0)") });
    await submitting;

    expect(harness.model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "connectionLost" },
      canSubmit: true,
    });
  });
});
