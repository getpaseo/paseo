import { expect, type Page, test, waitForHydration } from "./fixtures";

const NATIVE_MAC = /Paseo-GPUI-NATIVE-EXPERIMENTAL-macOS-arm64-0\.15\.1-nightly\.20260101\.1\.dmg$/;
const NATIVE_LINUX =
  /Paseo-GPUI-NATIVE-EXPERIMENTAL-Linux-x64-0\.15\.1-nightly\.20260101\.1\.tar\.gz$/;

function nativeDesktop(page: Page) {
  const section = page.getByRole("group").filter({
    has: page.getByRole("heading", { name: "Native Desktop (Experimental)" }),
  });
  return {
    header: section.getByRole("heading", { name: "Native Desktop (Experimental)" }),
    mac: section.getByRole("link", { name: "Apple Silicon" }),
    linux: section.getByRole("link", { name: "x64 tar.gz" }),
  };
}

for (const { channel, path, nightlyIsCurrent } of [
  { channel: "Stable", path: "/download", nightlyIsCurrent: 0 },
  { channel: "Nightly", path: "/download?channel=nightly", nightlyIsCurrent: 1 },
]) {
  test(`the ${channel} page opens the native desktop downloads on request`, async ({ page }) => {
    await page.goto(path);
    await waitForHydration(page);
    // A page without a Nightly falls back to Stable, so confirm which channel this is.
    await expect(page.locator('a[aria-current="page"]', { hasText: /^Nightly$/ })).toHaveCount(
      nightlyIsCurrent,
    );
    const native = nativeDesktop(page);
    await expect(native.header).toBeVisible();
    await expect(native.mac).toBeHidden();

    await native.header.click();
    await expect(native.mac).toHaveAttribute("href", hrefFor(NATIVE_MAC));
    await expect(native.linux).toHaveAttribute("href", hrefFor(NATIVE_LINUX));

    await native.header.click();
    await expect(native.mac).toBeHidden();
  });
}

test("a shared #native link arrives at the open section", async ({ page }) => {
  await page.goto("/download#native");
  const native = nativeDesktop(page);

  await expect(native.mac).toBeVisible();
  await expect(native.header).toBeInViewport();
});

/** Download links go through the thanks page, which carries the release file in its query. */
function hrefFor(file: RegExp) {
  return new RegExp(`^/download/thanks\\?file=.*${file.source}`);
}
