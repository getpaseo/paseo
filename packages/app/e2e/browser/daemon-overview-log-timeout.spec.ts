import { expect, test } from "../support/fixtures";

test("keeps the local daemon status visible while reading logs and retries the log read", async ({
  page,
}, testInfo) => {
  const serverId = process.env.E2E_SERVER_ID;
  if (!serverId) throw new Error("E2E_SERVER_ID is not set");

  await page.addInitScript((id) => {
    sessionStorage.removeItem("e2e:daemon-logs-ready");
    (window as unknown as { paseoDesktop: unknown }).paseoDesktop = {
      platform: "darwin",
      invoke: async (command: string) => {
        switch (command) {
          case "desktop_daemon_status":
            return {
              serverId: id,
              status: "running",
              listen: null,
              hostname: null,
              pid: 4242,
              home: "/fixture/daemon",
              version: null,
              desktopManaged: true,
              ownedByDesktop: true,
              error: null,
            };
          case "get_desktop_settings":
            return { daemon: { manageBuiltInDaemon: true, keepRunningAfterQuit: false } };
          case "desktop_daemon_logs":
            if (!sessionStorage.getItem("e2e:daemon-logs-ready")) return new Promise(() => {});
            return {
              logPath: "/fixture/daemon/daemon.log",
              contents: "Fixture log read recovered.",
            };
          default:
            return null;
        }
      },
      getPendingOpenProject: async () => null,
      events: { on: async () => () => undefined },
    };
  }, serverId);

  await page.goto(`/settings/hosts/${serverId}/daemon`);
  const card = page.getByTestId("host-page-daemon-lifecycle-card");
  await expect(card.getByText(/PID.*4242/i)).toBeVisible({ timeout: 5000 });
  const retry = card.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("status-with-log-retry.png") });
  await page.evaluate(() => sessionStorage.setItem("e2e:daemon-logs-ready", "true"));
  await retry.click();
  await card.getByText("Open logs", { exact: true }).click();
  const dialog = page.getByTestId("managed-daemon-logs-dialog");
  await expect(dialog.getByText("Fixture log read recovered.")).toBeVisible();
  await expect(card.getByText(/PID.*4242/i)).toBeVisible();
});
