import { describe, expect, it } from "vitest";
import {
  canOfferHostRemoval,
  createHostRemovalPrompt,
  planHostRemoval,
  removeHostFromDevice,
  type HostRemovalEffects,
} from "./remove-host";

type Step = keyof HostRemovalEffects | "manage" | "unmanage";

/** A desktop whose steps can be made to fail, recording the ones that happened. */
function createDesktop(failing: Step[] = []) {
  const done: Step[] = [];
  async function run(step: Step): Promise<void> {
    if (failing.includes(step)) throw new Error(`${step} failed`);
    done.push(step);
  }
  const effects: HostRemovalEffects = {
    removeHost: () => run("removeHost"),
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

    expect(desktop.done).toEqual(["removeHost"]);
  });

  it("stops managing its own daemon even when it has no daemon to stop", async () => {
    const desktop = createDesktop();

    await removeHostFromDevice({ ...ownDaemon, stopsOwnedDaemon: false }, desktop.effects);

    expect(desktop.done).toEqual(["unmanage", "removeHost"]);
  });

  it("stops managing and stops the desktop's own daemon before removing it", async () => {
    const desktop = createDesktop();

    await removeHostFromDevice(ownDaemon, desktop.effects);

    expect(desktop.done).toEqual(["unmanage", "stopDaemon", "removeHost"]);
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

describe("planHostRemoval", () => {
  it("stops the daemon only for the desktop's own host while it runs the one it started", () => {
    expect(planHostRemoval(" srv_mine ", reading(true))).toEqual(ownDaemon);
    expect(planHostRemoval("srv_mine", reading(false))).toEqual({
      ...ownDaemon,
      stopsOwnedDaemon: false,
    });
    expect(planHostRemoval("srv_studio", reading(true))).toEqual(remoteHost);
    // Another host's removal does not depend on what the desktop's daemon is doing.
    expect(planHostRemoval("srv_studio", reading(null))).toEqual(remoteHost);
  });

  it("has no plan while the desktop's daemon is pending or unreadable", () => {
    expect(planHostRemoval("srv_mine", { status: "loading" })).toBeNull();
    expect(planHostRemoval("srv_mine", { status: "error" })).toBeNull();
    expect(planHostRemoval("srv_studio", { status: "loading" })).toBeNull();
    expect(planHostRemoval("srv_mine", reading(null))).toBeNull();
  });
});

describe("createHostRemovalPrompt", () => {
  it("does nothing when it is confirmed without a plan to ask about", async () => {
    const desktop = createDesktop();
    const prompt = createHostRemovalPrompt();

    prompt.ask(planHostRemoval("srv_mine", { status: "error" }));
    await prompt.confirm(desktop.effects);

    expect(prompt.store.getState().asked).toBeNull();
    expect(desktop.done).toEqual([]);
  });

  it("does what it asked, however the daemon has changed since", async () => {
    const desktop = createDesktop();
    const prompt = createHostRemovalPrompt();
    prompt.ask(planHostRemoval("srv_mine", reading(false)));

    await expect(prompt.confirm(desktop.effects)).resolves.toBe(true);

    expect(desktop.done).toEqual(["unmanage", "removeHost"]);
    expect(prompt.store.getState()).toEqual({ asked: null, isRemoving: false });
  });

  it("holds the question still while the removal runs", async () => {
    const desktop = createDesktop();
    let finishStopping: () => void = () => undefined;
    const stopping = new Promise<void>((resolve) => (finishStopping = resolve));
    const effects = { ...desktop.effects, stopDaemon: () => stopping };
    const prompt = createHostRemovalPrompt();
    prompt.ask(ownDaemon);

    const first = prompt.confirm(effects);
    await expect(prompt.confirm(effects)).resolves.toBe(false);
    prompt.dismiss();
    prompt.ask(remoteHost);
    expect(prompt.store.getState()).toEqual({ asked: ownDaemon, isRemoving: true });
    finishStopping();

    await expect(first).resolves.toBe(true);
    expect(desktop.done).toEqual(["unmanage", "removeHost"]);
  });

  it("keeps asking when the removal fails", async () => {
    const desktop = createDesktop(["removeHost"]);
    const prompt = createHostRemovalPrompt();
    prompt.ask(remoteHost);

    await expect(prompt.confirm(desktop.effects)).rejects.toThrow("removeHost failed");

    expect(prompt.store.getState()).toEqual({ asked: remoteHost, isRemoving: false });
  });
});

describe("canOfferHostRemoval", () => {
  it("offers to remove a host that is not the desktop's own daemon", () => {
    const localDaemon = reading(true);

    expect(canOfferHostRemoval("srv_studio", localDaemon)).toBe(true);
    expect(canOfferHostRemoval("srv_studio", { ...localDaemon, serverId: null })).toBe(true);
    expect(canOfferHostRemoval(" srv_mine ", localDaemon)).toBe(false);
  });

  it("holds back until the desktop has said which host is its own", () => {
    expect(canOfferHostRemoval("srv_studio", { status: "loading" })).toBe(false);
    expect(canOfferHostRemoval("srv_studio", { status: "error" })).toBe(false);
  });
});
