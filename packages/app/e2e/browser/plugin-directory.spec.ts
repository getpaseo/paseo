import { expect } from "../support/fixtures";
import {
  browseListingImages,
  stepThroughOpenListingImages,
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

test("shows a sponsor button for every funding platform", async ({ page, directoryHost }) => {
  await openDirectory(page, directoryHost);
  await openListingPage(page);

  const singleGithub = page.getByTestId("funding-button-github");
  await expect(singleGithub).toContainText("Sponsor on GitHub");

  await page.getByTestId("plugin-related-acme/pr-radar").click();
  const platforms = [
    ["github", "Sponsor on GitHub"],
    ["kofi", "Support on Ko-fi"],
    ["buymeacoffee", "Buy Me a Coffee"],
    ["opencollective", "Sponsor on Open Collective"],
    ["patreon", "Support on Patreon"],
    ["polar", "Sponsor on Polar"],
    ["liberapay", "Donate on Liberapay"],
    ["paypal", "Donate via PayPal"],
    ["custom", "Sponsor"],
  ] as const;

  for (const [platform, label] of platforms) {
    const btn = page.getByTestId(`funding-button-${platform}`).filter({ visible: true });
    await expect(btn).toBeVisible();
    await expect(btn).toContainText(label);
  }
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

for (const width of [1280, 390]) {
  test(`reaches every listing image with the arrows at ${width}px`, async ({
    page,
    directoryHost,
  }) => {
    await page.setViewportSize({ width: 1280, height: 960 });
    await openDirectory(page, directoryHost);
    await openListingPage(page);
    await page.setViewportSize({ width, height: 960 });

    await browseListingImages(page);
    await stepThroughOpenListingImages(page);
  });
}
