import { expect, test } from "../support/fixtures";
import {
  GOOD_CODE,
  openClaudeProviderDetail,
  openLoginSheet,
  startFakeClaudeHost,
  submitCode,
} from "../support/helpers/provider-login";

test.skip(process.platform === "win32", "The fake claude is a POSIX script");

test("logs Claude in on the host from Settings with the pasted code", async ({
  page,
}, testInfo) => {
  const host = await startFakeClaudeHost();
  try {
    await openClaudeProviderDetail(page, host.daemon);
    const sheet = await openLoginSheet(page);
    await page.screenshot({ path: testInfo.outputPath("provider-login-idle.png") });

    await test.step("a wrong code shows the host's error and offers another try", async () => {
      await submitCode(page, "wrong-code");
      await expect(sheet.getByTestId("provider-login-failed")).toBeVisible();
      await expect(sheet.getByTestId("provider-login-failed")).toContainText("Invalid code");
      await expect(sheet.getByTestId("provider-login-failed")).not.toContainText("wrong-code");
      await expect(sheet.getByTestId("provider-login-failed")).not.toContainText("https://");
      await page.screenshot({ path: testInfo.outputPath("provider-login-error.png") });
    });

    await test.step("Try again starts a new login and the right code logs in", async () => {
      await sheet.getByTestId("provider-login-retry").click();
      await expect(sheet.getByTestId("provider-login-url")).toBeVisible();
      await submitCode(page, GOOD_CODE);
      await expect(sheet.getByTestId("provider-login-succeeded")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("provider-login-success.png") });
    });

    await sheet.getByTestId("provider-login-done").click();
    await expect(sheet).toHaveCount(0);
  } finally {
    await host.close();
  }
});
