import { EventEmitter } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface NotificationOptions {
  title?: string;
  body?: string;
  silent?: boolean;
  icon?: unknown;
}

class FakeNotification extends EventEmitter {
  static supported = true;
  static instances: FakeNotification[] = [];

  static isSupported(): boolean {
    return FakeNotification.supported;
  }

  readonly options: NotificationOptions;
  readonly show = vi.fn();
  readonly close = vi.fn();

  constructor(options: NotificationOptions) {
    super();
    this.options = options;
    FakeNotification.instances.push(this);
  }
}

const { profile, ipcHandlers } = vi.hoisted(() => ({
  profile: vi.fn<() => string>(),
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock("electron", () => ({
  app: { name: "Paseo", getPath: profile },
  BrowserWindow: {
    fromWebContents: () => null,
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
  },
  Notification: FakeNotification,
}));

async function loadNotifications() {
  vi.resetModules();
  return await import("./notifications.js");
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "paseo-notifications-"));
  profile.mockReturnValue(root);
  FakeNotification.supported = true;
  FakeNotification.instances = [];
  ipcHandlers.clear();
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe("ensureNotificationCenterRegistration", () => {
  it("registers a macOS profile once without showing a blank banner on relaunch", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    const firstLaunch = await loadNotifications();
    await firstLaunch.ensureNotificationCenterRegistration();
    expect(FakeNotification.instances).toHaveLength(1);
    expect(FakeNotification.instances[0]?.options).toEqual({ title: "Paseo", silent: true });
    expect(FakeNotification.instances[0]?.show).toHaveBeenCalledTimes(1);

    const relaunch = await loadNotifications();
    await relaunch.ensureNotificationCenterRegistration();
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("creates missing userData directories before claiming registration", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const nestedProfile = join(root, "fresh-profile");
    profile.mockReturnValue(nestedProfile);

    const mod = await loadNotifications();
    await mod.ensureNotificationCenterRegistration();
    expect(FakeNotification.instances).toHaveLength(1);

    const relaunch = await loadNotifications();
    await relaunch.ensureNotificationCenterRegistration();
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("claims registration atomically under concurrent calls", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    const mod = await loadNotifications();
    await Promise.all([
      mod.ensureNotificationCenterRegistration(),
      mod.ensureNotificationCenterRegistration(),
    ]);

    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("closes the probe on show and cancels the fallback timer", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    const mod = await loadNotifications();
    await mod.ensureNotificationCenterRegistration();
    const probe = FakeNotification.instances[0];
    expect(probe).toBeDefined();

    probe?.emit("show");
    expect(probe?.close).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(probe?.close).toHaveBeenCalledTimes(1);
  });

  it("closes the probe after 2s if show never fires and cancels the timer on failed", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    const firstMod = await loadNotifications();
    await firstMod.ensureNotificationCenterRegistration();
    const timeoutProbe = FakeNotification.instances[0];
    await vi.advanceTimersByTimeAsync(2_000);
    expect(timeoutProbe?.close).toHaveBeenCalledTimes(1);

    const secondProfile = join(root, "failed-profile");
    profile.mockReturnValue(secondProfile);
    const secondMod = await loadNotifications();
    await secondMod.ensureNotificationCenterRegistration();
    const failedProbe = FakeNotification.instances[1];
    failedProbe?.emit("failed");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(failedProbe?.close).not.toHaveBeenCalled();
  });

  it("skips registration without writing a marker on non-macOS platforms", async () => {
    for (const platform of ["linux", "win32"] as const) {
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const mod = await loadNotifications();
      await mod.ensureNotificationCenterRegistration();
    }

    expect(FakeNotification.instances).toHaveLength(0);
    expect(await readdir(root)).toEqual([]);
  });

  it("skips registration without writing a marker when notifications are unsupported", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    FakeNotification.supported = false;

    const firstLaunch = await loadNotifications();
    await firstLaunch.ensureNotificationCenterRegistration();
    expect(FakeNotification.instances).toHaveLength(0);
    expect(await readdir(root)).toEqual([]);

    FakeNotification.supported = true;
    const nextLaunch = await loadNotifications();
    await nextLaunch.ensureNotificationCenterRegistration();
    expect(FakeNotification.instances).toHaveLength(1);
  });

  it("throws and skips the probe when userData cannot store the marker", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    const blockingFile = join(root, "not-a-directory");
    await writeFile(blockingFile, "occupied");
    profile.mockReturnValue(blockingFile);

    const mod = await loadNotifications();
    await expect(mod.ensureNotificationCenterRegistration()).rejects.toThrow();
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it("still delivers real notifications through IPC after startup registration", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");

    const firstLaunch = await loadNotifications();
    await firstLaunch.ensureNotificationCenterRegistration();
    expect(FakeNotification.instances).toHaveLength(1);

    const relaunch = await loadNotifications();
    await relaunch.ensureNotificationCenterRegistration();
    relaunch.registerNotificationHandlers();

    const sendHandler = ipcHandlers.get("paseo:notification:send");
    expect(sendHandler).toBeDefined();
    const sent = await sendHandler?.(
      { sender: {} },
      { title: "Agent finished", body: "Ready for review" },
    );

    expect(sent).toBe(true);
    expect(FakeNotification.instances).toHaveLength(2);
    expect(FakeNotification.instances[1]?.options).toMatchObject({
      title: "Agent finished",
      body: "Ready for review",
    });
    expect(FakeNotification.instances[1]?.show).toHaveBeenCalledTimes(1);
  });
});
