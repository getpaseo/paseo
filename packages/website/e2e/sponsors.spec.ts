import { SPONSORS, sponsorHref, type SponsorSurface } from "../src/data/sponsors";
import { expect, test, type Locator } from "./fixtures";

const PAGES: ReadonlyArray<{ path: string; surface: SponsorSurface }> = [
  { path: "/", surface: "home" },
  { path: "/docs/connectivity", surface: "docs-footer" },
  { path: "/changelog", surface: "footer" },
  { path: "/sponsor", surface: "sponsor-page" },
];

async function expectSponsorLinks(block: Locator, surface: SponsorSurface) {
  for (const sponsor of SPONSORS) {
    await expect(block.getByRole("link", { name: sponsor.name })).toHaveAttribute(
      "href",
      sponsorHref(sponsor, "website", surface),
    );
  }
  await expect(block.getByRole("link", { name: "Become a sponsor" })).toHaveAttribute(
    "href",
    "/sponsor#spot",
  );
}

for (const { path, surface } of PAGES) {
  test(`${path} shows the sponsors and invites the next one`, async ({ page }) => {
    await page.goto(path);

    const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
    await expectSponsorLinks(sponsors, surface);
    for (const sponsor of SPONSORS) {
      await expect(sponsors.getByText(sponsor.description, { exact: true })).toBeVisible();
    }
  });
}

test("the docs sponsors sit in one row", async ({ page }) => {
  await page.goto("/docs/connectivity");

  const logos = page.getByRole("region", { name: "Sponsors", exact: true }).getByRole("img");
  await expect(logos).toHaveCount(SPONSORS.length);
  const tops = await logos.evaluateAll((images) =>
    images.map((image) => Math.round(image.getBoundingClientRect().top)),
  );
  expect(new Set(tops).size).toBe(1);
});

test("a long docs outline scrolls above the sponsors", async ({ page }) => {
  await page.goto("/docs/plugins/hooks");

  const rail = page.getByRole("group", { name: "Sponsors", exact: true });
  await expectSponsorLinks(rail, "docs-toc");
  await expect(rail).toBeInViewport({ ratio: 1 });

  const outline = page.getByRole("navigation", { name: "On this page" });
  const lastHeading = outline.getByRole("link").last();
  await expect(lastHeading).not.toBeInViewport();
  await lastHeading.scrollIntoViewIfNeeded();
  await expect(lastHeading).toBeInViewport();
  await expect(rail).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});
