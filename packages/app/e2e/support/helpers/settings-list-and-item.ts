import type { Dialog, Locator, Page } from "@playwright/test";
import { buildProviderSettingsRoute, buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { expect } from "../fixtures";
import { gotoAppShell, openSettings } from "./app";
import { expectAppRoute } from "./route-assertions";
import { getServerId } from "./server-id";
import { openSettingsHostSection } from "./settings";

/** Wide enough for the list and the open item side by side. */
export const SPLIT_WINDOW = { width: 1440, height: 900 };
/** A desktop window too narrow for both, so the item replaces the list. */
export const PAGES_WINDOW = { width: 1024, height: 900 };

export async function openProviders(page: Page): Promise<void> {
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsHostSection(page, getServerId(), "providers");
}

/** The screen the user sees; screens retained under it stay in the document. */
function onScreen(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true });
}

/** The provider rows on screen, in list order. */
export function providerRows(page: Page): Locator {
  return onScreen(page, "provider-list").getByRole("button", { name: / provider details$/ });
}

function selectedRows(page: Page): Locator {
  return onScreen(page, "provider-list").locator('[aria-current="true"]');
}

export async function expectProvidersListAlone(page: Page): Promise<void> {
  await expectAppRoute(page, buildSettingsHostSectionRoute(getServerId(), "providers"));
  await expect(onScreen(page, "provider-list")).toBeVisible();
  await expect(onScreen(page, "provider-detail-page")).toHaveCount(0);
  await expect(selectedRows(page)).toHaveCount(0);
}

export async function expectProviderBesideList(
  page: Page,
  provider: { id: string; name: string },
): Promise<void> {
  await expectAppRoute(page, buildProviderSettingsRoute(getServerId(), provider.id));
  await expect(onScreen(page, "provider-detail-title")).toHaveText(provider.name);
  await expect(onScreen(page, "provider-list")).toBeVisible();
  await expect(selectedRows(page)).toHaveCount(1);
  await expect(selectedRows(page)).toHaveAccessibleName(`${provider.name} provider details`);
}

export async function expectProviderPageAlone(
  page: Page,
  provider: { id: string; name: string },
): Promise<void> {
  await expectAppRoute(page, buildProviderSettingsRoute(getServerId(), provider.id));
  await expect(onScreen(page, "provider-detail-title")).toHaveText(provider.name);
  await expect(onScreen(page, "provider-list")).toHaveCount(0);
}

export async function selectSettingsSection(page: Page, section: "providers"): Promise<void> {
  await onScreen(page, `settings-host-section-${section}`).click();
}

/** Add provider in the list's title. The row under the list is a second way in. */
export function providersTitleAction(page: Page): Locator {
  return onScreen(page, "provider-list-add");
}

/** Fails the test if anything asks a question from here on. */
export function expectNoQuestions(page: Page): () => void {
  const asked: string[] = [];
  const onDialog = (dialog: Dialog) => {
    asked.push(dialog.message());
    void dialog.dismiss();
  };
  page.on("dialog", onDialog);
  return () => {
    page.off("dialog", onDialog);
    expect(asked).toEqual([]);
  };
}
