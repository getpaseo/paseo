import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page, type WebSocket } from "@playwright/test";
import { z } from "zod";
import { pluginRequirements } from "./plugin-fixture";
import { openSettingsSection } from "./settings";

const HeartbeatFrame = z.object({
  message: z.object({
    focusedAgentId: z.string().nullable(),
    windowFocused: z.boolean().optional(),
  }),
});

export interface RecordedBrowserNotification {
  title: string;
  body: string | null;
  data: Record<string, unknown> | null;
}

type NotificationSwitchName =
  | "Enable notifications"
  | "Agent needs permission"
  | "Agent errored"
  | "Agent finished"
  | "Terminal needs input"
  | "Terminal finished"
  | "Plugin notifications";

export async function installBrowserNotificationRecorder(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const recorded: RecordedBrowserNotification[] = [];
    const instances: Array<{ triggerClick: () => void }> = [];
    const win = window as unknown as {
      __paseoRecordedNotifications?: RecordedBrowserNotification[];
      __paseoNotificationInstances?: Array<{ triggerClick: () => void }>;
    };
    win.__paseoRecordedNotifications = recorded;
    win.__paseoNotificationInstances = instances;

    class StubBrowserNotification {
      static permission: NotificationPermission = "granted";
      static async requestPermission(): Promise<NotificationPermission> {
        return "granted";
      }

      title: string;
      body: string | null;
      data: Record<string, unknown> | null;
      private readonly clickListeners: Array<() => void> = [];

      constructor(
        title: string,
        options?: { body?: string; data?: Record<string, unknown>; icon?: string },
      ) {
        this.title = title;
        this.body = options?.body ?? null;
        this.data = options?.data ?? null;
        recorded.push({
          title: this.title,
          body: this.body,
          data: this.data,
        });
        instances.push({
          triggerClick: () => {
            for (const listener of this.clickListeners) {
              listener();
            }
          },
        });
      }

      addEventListener(type: string, listener: () => void): void {
        if (type === "click" && typeof listener === "function") {
          this.clickListeners.push(listener);
        }
      }
      close(): void {}
    }

    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: StubBrowserNotification,
    });
  });
}

/**
 * Reloads the app and waits until it has told the daemon this device is present.
 *
 * The daemon shows an attention notification only on a client that has sent a
 * heartbeat. Settings render from local storage before the reloaded app connects,
 * so an agent that finishes right after the reload finds no present client and
 * no notification is shown.
 */
export async function reloadAndWaitForDevicePresence(page: Page): Promise<void> {
  let presenceReported = false;
  const watchHeartbeats = (socket: WebSocket) => {
    socket.on("framesent", (frame) => {
      if (typeof frame.payload === "string" && frame.payload.includes('"client_heartbeat"')) {
        presenceReported = true;
      }
    });
  };
  page.on("websocket", watchHeartbeats);
  try {
    await page.reload();
    await expect.poll(() => presenceReported).toBe(true);
  } finally {
    page.off("websocket", watchHeartbeats);
  }
}

export async function readRecordedBrowserNotifications(
  page: Page,
): Promise<RecordedBrowserNotification[]> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __paseoRecordedNotifications?: RecordedBrowserNotification[];
    };
    return [...(win.__paseoRecordedNotifications ?? [])];
  });
}

export async function clearRecordedBrowserNotifications(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as {
      __paseoRecordedNotifications?: RecordedBrowserNotification[];
      __paseoNotificationInstances?: Array<{ triggerClick: () => void }>;
    };
    if (win.__paseoRecordedNotifications) {
      win.__paseoRecordedNotifications.length = 0;
    }
    if (win.__paseoNotificationInstances) {
      win.__paseoNotificationInstances.length = 0;
    }
  });
}

export async function clickRecordedBrowserNotification(page: Page, index = 0): Promise<void> {
  await page.evaluate((targetIndex) => {
    const win = window as unknown as {
      __paseoNotificationInstances?: Array<{ triggerClick: () => void }>;
    };
    const instance = win.__paseoNotificationInstances?.[targetIndex];
    if (!instance) {
      throw new Error(`No recorded browser notification at index ${targetIndex}`);
    }
    instance.triggerClick();
  }, index);
}

export async function expectRecordedPluginNotifications(
  page: Page,
  expected: ReadonlyArray<{
    pluginId: string;
    title: string;
    body: string;
    notificationId?: string;
  }>,
): Promise<void> {
  await expect
    .poll(async () => (await readRecordedBrowserNotifications(page)).length)
    .toBe(expected.length);

  const notifications = await readRecordedBrowserNotifications(page);
  const includeId = expected.some((item) => item.notificationId !== undefined);
  expect(
    notifications.map((entry) =>
      includeId
        ? {
            pluginId: entry.data?.pluginId,
            title: entry.title,
            body: entry.body,
            notificationId: entry.data?.notificationId,
          }
        : {
            pluginId: entry.data?.pluginId,
            title: entry.title,
            body: entry.body,
          },
    ),
  ).toEqual(expected);
}

export async function setPluginNotificationSwitch(
  page: Page,
  pluginLabel: string,
  checked: boolean,
): Promise<void> {
  const toggle = page.getByRole("switch", { name: pluginLabel, exact: true });
  await expect(toggle).toBeVisible();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute("aria-checked", String(!checked));
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(checked));
}

export async function expectRecordedAgentNotifications(
  page: Page,
  expected: ReadonlyArray<{ agentId: string; reason: string }>,
): Promise<void> {
  await expect
    .poll(async () => (await readRecordedBrowserNotifications(page)).length)
    .toBe(expected.length);

  const notifications = await readRecordedBrowserNotifications(page);
  expect(
    notifications.map((entry) => ({
      agentId: entry.data?.agentId,
      reason: entry.data?.reason,
    })),
  ).toEqual(expected);
}

export async function openNotificationSettings(page: Page): Promise<void> {
  await openSettingsSection(page, "notifications");
  await expect(
    page.getByRole("switch", { name: "Enable notifications", exact: true }),
  ).toBeVisible();
}

export function notificationSwitch(page: Page, name: NotificationSwitchName) {
  return page.getByRole("switch", { name, exact: true });
}

export async function expectNotificationSwitchState(
  page: Page,
  name: NotificationSwitchName,
  expected: { checked: boolean; disabled?: boolean },
): Promise<void> {
  const toggle = notificationSwitch(page, name);
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", String(expected.checked));
  if (expected.disabled) {
    await expect(toggle).toBeDisabled();
  } else {
    await expect(toggle).toBeEnabled();
  }
}

export async function expectDefaultNotificationSettings(page: Page): Promise<void> {
  await expectNotificationSwitchState(page, "Enable notifications", {
    checked: true,
    disabled: false,
  });
  await expectNotificationSwitchState(page, "Agent needs permission", {
    checked: true,
    disabled: false,
  });
  await expectNotificationSwitchState(page, "Agent errored", {
    checked: true,
    disabled: false,
  });
  await expectNotificationSwitchState(page, "Agent finished", {
    checked: false,
    disabled: false,
  });
  await expectNotificationSwitchState(page, "Terminal needs input", {
    checked: true,
    disabled: false,
  });
  await expectNotificationSwitchState(page, "Terminal finished", {
    checked: false,
    disabled: false,
  });
  await expectNotificationSwitchState(page, "Plugin notifications", {
    checked: true,
    disabled: false,
  });
}

export async function setNotificationSwitch(
  page: Page,
  name: NotificationSwitchName,
  checked: boolean,
): Promise<void> {
  const toggle = notificationSwitch(page, name);
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute("aria-checked", String(!checked));
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", String(checked));
}

export async function expectNotificationSubControlsDisabled(
  page: Page,
  disabled: boolean,
): Promise<void> {
  const subSwitches: NotificationSwitchName[] = [
    "Agent needs permission",
    "Agent errored",
    "Agent finished",
    "Terminal needs input",
    "Terminal finished",
    "Plugin notifications",
  ];
  for (const name of subSwitches) {
    const toggle = notificationSwitch(page, name);
    if (disabled) {
      await expect(toggle).toBeDisabled();
    } else {
      await expect(toggle).toBeEnabled();
    }
  }
}

interface ReportedHeartbeat {
  count: number;
  focusedAgentId: string | null;
  windowFocused: boolean | undefined;
}

function watchHeartbeats(page: Page): () => ReportedHeartbeat {
  let latest: ReportedHeartbeat = { count: 0, focusedAgentId: null, windowFocused: undefined };
  page.on("websocket", (socket) => {
    socket.on("framesent", (frame) => {
      if (typeof frame.payload !== "string" || !frame.payload.includes('"client_heartbeat"')) {
        return;
      }
      const message = HeartbeatFrame.parse(JSON.parse(frame.payload)).message;
      latest = {
        count: latest.count + 1,
        focusedAgentId: message.focusedAgentId,
        windowFocused: message.windowFocused,
      };
    });
  });
  return () => latest;
}

/** Which agent the app last told the daemon it is showing. Call before the app connects. */
export function watchReportedAgentFocus(page: Page): () => string | null {
  const latest = watchHeartbeats(page);
  return () => latest().focusedAgentId;
}

/** Whether the app reported its window as focused in the last heartbeat. */
export function watchReportedWindowFocus(page: Page): () => boolean | undefined {
  const latest = watchHeartbeats(page);
  return () => latest().windowFocused;
}

/** How many heartbeats the app has sent, to wait for the one a change triggers. */
export function watchHeartbeatCount(page: Page): () => number {
  const latest = watchHeartbeats(page);
  return () => latest().count;
}

/** A server-only plugin whose `notify` RPC returns the `notifications.send` result unchanged. */
export async function writeNotifyPlugin(pluginId: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-notify-plugin-"));
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: pluginId, requirements: pluginRequirements }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginNotificationSendInput, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const notify = defineRpc({ name: "notify", input: z.unknown(), output: z.unknown() });

export default function contribute(server: PluginServerContext) {
  server.handle(notify, async (input) => {
    return await server.notifications.send(input as PluginNotificationSendInput);
  });
  return () => undefined;
}
`,
  );
  return { directory, cleanup: () => rm(directory, { recursive: true, force: true }) };
}
