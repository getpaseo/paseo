import { describe, expect, it, vi } from "vitest";
import { normalizeNotificationPreferences } from "@getpaseo/protocol/notification-preferences";
import { deliverAgentAttentionOsNotification } from "@/contexts/session-notifications";
import {
  createNotificationOpenRouter,
  type NotificationOpenSource,
  type NotificationTap,
} from "@/notification-open";
import {
  createGpuiNotifications,
  type GpuiNotificationEvent,
  type GpuiNotificationsApi,
  type GpuiPermission,
  type GpuiShowRequest,
} from "./index";

/** Stands in for `@react-native-gpui/notifications`: same surface, in memory. */
class FakeNotificationsModule implements GpuiNotificationsApi {
  permission: GpuiPermission;
  permissionRequests = 0;
  readonly shown: Array<{ id: string; request: GpuiShowRequest }> = [];
  initialEvent: GpuiNotificationEvent | null = null;
  failShow: Error | null = null;
  private readonly listeners = new Set<(event: GpuiNotificationEvent) => void>();
  private nextId = 0;

  constructor(
    permission: GpuiPermission,
    private readonly answerWhenAsked: GpuiPermission = "granted",
  ) {
    this.permission = permission;
  }

  async show(request: GpuiShowRequest) {
    if (this.failShow) throw this.failShow;
    const id = request.id ?? `generated-${++this.nextId}`;
    this.shown.push({ id, request });
    return id;
  }
  async getPermission() {
    return this.permission;
  }
  async requestPermission() {
    this.permissionRequests++;
    if (this.permission === "notDetermined") this.permission = this.answerWhenAsked;
    return this.permission;
  }
  async getInitialEvent() {
    const event = this.initialEvent;
    this.initialEvent = null;
    return event;
  }
  onEvent(listener: (event: GpuiNotificationEvent) => void) {
    this.listeners.add(listener);
    return { remove: () => this.listeners.delete(listener) };
  }
  emit(event: GpuiNotificationEvent) {
    for (const listener of this.listeners) listener(event);
  }
  get listenerCount() {
    return this.listeners.size;
  }
  /** The tap the system reports for a notification this module has shown. */
  tapShown(index: number, type: GpuiNotificationEvent["type"] = "press") {
    const { id, request } = this.shown[index];
    return { type, notification: { id, ...request } } satisfies GpuiNotificationEvent;
  }
}

/** Wraps a source so a test can wait for the router to finish handling a tap. */
function withAcknowledgements(source: NotificationOpenSource) {
  const acknowledged: string[] = [];
  return {
    acknowledged,
    source: {
      ...source,
      acknowledge(tap: NotificationTap) {
        acknowledged.push(tap.id);
        source.acknowledge(tap);
      },
    } satisfies NotificationOpenSource,
  };
}

const agentData = {
  serverId: "host",
  workspaceId: "ws",
  agentId: "agent",
  reason: "permission" as const,
};

describe("OS notification permission", () => {
  it("is granted without asking when the system already granted it", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);

    expect(await gpui.ensurePermission()).toBe(true);
    expect(module.permissionRequests).toBe(0);
  });

  it("is denied without asking when the user already denied it", async () => {
    const module = new FakeNotificationsModule("denied");
    const gpui = createGpuiNotifications(module);

    expect(await gpui.ensurePermission()).toBe(false);
    expect(module.permissionRequests).toBe(0);
  });

  it("asks once when undetermined and reports the answer", async () => {
    const granted = new FakeNotificationsModule("notDetermined", "granted");
    const denied = new FakeNotificationsModule("notDetermined", "denied");

    expect(await createGpuiNotifications(granted).ensurePermission()).toBe(true);
    expect(await createGpuiNotifications(denied).ensurePermission()).toBe(false);
    expect(granted.permissionRequests).toBe(1);
    expect(denied.permissionRequests).toBe(1);
  });

  it("shares one prompt between concurrent callers", async () => {
    const module = new FakeNotificationsModule("notDetermined");
    const gpui = createGpuiNotifications(module);

    const answers = await Promise.all([gpui.ensurePermission(), gpui.ensurePermission()]);

    expect(answers).toEqual([true, true]);
    expect(module.permissionRequests).toBe(1);
  });
});

describe("sending an OS notification", () => {
  it("shows the title, body and open data once permission is granted", async () => {
    const module = new FakeNotificationsModule("notDetermined");
    const gpui = createGpuiNotifications(module);

    const sent = await gpui.sendNotification({
      title: "Agent finished",
      body: "Done",
      data: agentData,
    });

    expect(sent).toBe(true);
    expect(module.shown).toHaveLength(1);
    expect(module.shown[0].request).toMatchObject({ title: "Agent finished", body: "Done" });
  });

  it("sends a notification without data", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);

    expect(await gpui.sendNotification({ title: "Test" })).toBe(true);
    expect(module.shown[0].request.data).toBeUndefined();
  });

  it("does not show when permission is denied", async () => {
    const module = new FakeNotificationsModule("denied");
    const gpui = createGpuiNotifications(module);

    expect(await gpui.sendNotification({ title: "Agent finished" })).toBe(false);
    expect(module.shown).toEqual([]);
  });

  it("reports false when the system refuses to show it", async () => {
    const module = new FakeNotificationsModule("granted");
    module.failShow = new Error("notification service unavailable");
    const gpui = createGpuiNotifications(module);

    expect(await gpui.sendNotification({ title: "Agent finished" })).toBe(false);
  });
});

describe("opening from an OS notification", () => {
  it("reports a tap with the data the notification was sent with", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    await gpui.sendNotification({ title: "Agent finished", data: agentData });
    const taps: unknown[] = [];

    gpui.createOpenSource().subscribe((tap) => taps.push(tap));
    module.emit(module.tapShown(0));

    expect(taps).toEqual([{ id: "generated-1", data: agentData }]);
  });

  it("ignores events that are not a tap on the notification", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    await gpui.sendNotification({ title: "Agent finished", data: agentData });
    const taps: unknown[] = [];

    gpui.createOpenSource().subscribe((tap) => taps.push(tap));
    module.emit(module.tapShown(0, "delivered"));
    module.emit(module.tapShown(0, "action"));
    module.emit(module.tapShown(0, "dismiss"));

    expect(taps).toEqual([]);
  });

  it("reports a tap whose data is gone or unreadable with the id alone", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    await gpui.sendNotification({ title: "Agent finished", data: agentData });
    const sentData = module.shown[0].request.data ?? {};
    const corrupted = Object.fromEntries(Object.keys(sentData).map((key) => [key, "{not json"]));
    const taps: unknown[] = [];

    gpui.createOpenSource().subscribe((tap) => taps.push(tap));
    module.emit({ type: "press", notification: { id: "from-an-earlier-run" } });
    module.emit({ type: "press", notification: { id: "garbled", data: corrupted } });

    expect(taps).toEqual([
      { id: "from-an-earlier-run", data: undefined },
      { id: "garbled", data: undefined },
    ]);
  });

  it("stops reporting taps after unsubscribing", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    await gpui.sendNotification({ title: "Agent finished", data: agentData });
    const taps: unknown[] = [];

    const unsubscribe = gpui.createOpenSource().subscribe((tap) => taps.push(tap));
    unsubscribe();
    module.emit(module.tapShown(0));

    expect(module.listenerCount).toBe(0);
    expect(taps).toEqual([]);
  });

  it("hands over the tap that launched the app once", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    await gpui.sendNotification({ title: "Agent finished", data: agentData });
    module.initialEvent = module.tapShown(0);
    const source = gpui.createOpenSource();

    expect(await source.takeLaunchTap()).toEqual({ id: "generated-1", data: agentData });
    expect(await source.takeLaunchTap()).toBeNull();
  });

  it("has no launch tap when the app was started some other way", async () => {
    const module = new FakeNotificationsModule("granted");

    expect(await createGpuiNotifications(module).createOpenSource().takeLaunchTap()).toBeNull();
  });
});

describe("agent attention end to end", () => {
  function deliverPermissionRequest(gpui: ReturnType<typeof createGpuiNotifications>) {
    return deliverAgentAttentionOsNotification({
      serverId: "host",
      params: {
        agentId: "agent",
        reason: "permission",
        timestamp: "2026-01-01T00:00:00.000Z",
        notification: { title: "Permission needed", body: "Run npm test?", data: agentData },
      },
      isActivelyVisible: false,
      session: undefined,
      attentionNotified: new Map(),
      preferences: normalizeNotificationPreferences(undefined),
      sendNotification: gpui.sendNotification,
    });
  }

  it("shows the agent notification and opens that agent when it is tapped", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    const opened: Array<{ serverId: string; agentId: string }> = [];
    createNotificationOpenRouter({
      source: gpui.createOpenSource(),
      openAgent: (target) => opened.push(target),
      openRoute: () => {},
      openTerminal: () => {},
      whenReadyToNavigate: async () => {},
    }).start();

    expect(deliverPermissionRequest(gpui)).toBe(true);
    await vi.waitFor(() => expect(module.shown).toHaveLength(1));
    expect(module.shown[0].request).toMatchObject({
      title: "Permission needed",
      body: "Run npm test?",
    });
    module.emit(module.tapShown(0));

    await vi.waitFor(() => expect(opened).toEqual([{ serverId: "host", agentId: "agent" }]));
  });

  it("opens the agent from the tap that launched the app", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    await gpui.sendNotification({ title: "Agent finished", data: agentData });
    module.initialEvent = module.tapShown(0);
    const opened: Array<{ serverId: string; agentId: string }> = [];

    createNotificationOpenRouter({
      source: gpui.createOpenSource(),
      openAgent: (target) => opened.push(target),
      openRoute: () => {},
      openTerminal: () => {},
      whenReadyToNavigate: async () => {},
    }).start();

    await vi.waitFor(() => expect(opened).toEqual([{ serverId: "host", agentId: "agent" }]));
  });

  it("does not open anything for a tap on a notification without a target", async () => {
    const module = new FakeNotificationsModule("granted");
    const gpui = createGpuiNotifications(module);
    await gpui.sendNotification({ title: "Test notification" });
    const opened: unknown[] = [];
    const { source, acknowledged } = withAcknowledgements(gpui.createOpenSource());
    createNotificationOpenRouter({
      source,
      openAgent: (target) => opened.push(target),
      openRoute: (route) => opened.push(route),
      openTerminal: (target) => opened.push(target),
      whenReadyToNavigate: async () => {},
    }).start();

    module.emit(module.tapShown(0));

    // The router acknowledges a tap after it has finished routing it.
    await vi.waitFor(() => expect(acknowledged).toEqual(["generated-1"]));
    expect(opened).toEqual([]);
  });
});
