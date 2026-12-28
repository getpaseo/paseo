import { expect, type Page } from "@playwright/test";
import { readAccessList, type IsolatedHostDaemon } from "./isolated-host-daemon";

const LEAVE_HINT = "Signs this device out and removes this host";

function dangerZone(page: Page) {
  return page.getByTestId("host-page-remove-host-card");
}

function confirmation(page: Page) {
  return page.getByTestId("remove-host-confirm-modal");
}

export async function expectLeaveHostOffered(page: Page): Promise<void> {
  const card = dangerZone(page);
  await expect(card.getByRole("button", { name: "Leave host", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // The row title and the button.
  await expect(card.getByText("Leave host", { exact: true })).toHaveCount(2);
  await expect(card.getByText(LEAVE_HINT, { exact: true })).toBeVisible();
}

export async function expectRemoveHostOffered(page: Page): Promise<void> {
  const card = dangerZone(page);
  await expect(card.getByText("Remove host", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(card.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
}

export async function expectLeaveConfirmation(page: Page): Promise<void> {
  const dialog = confirmation(page);
  // The dialog title and the destructive button.
  await expect(dialog.getByText("Leave host", { exact: true })).toHaveCount(2);
  await expect(
    dialog.getByText(/Signs this device out and removes it from your host list/),
  ).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Leave host", exact: true })).toBeVisible();
}

export async function askToLeaveHost(page: Page): Promise<void> {
  await dangerZone(page).getByRole("button", { name: "Leave host", exact: true }).click();
  await expectLeaveConfirmation(page);
}

/** Presses the dialog's destructive button, which has to read `label`. */
export async function confirmHostRemoval(
  page: Page,
  label: "Leave host" | "Remove",
): Promise<void> {
  await confirmation(page).getByRole("button", { name: label, exact: true }).click();
}

export async function expectRemoveConfirmation(page: Page): Promise<void> {
  const dialog = confirmation(page);
  await expect(dialog.getByText("Remove host", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Remove", exact: true })).toBeVisible();
}

export async function cancelHostRemoval(page: Page): Promise<void> {
  await confirmation(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(confirmation(page)).toHaveCount(0);
}

/** Waits for the page to know the connection is gone, which an open dialog does not show. */
export async function expectHostConnectionLost(page: Page): Promise<void> {
  await expect(page.getByTestId("host-connection-error")).toBeVisible({ timeout: 30_000 });
}

/**
 * Marks the document if "Remove host" is put on the page from now on, however briefly. Removal
 * drops the connection while the dialog is up, which is too short a moment to assert against.
 */
export async function recordRemoveHostWording(page: Page): Promise<void> {
  await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.body.textContent?.includes("Remove host")) {
        document.documentElement.dataset.removeHostShown = "true";
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
}

export async function expectRemoveHostNeverShown(page: Page): Promise<void> {
  await expect(page.locator("html")).not.toHaveAttribute("data-remove-host-shown");
}

/** The devices still signed in to an account, as `paseo access ls` reports them. */
export async function listAccountDevices(
  daemon: IsolatedHostDaemon,
  account: string,
): Promise<{ id: string }[]> {
  const view = await readAccessList(daemon);
  const found = view.accounts.find((entry) => entry.label === account);
  if (!found) throw new Error(`Host has no account named ${account}`);
  return found.devices;
}
