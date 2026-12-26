import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { profile, show } = vi.hoisted(() => ({ profile: vi.fn(), show: vi.fn() }));

vi.mock("electron", () => ({
  app: { name: "Paseo", getPath: profile },
  Notification: class extends EventEmitter {
    static isSupported() {
      return true;
    }
    show = show;
  },
}));

async function launch() {
  vi.resetModules();
  const { ensureNotificationCenterRegistration } = await import("./notifications.js");
  await ensureNotificationCenterRegistration();
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "paseo-notifications-"));
  profile.mockReturnValue(root);
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("registers a macOS profile once without showing a blank banner on relaunch", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  await launch();
  expect(show).toHaveBeenCalledTimes(1);
  await launch();
  expect(show).toHaveBeenCalledTimes(1);
});

it("skips the registration notification on other platforms", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  await launch();
  expect(show).not.toHaveBeenCalled();
});
