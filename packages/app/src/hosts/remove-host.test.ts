import { describe, expect, it } from "vitest";
import {
  askHostRemoval,
  createHostRemovalPrompt,
  decideHostRemoval,
  removeHostFromDevice,
  showHostRemoval,
  type HostRemovalEffects,
  type HostRemovalInput,
} from "./remove-host";

type Step = keyof HostRemovalEffects | "manage" | "unmanage";

/** A desktop whose steps can be made to fail, recording the ones that happened. */
function createDesktop(failing: Step[] = []) {
  const done: string[] = [];
  async function run(step: Step, record: string = step): Promise<void> {
    if (failing.includes(step)) throw new Error(`${step} failed`);
    done.push(record);
  }
  const effects: HostRemovalEffects = {
    removeHost: (serverId) => run("removeHost", `removeHost ${serverId}`),
    setDaemonManagement: (enabled) => run(enabled ? "manage" : "unmanage"),
    startDaemon: () => run("startDaemon"),
    stopDaemon: () => run("stopDaemon"),
  };
  return { done, effects };
}

const remoteHost = { serverId: "srv_studio", isLocalDaemon: false, stopsOwnedDaemon: false };
const ownDaemon = { serverId: "srv_mine", isLocalDaemon: true, stopsOwnedDaemon: true };

describe("removeHostFromDevice", () => {
  it("only removes a host that is not the desktop's own daemon", async () => {
    const desktop = createDesktop();

    await removeHostFromDevice(remoteHost, desktop.effects);

    expect(desktop.done).toEqual(["removeHost srv_studio"]);
  });

  it("stops managing its own daemon even when it has no daemon to stop", async () => {
    const desktop = createDesktop();

    await removeHostFromDevice({ ...ownDaemon, stopsOwnedDaemon: false }, desktop.effects);

    expect(desktop.done).toEqual(["unmanage", "removeHost srv_mine"]);
  });

  it("stops managing and stops the desktop's own daemon before removing it", async () => {
    const desktop = createDesktop();

    await removeHostFromDevice(ownDaemon, desktop.effects);

    expect(desktop.done).toEqual(["unmanage", "stopDaemon", "removeHost srv_mine"]);
  });

  it("restarts and manages the daemon again when the removal fails", async () => {
    const desktop = createDesktop(["removeHost"]);

    await expect(removeHostFromDevice(ownDaemon, desktop.effects)).rejects.toThrow(
      "removeHost failed",
    );

    expect(desktop.done).toEqual(["unmanage", "stopDaemon", "manage", "startDaemon"]);
  });

  it("does not start a daemon it never stopped", async () => {
    const desktop = createDesktop(["stopDaemon"]);

    await expect(removeHostFromDevice(ownDaemon, desktop.effects)).rejects.toThrow(
      "stopDaemon failed",
    );

    expect(desktop.done).toEqual(["unmanage", "manage"]);
  });

  it("leaves everything alone when management cannot be turned off", async () => {
    const desktop = createDesktop(["unmanage"]);

    await expect(removeHostFromDevice(ownDaemon, desktop.effects)).rejects.toThrow(
      "unmanage failed",
    );

    expect(desktop.done).toEqual([]);
  });

  it("reports why the removal failed even when the rollback fails too", async () => {
    const desktop = createDesktop(["removeHost", "startDaemon"]);

    await expect(removeHostFromDevice(ownDaemon, desktop.effects)).rejects.toThrow(
      "removeHost failed",
    );

    expect(desktop.done).toEqual(["unmanage", "stopDaemon", "manage"]);
  });
});

/** The desktop's own daemon, as one reading of it reports. */
function reading(runsOwnedDaemon: boolean | null) {
  return { status: "resolved", serverId: "srv_mine", runsOwnedDaemon } as const;
}

/** The decision for one host this device is not signed in to, unless `session` says it is. */
function decide(
  serverId: string,
  localDaemon: HostRemovalInput["localDaemon"],
  session: Partial<Pick<HostRemovalInput, "isOnline" | "credentialId">> = {},
) {
  return decideHostRemoval({
    serverId,
    localDaemon,
    isOnline: false,
    credentialId: null,
    ...session,
  });
}

const signedIn = { isOnline: true, credentialId: "cred_1" };

const askedRemoteHost = {
  plan: remoteHost,
  hostLabel: "Studio",
  revokesAccess: false,
  leaves: false,
};
const askedOwnDaemon = {
  plan: ownDaemon,
  hostLabel: "This Mac",
  revokesAccess: false,
  leaves: false,
};

describe("decideHostRemoval", () => {
  it("stops the daemon only for the desktop's own host while it runs the one it started", () => {
    expect(decide(" srv_mine ", reading(true)).plan).toEqual(ownDaemon);
    expect(decide("srv_mine", reading(false)).plan).toEqual({
      ...ownDaemon,
      stopsOwnedDaemon: false,
    });
    expect(decide("srv_studio", reading(true)).plan).toEqual(remoteHost);
    // Another host's removal does not depend on what the desktop's daemon is doing.
    expect(decide("srv_studio", reading(null)).plan).toEqual(remoteHost);
  });

  it("has no plan while the desktop's daemon is pending or unreadable", () => {
    expect(decide("srv_mine", { status: "loading" }).plan).toBeNull();
    expect(decide("srv_mine", { status: "error" }).plan).toBeNull();
    expect(decide("srv_studio", { status: "loading" }).plan).toBeNull();
  });

  it("knows its own host before it knows whether it runs the daemon", () => {
    expect(decide("srv_mine", reading(null), signedIn)).toMatchObject({
      isLocalDaemon: true,
      leaves: false,
      canOfferInRefusal: false,
      plan: null,
    });
  });

  it("offers a refusal the removal only once the host is known not to be its own", () => {
    const localDaemon = reading(true);

    expect(decide("srv_studio", localDaemon).canOfferInRefusal).toBe(true);
    expect(decide("srv_studio", { ...localDaemon, serverId: null }).canOfferInRefusal).toBe(true);
    expect(decide(" srv_mine ", localDaemon).canOfferInRefusal).toBe(false);
    expect(decide("srv_studio", { status: "loading" }).canOfferInRefusal).toBe(false);
    expect(decide("srv_studio", { status: "error" }).canOfferInRefusal).toBe(false);
  });

  it("is leaving when it revokes this device's access to someone else's host", () => {
    expect(decide("srv_studio", reading(true), signedIn)).toMatchObject({
      revokesAccess: true,
      leaves: true,
    });
    expect(decide("srv_mine", reading(true), signedIn)).toMatchObject({
      revokesAccess: true,
      leaves: false,
    });
    expect(decide("srv_studio", reading(true), { ...signedIn, isOnline: false })).toMatchObject({
      revokesAccess: false,
      leaves: false,
    });
  });
});

describe("createHostRemovalPrompt", () => {
  it("does nothing when it is confirmed without a plan to ask about", async () => {
    const desktop = createDesktop();
    const prompt = createHostRemovalPrompt();

    prompt.ask(askHostRemoval(decide("srv_mine", { status: "error" }), "This Mac"));
    await prompt.confirm(desktop.effects);

    expect(prompt.store.getState().asked).toBeNull();
    expect(desktop.done).toEqual([]);
  });

  it("does what it asked, however the daemon and connection change before the answer", async () => {
    const desktop = createDesktop();
    const prompt = createHostRemovalPrompt();
    let daemon = reading(false);
    let session = signedIn;
    let label = "Studio";
    const questionNow = () => askHostRemoval(decide("srv_mine", daemon, session), label);
    prompt.ask(questionNow());

    // The desktop starts its daemon, the connection drops, and the host is renamed.
    daemon = reading(true);
    session = { ...signedIn, isOnline: false };
    label = "Renamed";

    expect(questionNow()).toEqual({ ...askedOwnDaemon, hostLabel: "Renamed" });
    expect(prompt.store.getState().asked).toEqual({
      plan: { ...ownDaemon, stopsOwnedDaemon: false },
      hostLabel: "Studio",
      revokesAccess: true,
      leaves: false,
    });
    await expect(prompt.confirm(desktop.effects)).resolves.toBe(true);
    expect(desktop.done).toEqual(["unmanage", "removeHost srv_mine"]);
    expect(prompt.store.getState()).toEqual({ asked: null, isRemoving: false });
  });

  it("holds the question still while the removal runs", async () => {
    const desktop = createDesktop();
    let finishStopping: () => void = () => undefined;
    const stopping = new Promise<void>((resolve) => (finishStopping = resolve));
    const effects = { ...desktop.effects, stopDaemon: () => stopping };
    const prompt = createHostRemovalPrompt();
    prompt.ask(askedOwnDaemon);

    const first = prompt.confirm(effects);
    await expect(prompt.confirm(effects)).resolves.toBe(false);
    prompt.dismiss();
    prompt.ask(askedRemoteHost);
    expect(prompt.store.getState()).toEqual({ asked: askedOwnDaemon, isRemoving: true });
    finishStopping();

    await expect(first).resolves.toBe(true);
    expect(desktop.done).toEqual(["unmanage", "removeHost srv_mine"]);
  });

  it("keeps asking when the removal fails", async () => {
    const desktop = createDesktop(["removeHost"]);
    const prompt = createHostRemovalPrompt();
    prompt.ask(askedRemoteHost);

    await expect(prompt.confirm(desktop.effects)).rejects.toThrow("removeHost failed");

    expect(prompt.store.getState()).toEqual({ asked: askedRemoteHost, isRemoving: false });
  });
});

describe("showHostRemoval", () => {
  const offline = { isOnline: false, credentialId: null };

  it("keeps what it asked about this host, and shows it on no other", async () => {
    const desktop = createDesktop();
    const prompt = createHostRemovalPrompt();
    const thisMac = { serverId: "srv_mine", label: "This Mac" };
    prompt.ask(askHostRemoval(decide(thisMac.serverId, reading(true), signedIn), thisMac.label));
    const { asked } = prompt.store.getState();

    // The host is renamed, the daemon stops and the connection drops.
    const renamed = { ...thisMac, label: "Renamed" };
    const changed = decide(thisMac.serverId, reading(false), offline);
    expect(showHostRemoval(asked, renamed, changed)).toMatchObject({
      isAsking: true,
      hostLabel: "This Mac",
      stopsOwnedDaemon: true,
      revokesAccess: true,
      leaves: false,
    });

    const studio = { serverId: "srv_studio", label: "Studio" };
    const elsewhere = decide(studio.serverId, reading(false), offline);
    expect(showHostRemoval(asked, studio, elsewhere)).toMatchObject({
      question: null,
      isAsking: false,
      hostLabel: "Studio",
      stopsOwnedDaemon: false,
      revokesAccess: false,
    });

    await prompt.confirm(desktop.effects);
    expect(desktop.done).toEqual(["unmanage", "stopDaemon", "removeHost srv_mine"]);
  });

  it("keeps a refused host's question open when the desktop can no longer read its daemon", async () => {
    const desktop = createDesktop();
    const prompt = createHostRemovalPrompt();
    const studio = { serverId: "srv_studio", label: "Studio" };
    prompt.ask(askHostRemoval(decide(studio.serverId, reading(true), signedIn), studio.label));
    const { asked } = prompt.store.getState();

    const unreadable = decide(studio.serverId, { status: "error" }, offline);
    expect(showHostRemoval(asked, studio, unreadable)).toMatchObject({
      isAsking: true,
      canOfferInRefusal: true,
      revokesAccess: true,
      leaves: true,
    });

    await prompt.confirm(desktop.effects);
    expect(desktop.done).toEqual(["removeHost srv_studio"]);
  });
});
