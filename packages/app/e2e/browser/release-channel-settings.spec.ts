import { expect, test } from "../support/fixtures";
import {
  chooseReleaseChannel,
  nightlyQuestions,
  openDesktopUpdateSettings,
  releaseChannelRow,
  storedReleaseChannel,
} from "../support/helpers/release-channel";

const NIGHTLY_WARNING =
  "A new Nightly is built from main on days it changes. Things may break. Choose Stable if you rely on Paseo for everyday work.";

test("choosing Nightly warns first, then links to issues and changes", async ({ page }) => {
  await openDesktopUpdateSettings(page);
  await expect(releaseChannelRow(page).getByRole("link")).toHaveCount(0);

  await chooseReleaseChannel(page, "Nightly");

  expect(await nightlyQuestions(page)).toEqual([NIGHTLY_WARNING]);
  await expect.poll(() => storedReleaseChannel(page)).toBe("nightly");
  await expect(releaseChannelRow(page)).toContainText(
    "Built from main on days it changes. Things may break.",
  );
  await expect(
    releaseChannelRow(page).getByRole("link", { name: "Report an issue" }),
  ).toBeVisible();
  await expect(releaseChannelRow(page).getByRole("link", { name: "View changes" })).toBeVisible();

  await chooseReleaseChannel(page, "Stable");

  expect(await nightlyQuestions(page)).toHaveLength(1);
  await expect.poll(() => storedReleaseChannel(page)).toBe("stable");
  await expect(releaseChannelRow(page).getByRole("link")).toHaveCount(0);
});

test("declining the Nightly warning stays on Stable", async ({ page }) => {
  await openDesktopUpdateSettings(page, { confirmNightly: false });

  await chooseReleaseChannel(page, "Nightly");

  expect(await nightlyQuestions(page)).toEqual([NIGHTLY_WARNING]);
  expect(await storedReleaseChannel(page)).toBe("stable");
  await expect(releaseChannelRow(page).getByRole("link")).toHaveCount(0);
});

test("a stored Beta preference shows as Stable", async ({ page }) => {
  await openDesktopUpdateSettings(page, { releaseChannel: "beta" });

  await expect(
    releaseChannelRow(page).getByRole("button", { name: "Stable", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
});
