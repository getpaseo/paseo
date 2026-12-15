import { createHostClient } from "@getpaseo/client/node";
import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  expandConnectedClientRow,
  expectConnectedClientRow,
  openDevicesPage,
} from "../support/helpers/pair-device";

test("names a connected device, shows the name it reports, and resets it", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon("device-names");
  const phone = createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: "cid_e2e_named_phone",
    clientType: "mobile",
    appVersion: "0.21.5",
    clientInfo: { name: "Test Phone", platform: "ios" },
    sessionPermissions: ["daemon.read", "workspace.read"],
    reconnect: { enabled: false },
  });
  try {
    await openDevicesPage(page, daemon);
    await phone.connect();
    await expectConnectedClientRow(page, "Test Phone", "Read-only");
    await expandConnectedClientRow(page, "Test Phone");

    const card = page.getByTestId("devices-connected-clients-card");
    // Only the expanded phone row shows its name actions.
    const renameButton = card.getByRole("button", { name: "Rename", exact: true });

    await test.step("renames the device from its row", async () => {
      await renameButton.click();
      const modal = page.getByTestId("devices-rename-modal");
      await expect(modal.getByText("Rename device", { exact: true })).toBeVisible();
      const input = page.getByTestId("devices-rename-modal-input");
      await expect(input).toHaveValue("Test Phone");
      await input.fill("Work phone");
      await page.getByTestId("devices-rename-modal-submit").click();
      await expect(page.getByTestId("devices-rename-modal-input")).toHaveCount(0);
    });

    await test.step("shows the new name and the name the device reports", async () => {
      await expect(card.getByRole("button", { name: "Work phone", exact: true })).toBeVisible();
      await expect(card.getByText("Reports itself as Test Phone", { exact: true })).toBeVisible();
    });

    await test.step("resets to the reported name", async () => {
      await card.getByRole("button", { name: "Reset", exact: true }).click();
      await expect(card.getByRole("button", { name: "Test Phone", exact: true })).toBeVisible();
      await expect(card.getByText("Reports itself as Test Phone", { exact: true })).toHaveCount(0);
    });
  } finally {
    await phone.close();
    await daemon.close();
  }
});
