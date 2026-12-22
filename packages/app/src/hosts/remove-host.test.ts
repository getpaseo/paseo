import { describe, expect, it } from "vitest";
import { canOfferHostRemoval, removeHostFromDevice, type HostRemovalEffects } from "./remove-host";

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

const remoteHost = { serverId: "srv_studio", isLocalDaemon: false, runsOwnedDaemon: false };
const ownDaemon = { serverId: "srv_mine", isLocalDaemon: true, runsOwnedDaemon: true };

describe("removeHostFromDevice", () => {
  it("only removes a host that is not the desktop's own daemon", async () => {
    const desktop = createDesktop();

    await removeHostFromDevice(remoteHost, desktop.effects);

    expect(desktop.done).toEqual(["removeHost"]);
  });

  it("stops managing its own daemon even when that daemon is not running", async () => {
    const desktop = createDesktop();

    await removeHostFromDevice({ ...ownDaemon, runsOwnedDaemon: false }, desktop.effects);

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

describe("canOfferHostRemoval", () => {
  it("offers to remove a host that is not the desktop's own daemon", () => {
    const localDaemon = { status: "resolved", serverId: "srv_mine" } as const;

    expect(canOfferHostRemoval("srv_studio", localDaemon)).toBe(true);
    expect(canOfferHostRemoval("srv_studio", { status: "resolved", serverId: null })).toBe(true);
    expect(canOfferHostRemoval(" srv_mine ", localDaemon)).toBe(false);
  });

  it("holds back until the desktop has said which host is its own", () => {
    expect(canOfferHostRemoval("srv_studio", { status: "loading" })).toBe(false);
    expect(canOfferHostRemoval("srv_studio", { status: "error" })).toBe(false);
  });
});
