import { expect, type Locator, type Page } from "@playwright/test";
import { buildConnectionOffer, encodeConnectionOffer } from "@getpaseo/protocol/connection-offer";
import { buildNewWorkspaceRoute, buildSettingsSectionRoute } from "@/utils/host-routes";
import {
  cancelHostConfirmation,
  connectToConfirmedHost,
  hostConfirmation,
  reopenPairingLinkWithSavedHosts,
} from "./host-confirmation";
import type { HostInvite } from "./host-access-cli";
import { openSettings } from "./app";
import { expectAppRoute } from "./route-assertions";
import { openClientHostSettings } from "./settings";

/**
 * Watches for `text` showing up, however briefly, in the element with `testId` or anywhere on the
 * page. The returned function stops watching and says whether it did.
 */
export async function watchForText(
  page: Page,
  text: string,
  testId?: string,
): Promise<() => Promise<boolean>> {
  const watch = await page.evaluateHandle(
    (target) => {
      const state = { seen: false, observer: new MutationObserver(() => check()) };
      function check() {
        const root = target.testId
          ? document.querySelector(`[data-testid="${target.testId}"]`)
          : document.body;
        if (root?.textContent?.includes(target.text)) state.seen = true;
      }
      state.observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      check();
      return state;
    },
    { text, testId },
  );
  return async () => {
    const seen = await watch.evaluate((state) => {
      state.observer.disconnect();
      return state.seen;
    });
    await watch.dispose();
    return seen;
  };
}

/** Opens an app invite link the way the browser does when someone taps it in a message. */
export async function openInviteLink(page: Page, invite: HostInvite): Promise<void> {
  await reopenPairingLinkWithSavedHosts(page, `/settings/general${invite.offerFragment}`);
}

/** A link to a host this app has never saved asks before connecting. */
export async function confirmInviteFromLink(page: Page): Promise<void> {
  await expect(
    hostConfirmation(page).getByText("Connect to this host?", { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await connectToConfirmedHost(page);
}

/** Confirms the link and waits for the app to open the joined host. */
export async function joinFromInviteLink(page: Page, host: { serverId: string }): Promise<void> {
  await confirmInviteFromLink(page);
  await expectOpenedHost(page, host);
}

async function expectOpenedHost(page: Page, host: { serverId: string }): Promise<void> {
  await expectAppRoute(page, buildNewWorkspaceRoute({ serverId: host.serverId }), {
    timeout: 30_000,
  });
}

async function expectLoginReplacementQuestion(page: Page): Promise<void> {
  await expect(hostConfirmation(page)).toContainText("replaces your current login", {
    timeout: 30_000,
  });
}

export async function cancelInviteConfirmation(page: Page): Promise<void> {
  await expectLoginReplacementQuestion(page);
  await cancelHostConfirmation(page);
}

export async function confirmLoginReplacement(
  page: Page,
  host: { serverId: string },
): Promise<void> {
  await expectLoginReplacementQuestion(page);
  await connectToConfirmedHost(page);
  await expectOpenedHost(page, host);
}

/** The pairing sheet holds the link and says why it failed; a password would not revive it. */
export async function expectLinkRefused(page: Page, title: string): Promise<void> {
  await expect(page.getByTestId("pair-link-refusal")).toContainText(title, { timeout: 30_000 });
  await expect(page.getByTestId("pair-link-input")).toHaveValue(/#offer=/);
  await expect(page.getByTestId("pair-link-password-input")).toHaveCount(0);
  await page.getByTestId("pair-link-cancel").click();
  await expect(page.getByTestId("pair-link-modal")).toHaveCount(0);
}

/** The pairing sheet holds an opened link for a password host and asks for the password. */
export async function pairWithPasswordFromLink(
  page: Page,
  host: { serverId: string },
  password: string,
): Promise<void> {
  await expect(page.getByTestId("pair-link-input")).toHaveValue(/#offer=/, { timeout: 30_000 });
  await page.getByTestId("pair-link-password-input").fill(password);
  await page.getByTestId("pair-link-submit").click();
  await expect(page.getByTestId("pair-link-modal")).toHaveCount(0, { timeout: 30_000 });
  await expectOpenedHost(page, host);
}

export async function openHostPage(page: Page, host: { serverId: string }): Promise<void> {
  await openSettings(page);
  await openClientHostSettings(page, host.serverId);
}

export async function expectAccountOnHostPage(
  page: Page,
  account: { name: string; role: "Owner" | "Collaborator" },
): Promise<void> {
  const card = page.getByTestId("host-page-account-card");
  await expect(card.getByText(account.name, { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(card.getByText(account.role, { exact: true })).toBeVisible();
}

function refusalSheet(page: Page): Locator {
  return page.getByTestId("host-refusal-sheet");
}

async function expectRefusalTitle(page: Page, title: string): Promise<void> {
  await expect(page.getByTestId("host-refusal-sheet-title")).toHaveText(title, { timeout: 30_000 });
}

/** A revoked key cannot succeed on a retry, so the sheet offers a new invite or removal. */
export async function expectRefusalSheet(page: Page, title: string): Promise<void> {
  await expectRefusalTitle(page, title);
  await expect(refusalSheet(page).getByRole("button", { name: "Remove host" })).toBeVisible();
  await expect(refusalSheet(page).getByRole("button", { name: "Try again" })).toHaveCount(0);
}

export async function expectRefusalSheetWithoutRemoveHost(
  page: Page,
  title: string,
): Promise<void> {
  await expectRefusalTitle(page, title);
  await expect(refusalSheet(page).getByRole("button", { name: "Paste invite link" })).toBeVisible();
  await expect(refusalSheet(page).getByRole("button", { name: "Remove host" })).toHaveCount(0);
}

export async function openPasteLinkFromRefusal(page: Page): Promise<void> {
  await refusalSheet(page).getByRole("button", { name: "Paste invite link" }).click();
  await expect(page.getByTestId("pair-link-modal")).toBeVisible();
}

export async function expectLinkForAnotherHostRejected(page: Page): Promise<void> {
  const offer = buildConnectionOffer({
    serverId: "srv_someone_else",
    daemonPublicKeyB64: "c29tZW9uZUVsc2VzS2V5",
    endpoint: "127.0.0.1:59998",
    useTls: false,
  });
  await page
    .getByTestId("pair-link-input")
    .fill(`https://app.paseo.sh/#offer=${encodeConnectionOffer(offer)}`);
  await page.getByTestId("pair-link-submit").click();
  await expect(page.getByTestId("pair-link-modal")).toContainText(
    /This link is for another host, not .+\./,
  );
  await expect(hostConfirmation(page)).toHaveCount(0);
}

/** A direct link names no host, so only the handshake can tell that it reached another one. */
export async function expectDirectLinkToAnotherHostRejected(
  page: Page,
  link: string,
): Promise<void> {
  await page.getByTestId("pair-link-input").fill(link);
  await page.getByTestId("pair-link-submit").click();
  await expect(page.getByTestId("pair-link-modal")).toContainText(
    /This link is for another host, not .+\./,
    { timeout: 30_000 },
  );
}

export async function submitLinkOnRefusalRecovery(page: Page, invite: HostInvite): Promise<void> {
  await page.getByTestId("pair-link-input").fill(invite.link);
  await page.getByTestId("pair-link-submit").click();
  await expect(page.getByTestId("pair-link-modal")).toHaveCount(0, { timeout: 30_000 });
  await expect(refusalSheet(page)).toHaveCount(0);
}

async function confirmHostRemoval(page: Page, host: { serverId: string }): Promise<void> {
  const confirm = page.getByTestId("remove-host-confirm-modal");
  await expect(confirm).toContainText("saved connections");
  await page.getByTestId("remove-host-confirm").click();
  await expect(confirm).toHaveCount(0, { timeout: 30_000 });
  await expectAppRoute(page, buildSettingsSectionRoute("hosts"));
  await expect(page.getByTestId(`client-host-row-${host.serverId}`)).toHaveCount(0);
}

export async function removeHostFromRefusalSheet(
  page: Page,
  host: { serverId: string },
): Promise<void> {
  await refusalSheet(page).getByRole("button", { name: "Remove host" }).click();
  await confirmHostRemoval(page, host);
  await expect(refusalSheet(page)).toHaveCount(0);
}

export async function expectHostRemovable(page: Page, label: "Leave host"): Promise<void> {
  await expect(page.getByTestId("host-page-remove-host-button")).toHaveText(label);
}

/** The dialog opened from "Leave host" says so until it is gone. */
export async function leaveHostFromHostPage(page: Page, host: { serverId: string }): Promise<void> {
  await expect(page.getByTestId("host-page-remove-host-card")).toContainText(
    "revoke this device's access",
  );
  const saidRemove = await watchForText(page, "Remove host", "remove-host-confirm-modal");
  await page.getByTestId("host-page-remove-host-button").click();
  await confirmHostRemoval(page, host);
  expect(await saidRemove()).toBe(false);
}
