import { expect, type Page } from "@playwright/test";
import type { DaemonWebSocketGate } from "./daemon-websocket-gate";
import { runBuiltCli, type IsolatedHostDaemon } from "./isolated-host-daemon";

const LEAVE_HINT = "Revokes this device's access and removes its saved connections";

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
  await expect(dialog.getByText(/This revokes this device's access/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Leave host", exact: true })).toBeVisible();
}

export async function askToLeaveHost(page: Page): Promise<void> {
  await dangerZone(page).getByRole("button", { name: "Leave host", exact: true }).click();
  await expectLeaveConfirmation(page);
}

/**
 * Confirms, keeping the revoke from reaching the daemon. The app has let go of the connection by
 * then, so this is the moment the host reads as offline while the dialog is still up.
 */
export async function leaveHostWithRevokeHeld(
  page: Page,
  gate: DaemonWebSocketGate,
): Promise<{ release(): void }> {
  const revoke = gate.routeClientRequests(
    (request) => (request.type === "access.credential.revoke.request" ? "hold" : null),
    "Hold the credential revoke",
  );
  await confirmation(page).getByRole("button", { name: "Leave host", exact: true }).click();
  await revoke.waitForHeldRequest();
  return {
    release() {
      revoke.remove();
      revoke.release();
    },
  };
}

/** The devices still signed in to an account, as `paseo access ls` reports them. */
export async function listAccountDevices(
  daemon: IsolatedHostDaemon,
  account: string,
): Promise<{ id: string }[]> {
  const stdout = await runBuiltCli(["access", "ls", "--home", daemon.paseoHome, "--json"]);
  const view = JSON.parse(stdout) as {
    accounts: { label: string; devices: { id: string }[] }[];
  };
  const found = view.accounts.find((entry) => entry.label === account);
  if (!found) throw new Error(`Host has no account named ${account}`);
  return found.devices;
}
