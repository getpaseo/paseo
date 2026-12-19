import { describe, expect, it } from "vitest";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/access";
import { composeInviteLinks } from "@getpaseo/protocol/invite-links";
import {
  INVITE_EXPIRES_IN_MS,
  openInviteForm,
  type InviteEndpoints,
  type InviteFormDeps,
  type InviteFormModel,
  type InviteFormSeed,
} from "./invite-form-model";

const OFFER_URL =
  "https://app.paseo.sh/#offer=eyJ2IjoyLCJzZXJ2ZXJJZCI6InNydl90ZXN0IiwiZGFlbW9uUHVibGljS2V5QjY0IjoiYWFhYSIsInJlbGF5Ijp7ImVuZHBvaW50IjoicmVsYXkucGFzZW8uc2g6NDQzIn19";
const NOW_MS = Date.parse("2026-12-19T10:00:00.000Z");
const TOKEN = "inv_token_1";

const RELAY_ON: InviteEndpoints = {
  relayPairingUrl: OFFER_URL,
  canEnableRelay: false,
  directEndpoints: [],
  tailscaleEndpoint: null,
};

const EVERYTHING: InviteEndpoints = {
  relayPairingUrl: OFFER_URL,
  canEnableRelay: false,
  directEndpoints: [{ hostPort: "192.168.1.20:6767", useTls: false }],
  tailscaleEndpoint: { hostPort: "100.101.102.103:6767", useTls: false },
};

/** The invitation as the daemon reports it: stamped by the daemon's clock, not the app's. */
function invitationLasting(daemonNowMs: number, lifetimeMs: number) {
  return {
    createdAt: new Date(daemonNowMs).toISOString(),
    expiresAt: new Date(daemonNowMs + lifetimeMs).toISOString(),
  };
}

interface Harness {
  model: InviteFormModel;
  requests: unknown[];
}

function open(overrides: Partial<InviteFormSeed> = {}, options: { fail?: Error } = {}): Harness {
  const requests: unknown[] = [];
  const deps: InviteFormDeps = {
    now: () => NOW_MS,
    async createInvitation(request) {
      requests.push(request);
      if (options.fail) throw options.fail;
      return {
        token: TOKEN,
        invitation: invitationLasting(NOW_MS, INVITE_EXPIRES_IN_MS),
      };
    },
  };
  const model = openInviteForm(
    {
      currentAccountId: "acct_me",
      targetAccount: null,
      endpoints: EVERYTHING,
      ...overrides,
    },
    deps,
  );
  return { model, requests };
}

describe("invite form defaults", () => {
  it("starts on My device, as a collaborator, on the first available connection", () => {
    const { model } = open();
    expect(model.getState()).toMatchObject({
      audience: "self",
      name: "",
      role: "collaborator",
      connection: "relay",
      showAudience: true,
      showNameAndRole: false,
      canSubmit: true,
      step: "form",
    });
  });

  it("shows the name and role only for Someone else", () => {
    const { model } = open();
    model.setAudience("other");
    expect(model.getState().showNameAndRole).toBe(true);
    model.setAudience("self");
    expect(model.getState().showNameAndRole).toBe(false);
  });
});

describe("loading", () => {
  it("waits for the host before it can create an invite", async () => {
    const { model, requests } = open({ currentAccountId: null, endpoints: null });
    expect(model.getState()).toMatchObject({ loading: true, connections: [], canSubmit: false });
    await model.submit();
    expect(requests).toEqual([]);

    model.applyEndpoints(EVERYTHING);
    expect(model.getState().loading).toBe(true);
    model.applyCurrentAccount("acct_me");
    expect(model.getState()).toMatchObject({
      loading: false,
      connection: "relay",
      canSubmit: true,
    });
  });
});

describe("available connections", () => {
  it("lists every connection the host can be reached by, in display order", () => {
    expect(open().model.getState().connections).toEqual(["relay", "direct", "tailscale"]);
  });

  it("hides connections the host has no address for", () => {
    const { model } = open({ endpoints: RELAY_ON });
    expect(model.getState().connections).toEqual(["relay"]);
  });

  it("hides a direct address a teammate could not reach", () => {
    const loopback = open({
      endpoints: { ...RELAY_ON, directEndpoints: [{ hostPort: "127.0.0.1:6767", useTls: false }] },
    });
    const unspecified = open({
      endpoints: { ...RELAY_ON, directEndpoints: [{ hostPort: "0.0.0.0:6767", useTls: false }] },
    });
    expect(loopback.model.getState().connections).toEqual(["relay"]);
    expect(unspecified.model.getState().connections).toEqual(["relay"]);
  });

  it("offers relay while it is off if the host can turn it on", () => {
    const { model } = open({
      endpoints: { ...EVERYTHING, relayPairingUrl: null, canEnableRelay: true },
    });
    model.setConnection("relay");
    expect(model.getState()).toMatchObject({
      connections: ["relay", "direct", "tailscale"],
      connection: "relay",
      relayIsOff: true,
      canSubmit: false,
    });
  });

  it("drops relay when it is off and the host cannot turn it on", () => {
    const { model } = open({
      endpoints: { ...EVERYTHING, relayPairingUrl: null, canEnableRelay: false },
    });
    expect(model.getState()).toMatchObject({
      connections: ["direct", "tailscale"],
      connection: "direct",
      relayIsOff: false,
    });
  });

  it("reports no connection when the host has no address to share", () => {
    const { model } = open({
      endpoints: {
        relayPairingUrl: null,
        canEnableRelay: false,
        directEndpoints: [],
        tailscaleEndpoint: null,
      },
    });
    expect(model.getState()).toMatchObject({ connections: [], connection: null, canSubmit: false });
  });

  it("returns to the chosen connection when it comes back", () => {
    const { model } = open();
    model.setConnection("tailscale");
    model.applyEndpoints({ ...EVERYTHING, tailscaleEndpoint: null });
    expect(model.getState().connection).toBeNull();
    model.applyEndpoints(EVERYTHING);
    expect(model.getState()).toMatchObject({ connection: "tailscale", connectionLost: null });
  });

  it("lets relay become ready once the host turns it on", () => {
    const { model } = open({
      endpoints: { ...RELAY_ON, relayPairingUrl: null, canEnableRelay: true },
    });
    expect(model.getState().canSubmit).toBe(false);
    model.applyEndpoints(RELAY_ON);
    expect(model.getState()).toMatchObject({ relayIsOff: false, canSubmit: true });
  });

  it("ignores a connection that is not available", () => {
    const { model } = open({ endpoints: RELAY_ON });
    model.setConnection("tailscale");
    expect(model.getState().connection).toBe("relay");
  });
});

describe("recipient", () => {
  it("has none for My device", () => {
    expect(open().model.getState().recipient).toBeNull();
  });

  it("is the trimmed name for Someone else", () => {
    const { model } = open();
    model.setAudience("other");
    model.setName("  Alex  ");
    expect(model.getState().recipient).toBe("Alex");
  });

  it("is the account's name when opened from Add device", () => {
    const { model } = open({ targetAccount: { id: "acct_alex", label: "Alex" } });
    expect(model.getState()).toMatchObject({
      recipient: "Alex",
      showAudience: false,
      showNameAndRole: false,
    });
  });
});

describe("creating an invite", () => {
  it("invites this account's own device for My device", async () => {
    const { model, requests } = open();
    await model.submit();
    expect(requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "acct_me",
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
  });

  it("invites a new collaborator for Someone else", async () => {
    const { model, requests } = open();
    model.setAudience("other");
    model.setName("  Alex ");
    await model.submit();
    expect(requests).toEqual([
      {
        targetKind: "new_account",
        targetLabel: "Alex",
        targetPermissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
  });

  it("invites a new owner with every permission", async () => {
    const { model, requests } = open();
    model.setAudience("other");
    model.setName("Sam");
    model.setRole("owner");
    await model.submit();
    expect(requests[0]).toMatchObject({
      targetKind: "new_account",
      targetPermissions: [...ACCESS_PERMISSION_PRESETS.owner],
    });
  });

  it("adds a device to the account Add device was opened for", async () => {
    const { model, requests } = open({ targetAccount: { id: "acct_alex", label: "Alex" } });
    await model.submit();
    expect(requests).toEqual([
      {
        targetKind: "existing_account",
        targetAccountId: "acct_alex",
        expiresInMs: INVITE_EXPIRES_IN_MS,
      },
    ]);
  });

  it("ignores a name typed for Someone else after switching back to My device", async () => {
    const { model, requests } = open();
    model.setAudience("other");
    model.setName("Alex");
    model.setAudience("self");
    await model.submit();
    expect(requests[0]).toMatchObject({ targetKind: "existing_account" });
  });

  it("asks for a name before inviting someone else", async () => {
    const { model, requests } = open();
    model.setAudience("other");
    model.setName("   ");
    await model.submit();
    expect(requests).toEqual([]);
    expect(model.getState()).toMatchObject({ nameError: "required", step: "form" });
    model.setName("Alex");
    expect(model.getState().nameError).toBeNull();
  });

  it("rejects a name the daemon would refuse", async () => {
    const { model, requests } = open();
    model.setAudience("other");
    model.setName("a".repeat(129));
    await model.submit();
    expect(requests).toEqual([]);
    expect(model.getState().nameError).toBe("tooLong");
  });

  it("does not submit with no connection or while relay is still off", async () => {
    const { model, requests } = open({
      endpoints: { ...RELAY_ON, relayPairingUrl: null, canEnableRelay: true },
    });
    await model.submit();
    expect(requests).toEqual([]);
    expect(model.getState().step).toBe("form");
  });

  it("ignores a second submit while the first is running", async () => {
    const { model, requests } = open();
    const first = model.submit();
    expect(model.getState().step).toBe("creating");
    await model.submit();
    await first;
    expect(requests).toHaveLength(1);
  });

  it("keeps the form and shows the daemon's message when the invite fails", async () => {
    const { model } = open({}, { fail: new Error("Permission denied") });
    model.setAudience("other");
    model.setName("Alex");
    await model.submit();
    expect(model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "failed", message: "Permission denied" },
      name: "Alex",
    });
    model.setName("Alexa");
    expect(model.getState().submitError).toBeNull();
  });
});

describe("the share step", () => {
  it("hands out the app link and how long it lasts for relay", async () => {
    const { model } = open();
    await model.submit();
    const expected = composeInviteLinks({
      token: TOKEN,
      relayPairingUrl: OFFER_URL,
      directEndpoint: null,
    });
    expect(model.getState()).toMatchObject({
      step: "share",
      link: expected.app,
      expiry: { unit: "minutes", count: 10 },
    });
    expect(expected.app).toContain(`${OFFER_URL.slice(0, OFFER_URL.indexOf("#offer="))}#offer=`);
  });

  it("hands out the direct link for Direct", async () => {
    const { model } = open();
    model.setConnection("direct");
    await model.submit();
    const expected = composeInviteLinks({
      token: TOKEN,
      relayPairingUrl: null,
      directEndpoint: { hostPort: "192.168.1.20:6767", useTls: false },
    });
    expect(model.getState().link).toBe(expected.direct);
  });

  it("hands out a link on the tailnet address for Tailscale", async () => {
    const { model } = open();
    model.setConnection("tailscale");
    await model.submit();
    const expected = composeInviteLinks({
      token: TOKEN,
      relayPairingUrl: null,
      directEndpoint: { hostPort: "100.101.102.103:6767", useTls: false },
    });
    expect(model.getState().link).toBe(expected.direct);
  });

  it("measures the expiry from the daemon's answer", async () => {
    const requests: unknown[] = [];
    const model = openInviteForm(
      {
        currentAccountId: "acct_me",
        targetAccount: null,
        endpoints: RELAY_ON,
      },
      {
        now: () => NOW_MS,
        async createInvitation(request) {
          requests.push(request);
          return {
            token: TOKEN,
            invitation: invitationLasting(NOW_MS, 90 * 60_000),
          };
        },
      },
    );
    await model.submit();
    expect(model.getState().expiry).toEqual({ unit: "hours", count: 1 });
  });
});

interface Pending {
  model: InviteFormModel;
  clock: { now: number };
  resolve(expiresInMs?: number): void;
  reject(error: Error): void;
  requests: unknown[];
}

/** A model whose `createInvitation` stays pending until the test settles it. */
function openPending(overrides: Partial<InviteFormSeed> = {}): Pending {
  const clock = { now: NOW_MS };
  const requests: unknown[] = [];
  let settle: { resolve(ms: number): void; reject(error: Error): void } | null = null;
  const model = openInviteForm(
    {
      currentAccountId: "acct_me",
      targetAccount: null,
      endpoints: EVERYTHING,
      ...overrides,
    },
    {
      now: () => clock.now,
      createInvitation(request) {
        requests.push(request);
        return new Promise((resolve, reject) => {
          settle = {
            resolve: (ms) =>
              resolve({
                token: TOKEN,
                invitation: invitationLasting(clock.now, ms),
              }),
            reject,
          };
        });
      },
    },
  );
  return {
    model,
    clock,
    requests,
    resolve: (ms = INVITE_EXPIRES_IN_MS) => settle?.resolve(ms),
    reject: (error) => settle?.reject(error),
  };
}

describe("the recipient is frozen at submit", () => {
  it("shows the person the invite was made for, whatever the form says while it is created", async () => {
    const pending = openPending();
    pending.model.setAudience("other");
    pending.model.setName("Alex");
    pending.model.setRole("owner");
    const submitting = pending.model.submit();

    pending.model.setAudience("self");
    pending.model.setName("Someone Else");
    pending.model.setRole("collaborator");
    expect(pending.model.getState()).toMatchObject({
      step: "creating",
      audience: "other",
      name: "Alex",
      role: "owner",
      recipient: "Alex",
    });

    pending.resolve();
    await submitting;
    expect(pending.model.getState()).toMatchObject({ step: "share", recipient: "Alex" });
  });

  it("keeps the recipient on the share step", async () => {
    const pending = openPending();
    pending.model.setAudience("other");
    pending.model.setName("Alex");
    const submitting = pending.model.submit();
    pending.resolve();
    await submitting;
    pending.model.setName("Sam");
    pending.model.setAudience("self");
    expect(pending.model.getState()).toMatchObject({ recipient: "Alex", name: "Alex" });
  });

  it("ignores a connection change while the invite is created", async () => {
    const pending = openPending();
    const submitting = pending.model.submit();
    pending.model.setConnection("direct");
    expect(pending.model.getState().connection).toBe("relay");
    pending.resolve();
    await submitting;
    expect(pending.model.getState().link).toBe(
      composeInviteLinks({ token: TOKEN, relayPairingUrl: OFFER_URL, directEndpoint: null }).app,
    );
  });
});

describe("the invite expires", () => {
  it("counts down as the clock moves and reports expiry", async () => {
    const pending = openPending();
    const submitting = pending.model.submit();
    pending.resolve(10 * 60_000);
    await submitting;
    expect(pending.model.getState()).toMatchObject({
      expired: false,
      expiry: { unit: "minutes", count: 10 },
    });

    pending.clock.now += 4 * 60_000;
    pending.model.refresh();
    expect(pending.model.getState().expiry).toEqual({ unit: "minutes", count: 6 });

    pending.clock.now += 6 * 60_000;
    pending.model.refresh();
    expect(pending.model.getState()).toMatchObject({ expired: true, step: "share" });
  });

  it("tells listeners only when what they show changed", async () => {
    const pending = openPending();
    const submitting = pending.model.submit();
    pending.resolve(10 * 60_000);
    await submitting;
    let calls = 0;
    pending.model.subscribe(() => {
      calls += 1;
    });
    pending.model.refresh();
    pending.clock.now += 10_000;
    pending.model.refresh();
    expect(calls).toBe(0);
    pending.clock.now += 60_000;
    pending.model.refresh();
    expect(calls).toBe(1);
  });

  it("starts over with a fresh form after it expired", async () => {
    const pending = openPending();
    const submitting = pending.model.submit();
    pending.resolve(60_000);
    await submitting;
    pending.clock.now += 61_000;
    pending.model.refresh();
    pending.model.startOver();
    expect(pending.model.getState()).toMatchObject({
      step: "form",
      link: null,
      expiry: null,
      expired: false,
      submitError: null,
    });
  });
});

describe("a link that cannot be built", () => {
  it("says so when the address went away while the invite was created", async () => {
    const pending = openPending();
    const submitting = pending.model.submit();
    pending.model.applyEndpoints(null);
    pending.resolve();
    await submitting;
    expect(pending.model.getState()).toMatchObject({
      step: "form",
      submitError: { kind: "noLink" },
    });
  });

  it("has no message of its own when the failure carries none", async () => {
    const pending = openPending();
    const submitting = pending.model.submit();
    pending.reject(Object.assign(new Error(""), {}));
    await submitting;
    expect(pending.model.getState().submitError).toEqual({ kind: "failed", message: null });
  });
});

describe("the host going away", () => {
  it("shows the loading state again when its answers are withdrawn", () => {
    const { model } = open();
    model.applyEndpoints(null);
    expect(model.getState()).toMatchObject({ loading: true, connections: [], canSubmit: false });
    model.applyEndpoints(EVERYTHING);
    model.applyCurrentAccount(null);
    expect(model.getState()).toMatchObject({ loading: true, canSubmit: false });
  });
});

describe("direct addresses", () => {
  it("uses the first address a teammate could reach", async () => {
    const { model } = open({
      endpoints: {
        ...RELAY_ON,
        directEndpoints: [
          { hostPort: "127.0.0.1:6767", useTls: false },
          { hostPort: "192.168.1.20:6767", useTls: false },
        ],
      },
    });
    expect(model.getState().connections).toEqual(["relay", "direct"]);
    model.setConnection("direct");
    await model.submit();
    expect(model.getState().link).toBe(
      composeInviteLinks({
        token: TOKEN,
        relayPairingUrl: null,
        directEndpoint: { hostPort: "192.168.1.20:6767", useTls: false },
      }).direct,
    );
  });
});

describe("the default connection", () => {
  it("prefers a ready connection over relay that is still off", () => {
    const { model } = open({
      endpoints: { ...EVERYTHING, relayPairingUrl: null, canEnableRelay: true },
    });
    expect(model.getState()).toMatchObject({
      connection: "direct",
      relayIsOff: false,
      canSubmit: true,
    });
  });

  it("still offers turning relay on when nothing else is ready", () => {
    const { model } = open({
      endpoints: { ...RELAY_ON, relayPairingUrl: null, canEnableRelay: true },
    });
    expect(model.getState()).toMatchObject({ connection: "relay", relayIsOff: true });
  });
});

describe("subscription", () => {
  it("notifies listeners on every change until closed", () => {
    const { model } = open();
    let calls = 0;
    const unsubscribe = model.subscribe(() => {
      calls += 1;
    });
    model.setAudience("other");
    model.setName("Alex");
    expect(calls).toBe(2);
    unsubscribe();
    model.setName("Alexa");
    expect(calls).toBe(2);
  });
});

describe("invite expiry against a skewed clock", () => {
  async function shareWithDaemonClockOffset(offsetMs: number) {
    const model = openInviteForm(
      { currentAccountId: "acct_me", targetAccount: null, endpoints: RELAY_ON },
      {
        now: () => NOW_MS,
        async createInvitation() {
          return {
            token: TOKEN,
            invitation: invitationLasting(NOW_MS + offsetMs, INVITE_EXPIRES_IN_MS),
          };
        },
      },
    );
    await model.submit();
    return model.getState();
  }

  it("shows a new invite its full lifetime when this device is behind the host", async () => {
    const state = await shareWithDaemonClockOffset(15 * 60_000);
    expect(state).toMatchObject({ expired: false, expiry: { unit: "minutes", count: 10 } });
  });

  it("shows a new invite its full lifetime when this device is ahead of the host", async () => {
    const state = await shareWithDaemonClockOffset(-15 * 60_000);
    expect(state).toMatchObject({ expired: false, expiry: { unit: "minutes", count: 10 } });
  });
});

describe("a connection that goes away while the form is open", () => {
  it("asks for a new choice instead of falling back to another connection", () => {
    const { model } = open();
    model.setConnection("tailscale");
    model.applyEndpoints(RELAY_ON);
    expect(model.getState()).toMatchObject({
      connection: null,
      connectionLost: "tailscale",
      connections: ["relay"],
      canSubmit: false,
    });
    model.setConnection("relay");
    expect(model.getState()).toMatchObject({
      connection: "relay",
      connectionLost: null,
      canSubmit: true,
    });
  });

  it("does the same for the connection it started on", () => {
    const { model } = open({ endpoints: EVERYTHING });
    expect(model.getState().connection).toBe("relay");
    model.applyEndpoints({ ...EVERYTHING, relayPairingUrl: null, canEnableRelay: false });
    expect(model.getState()).toMatchObject({ connection: null, connectionLost: "relay" });
  });

  it("follows the host while the form is still loading the account", () => {
    const { model } = open({
      currentAccountId: null,
      endpoints: {
        ...RELAY_ON,
        relayPairingUrl: null,
        tailscaleEndpoint: EVERYTHING.tailscaleEndpoint,
      },
    });
    expect(model.getState()).toMatchObject({ loading: true, connection: "tailscale" });
    model.applyEndpoints(RELAY_ON);
    expect(model.getState()).toMatchObject({ connection: "relay", connectionLost: null });
  });

  it("follows the host while nothing had been shown yet", () => {
    const { model } = open({ endpoints: null });
    model.applyEndpoints(RELAY_ON);
    expect(model.getState()).toMatchObject({ connection: "relay", connectionLost: null });
  });
});
