import { expect } from "../support/fixtures";
import {
  test,
  expectStillBrowsing,
  goBackToListing,
  installFromPage,
  installListingFromRow,
  openDirectory,
  openFromInstalledTab,
  openListingInNarrowWindow,
  openListingPage,
  openRelatedPlugin,
  uninstallFromPage,
  verifyLocalizedMediaInDirectory,
} from "../support/helpers/plugin-directory";
import {
  expectMenuItems,
  openPluginRowMenu,
  selectInstalledTab,
} from "../support/helpers/plugin-gallery";

test("installs a listed plugin from Browse and uninstalls it from either of its pages", async ({
  page,
  directoryHost,
}) => {
  await openDirectory(page, directoryHost);
  await installListingFromRow(page);
  await expectStillBrowsing(page);
  await openListingPage(page);
  await uninstallFromPage(page);
  await installFromPage(page);
  await openFromInstalledTab(page);
  await uninstallFromPage(page);
});

test("an installed plugin's row offers what its page's menu does, after Disable", async ({
  page,
  directoryHost,
}) => {
  await openDirectory(page, directoryHost);
  await installListingFromRow(page);
  await selectInstalledTab(page);
  await openPluginRowMenu(page, "directory-example");
  await expectMenuItems(page, [
    "Disable",
    "Logs",
    "Reload",
    /^Mark required/,
    "Block on this device",
    "Repository",
    "Report a bug",
    "Documentation",
    "Changelog",
    "Uninstall",
  ]);

  await test.step("a window shorter than the menu scrolls it to the last item", async () => {
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 844, height: 300 });
    await openPluginRowMenu(page, "directory-example");
    const last = page.getByRole("menuitem", { name: "Uninstall", exact: true });
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 1 });
  });
});

test("shows scorecard progressive disclosure, updates, custom links, and related plugins", async ({
  page,
  directoryHost,
}) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  await openDirectory(page, directoryHost);
  await openListingPage(page);

  await expect(page.getByText("Related plugins", { exact: true })).toBeVisible();
  await expect(page.getByTestId("plugin-related-acme/pr-radar")).toBeVisible();
  // The tab counts every published version, not only the one in the index.
  await expect(page.getByTestId("plugin-page-tab-updates")).toHaveText("Updates · 3");
  await expect(page.getByTestId("funding-button-github")).toContainText("Sponsor on GitHub");
  await expect(page.getByTestId("funding-button-kofi")).toContainText("Support on Ko-fi");

  // Open Scorecard tab and expand a capability row.
  await page.getByTestId("plugin-page-tab-scorecard").click();
  await expect(page.getByText("This plugin is actively maintained.")).toBeVisible();
  const panelRow = page.getByRole("button", { name: /Workspace panel/ });
  await panelRow.click();
  await expect(page.getByText(/index\.client\.ts/)).toBeVisible();

  // Open Updates tab and custom actions menu.
  await page.getByTestId("plugin-page-tab-updates").click();
  await expect(page.getByText("v1.2.0", { exact: true })).toBeVisible();
  await expect(page.getByText("c81a4f2", { exact: true })).toBeVisible();
  await page.getByTestId("plugin-actions-acme/directory-example").click();
  await expect(page.getByText("Documentation", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  // Verify compact mobile layout on the same listing page.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("plugin-page-tab-scorecard").click();
  await expect(page.getByText("This plugin is actively maintained.")).toBeVisible();
});

test("prefetches a related plugin, returns with Back, and stacks the page in a narrow window", async ({
  page,
  directoryHost,
}) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  await openDirectory(page, directoryHost);
  await openListingPage(page);

  await openRelatedPlugin(page, directoryHost);
  await goBackToListing(page);
  await openListingInNarrowWindow(page);
});

test("shows localized featured card and detail screenshots when the app language changes", async ({
  page,
  directoryHost,
}) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  await verifyLocalizedMediaInDirectory(page, directoryHost);
});
