import { expect, test, type Page } from "./fixtures";
import { startWebsiteDuringGitHubOutage } from "./github-outage";

const LATEST_RELEASE = "https://github.com/getpaseo/paseo/releases/latest";

function downloadLink(page: Page, name: string) {
  return page.getByRole("main").getByRole("link", { name, exact: true });
}

test("visitors can still browse and download while GitHub refuses requests", async ({ page }) => {
  const website = await startWebsiteDuringGitHubOutage();
  try {
    await test.step("the download page sends every file to GitHub's latest release", async () => {
      const response = await page.goto(`${website.origin}/download`);

      expect(response?.status()).toBe(200);
      for (const name of ["Apple Silicon", "Intel", "Download", "AppImage", "DEB", "RPM", "APK"]) {
        await expect(downloadLink(page, name)).toHaveAttribute("href", LATEST_RELEASE);
      }
    });

    await test.step("other pages render too", async () => {
      const response = await page.goto(`${website.origin}/agents`);

      expect(response?.status()).toBe(200);
      await expect(page.getByRole("heading", { level: 1, name: "Supported agents" })).toBeVisible();
    });
  } finally {
    await website.stop();
  }
});
