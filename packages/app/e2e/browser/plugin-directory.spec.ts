import path from "node:path";
import { expect } from "../support/fixtures";
import {
  test,
  expectInstantPrefetchedRelatedOpen,
  expectStableDesktopBackToListing,
  expectStableUncachedListingOpen,
  expectStackedFirstFrameOnNarrowDesktop,
  expectStillBrowsing,
  installFromPage,
  installListingFromRow,
  openDirectory,
  openFromInstalledTab,
  openListingPage,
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
  const captureDir = process.env.PASEO_CAPTURE_DIR;
  if (captureDir) {
    await page.emulateMedia({ colorScheme: "dark" });
  }
  await page.setViewportSize({ width: 1280, height: 960 });
  await openDirectory(page, directoryHost);
  await openListingPage(page);

  await expect(page.getByText("Related plugins", { exact: true })).toBeVisible();
  await expect(page.getByTestId("plugin-related-acme/pr-radar")).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-desktop-overview.png") });
  }

  // Open Scorecard tab and expand a capability row.
  await page.getByTestId("plugin-page-tab-scorecard").click();
  await expect(page.getByText("This plugin is actively maintained.")).toBeVisible();
  const panelRow = page.getByRole("button", { name: /Workspace panel/ });
  await panelRow.click();
  await expect(page.getByText(/index\.client\.ts/)).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-desktop-scorecard.png") });
  }

  // Open Updates tab and custom actions menu.
  await page.getByTestId("plugin-page-tab-updates").click();
  await expect(page.getByText("v1.2.0", { exact: true })).toBeVisible();
  await expect(page.getByText("c81a4f2", { exact: true })).toBeVisible();
  await page.getByTestId("plugin-actions-acme/directory-example").click();
  await expect(page.getByText("Documentation", { exact: true })).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-desktop-updates.png") });
  }
  await page.keyboard.press("Escape");

  // Verify compact mobile layout on the same listing page.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("plugin-page-tab-scorecard").click();
  await expect(page.getByText("This plugin is actively maintained.")).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-mobile-scorecard.png") });
  }
});

test("renders branded sponsor buttons for single and stacked platforms in light and dark themes", async ({
  page,
  directoryHost,
}) => {
  const captureDir = process.env.PASEO_CAPTURE_DIR;
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openDirectory(page, directoryHost);
  await openListingPage(page);

  const singleGithub = page.getByTestId("funding-button-github");
  await expect(singleGithub).toBeVisible();
  await expect(singleGithub).toContainText("Sponsor on GitHub");
  await expect(singleGithub).toHaveCSS("background-color", "rgba(219, 97, 162, 0.1)");
  await expect(singleGithub).toHaveCSS("border-top-color", "rgba(219, 97, 162, 0.32)");
  await expect(singleGithub.locator("svg")).toHaveAttribute("fill", "#ea7bb3");

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-single-dark.png") });
  }

  await page.emulateMedia({ colorScheme: "light" });
  await expect(singleGithub).toBeVisible();
  await expect(singleGithub).toHaveCSS("background-color", "rgba(191, 57, 137, 0.08)");
  await expect(singleGithub).toHaveCSS("border-top-color", "rgba(191, 57, 137, 0.3)");
  await expect(singleGithub.locator("svg")).toHaveAttribute("fill", "#bf3989");
  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-single-light.png") });
  }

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
  const stackedKofi = page.getByTestId("funding-button-kofi").filter({ visible: true });
  await expect(stackedKofi).toHaveCSS("background-color", "rgba(217, 67, 64, 0.08)");
  await expect(stackedKofi.locator("svg")).toHaveAttribute("fill", "#d94340");
  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-stacked-light.png") });
  }

  await page.emulateMedia({ colorScheme: "dark" });
  for (const [platform] of platforms) {
    await expect(
      page.getByTestId(`funding-button-${platform}`).filter({ visible: true }),
    ).toBeVisible();
  }
  await expect(stackedKofi).toHaveCSS("background-color", "rgba(255, 94, 91, 0.1)");
  await expect(stackedKofi.locator("svg")).toHaveAttribute("fill", "#ff7a78");
  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-stacked-dark.png") });
  }
});

test("opens plugin pages without empty markdown collapse, stacked back flash, or layout shift", async ({
  page,
  directoryHost,
}) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  directoryHost.setDetailDelayMs(250);
  await openDirectory(page, directoryHost);

  await expectStableUncachedListingOpen(page);
  await expectInstantPrefetchedRelatedOpen(page, directoryHost);
  await expectStableDesktopBackToListing(page);
  await expectStackedFirstFrameOnNarrowDesktop(page);
});

test("shows localized featured card and detail screenshots when the app language changes", async ({
  page,
  directoryHost,
}) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  await verifyLocalizedMediaInDirectory(page, directoryHost);
});
