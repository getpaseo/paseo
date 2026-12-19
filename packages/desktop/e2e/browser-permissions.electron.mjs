import { expect } from "@playwright/test";

export async function runBrowserPermissionsRegression({
  page,
  call,
  serverId,
  targetUrl,
  browserWorkspaceId,
}) {
  await page.getByTestId(`sidebar-workspace-row-${serverId}:${browserWorkspaceId}`).click();
  await page
    .getByTestId(`workspace-deck-entry-${serverId}:${browserWorkspaceId}`)
    .waitFor({ state: "visible" });

  const created = await call("browser_new_tab", { url: targetUrl });
  const browserId = created.browserId;
  expect(typeof browserId, "browser_new_tab did not return a browserId").toBe("string");

  try {
    await call("browser_wait", { browserId, text: "Bridge target" });

    const evaluated = await call("browser_evaluate", {
      browserId,
      function: `async () => {
        const query = async (name) => {
          try {
            return (await navigator.permissions.query({ name })).state;
          } catch (error) {
            return "error:" + String(error);
          }
        };
        const expectReject = async (fn) => {
          try {
            await fn();
            return "resolved";
          } catch (error) {
            return "rejected:" + (error && error.name ? error.name : String(error));
          }
        };
        const geoPosition = await new Promise((resolve) => {
          navigator.geolocation.getCurrentPosition(
            () => resolve("granted"),
            (error) => resolve("denied:" + error.code),
            { timeout: 3000 },
          );
        });
        return {
          permissions: {
            geolocation: await query("geolocation"),
            microphone: await query("microphone"),
            camera: await query("camera"),
            notifications: await query("notifications"),
            clipboardRead: await query("clipboard-read"),
            clipboardWrite: await query("clipboard-write"),
          },
          geoPosition,
          getUserMediaAudio: await expectReject(() =>
            navigator.mediaDevices.getUserMedia({ audio: true }),
          ),
          getUserMediaVideo: await expectReject(() =>
            navigator.mediaDevices.getUserMedia({ video: true }),
          ),
          getDisplayMedia: await expectReject(() =>
            navigator.mediaDevices.getDisplayMedia({ video: true }),
          ),
          notificationRequest: await Notification.requestPermission(),
          midi: await expectReject(() => navigator.requestMIDIAccess()),
          clipboardRead: await expectReject(() => navigator.clipboard.readText()),
        };
      }`,
    });

    const guestResult = JSON.parse(evaluated.resultJson);
    expect(guestResult.permissions).toEqual({
      geolocation: "denied",
      microphone: "denied",
      camera: "denied",
      notifications: "denied",
      clipboardRead: "denied",
      clipboardWrite: "granted",
    });
    expect(guestResult.geoPosition).toBe("denied:1");
    // Headless runners without capture hardware reject getUserMedia with NotFoundError
    // before prompting; microphone/camera queries above verify permission denial directly.
    expect(["rejected:NotAllowedError", "rejected:NotFoundError"]).toContain(
      guestResult.getUserMediaAudio,
    );
    expect(["rejected:NotAllowedError", "rejected:NotFoundError"]).toContain(
      guestResult.getUserMediaVideo,
    );
    expect(guestResult.getDisplayMedia).toBe("rejected:NotAllowedError");
    expect(guestResult.notificationRequest).toBe("denied");
    expect(guestResult.midi).toBe("rejected:NotAllowedError");
    expect(guestResult.clipboardRead).toBe("rejected:NotAllowedError");

    const appResult = await page.evaluate(async () => {
      const query = async (name) => (await navigator.permissions.query({ name })).state;
      return {
        permissions: {
          microphone: await query("microphone"),
          notifications: await query("notifications"),
          clipboardRead: await query("clipboard-read"),
          clipboardWrite: await query("clipboard-write"),
          camera: await query("camera"),
          geolocation: await query("geolocation"),
        },
        notificationRequest: await Notification.requestPermission(),
      };
    });

    expect(appResult.permissions).toEqual({
      microphone: "granted",
      notifications: "granted",
      clipboardRead: "granted",
      clipboardWrite: "granted",
      camera: "denied",
      geolocation: "denied",
    });
    expect(appResult.notificationRequest).toBe("granted");

    return { guestResult, appResult };
  } finally {
    await call("browser_close_tab", { browserId });
  }
}
