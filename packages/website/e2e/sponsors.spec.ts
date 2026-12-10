import {
  SPONSORS,
  SPONSOR_CONTACT_HREF,
  SPONSOR_TIERS,
  openSpotCount,
  sponsorHref,
  sponsorsInTier,
  type Sponsor,
  type SponsorSurface,
  type SponsorTier,
} from "../src/data/sponsors";
import { expect, test, type Locator, type Page } from "./fixtures";

const GOLD = sponsorsInTier("gold");
const STANDARD = sponsorsInTier("standard");

function sponsorsBand(page: Page): Locator {
  return page.getByRole("region", { name: "Sponsors", exact: true });
}

function goldRail(page: Page): Locator {
  return page.getByRole("group", { name: "Gold sponsors", exact: true });
}

function tierCard(page: Page, tier: SponsorTier): Locator {
  return page.locator(`article#${SPONSOR_TIERS[tier].anchor}`);
}

function spotsOpen(tier: SponsorTier): string {
  return `${openSpotCount(tier)} of ${SPONSOR_TIERS[tier].spots} spots open`;
}

async function expectSponsorLinks(
  block: Locator,
  sponsors: ReadonlyArray<Sponsor>,
  surface: SponsorSurface,
) {
  for (const sponsor of sponsors) {
    await expect(block.getByRole("link", { name: sponsor.name })).toHaveAttribute(
      "href",
      sponsorHref(sponsor, "website", surface),
    );
    await expect(block.getByText(sponsor.description, { exact: true })).toBeVisible();
  }
}

async function expectInvitation(block: Locator, name: string, href: string) {
  await expect(block.getByRole("link", { name })).toHaveAttribute("href", href);
}

async function expectGoldRail(rail: Locator, surface: SponsorSurface) {
  await expectSponsorLinks(rail, GOLD, surface);
  await expectInvitation(rail, "Become a Gold sponsor", "/sponsor#gold");
}

test("the homepage shows the Gold band above the sponsors' strip", async ({ page }) => {
  await page.goto("/");

  const gold = page.getByRole("region", { name: "Gold sponsors", exact: true });
  await expectSponsorLinks(gold, GOLD, "home");
  await expectInvitation(gold, "Become a Gold sponsor", "/sponsor#gold");

  const strip = sponsorsBand(page);
  await expectSponsorLinks(strip, STANDARD, "home");
  await expectInvitation(strip, "Become a sponsor", "/sponsor#spot");
  await expect(strip.getByText(spotsOpen("standard"))).toBeVisible();
});

for (const { path, surface } of [
  { path: "/changelog", surface: "footer" },
  { path: "/sponsor", surface: "sponsor-page" },
] as const) {
  test(`${path} lists every sponsor above the footer`, async ({ page }) => {
    await page.goto(path);

    const band = sponsorsBand(page);
    await expectSponsorLinks(band, SPONSORS, surface);
    await expectInvitation(band, "Become a sponsor", "/sponsor#spot");
  });
}

test("the docs footer lists the sponsors in one row, Gold sponsors in the rail", async ({
  page,
}) => {
  await page.goto("/docs/connectivity");

  const footer = sponsorsBand(page);
  await expectSponsorLinks(footer, STANDARD, "docs-footer");
  await expectInvitation(footer, "Become a sponsor", "/sponsor#spot");
  for (const sponsor of GOLD) {
    await expect(footer.getByRole("link", { name: sponsor.name })).toHaveCount(0);
  }

  const logos = footer.getByRole("img");
  await expect(logos).toHaveCount(STANDARD.length);
  const tops = await logos.evaluateAll((images) =>
    images.map((image) => Math.round(image.getBoundingClientRect().top)),
  );
  expect(new Set(tops).size).toBe(1);

  await expectGoldRail(goldRail(page), "docs-toc");
});

test("below the rail's breakpoint the docs footer shows the Gold sponsors first", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto("/docs/connectivity");

  const gold = goldRail(page);
  await expectGoldRail(gold, "docs-footer");
  const standard = sponsorsBand(page);
  await expectSponsorLinks(standard, STANDARD, "docs-footer");

  const goldBottom = await gold.evaluate((el) => el.getBoundingClientRect().bottom);
  const standardTop = await standard.evaluate((el) => el.getBoundingClientRect().top);
  expect(goldBottom).toBeLessThanOrEqual(standardTop);
  await expect(page.getByRole("navigation", { name: "On this page" })).toBeHidden();
});

test("a long docs outline scrolls above the Gold sponsors", async ({ page }) => {
  await page.goto("/docs/plugins/hooks");

  const rail = goldRail(page);
  await expectGoldRail(rail, "docs-toc");
  await expect(rail).toBeInViewport({ ratio: 1 });

  const outline = page.getByRole("navigation", { name: "On this page" });
  const lastHeading = outline.getByRole("link").last();
  await expect(lastHeading).not.toBeInViewport();
  await lastHeading.scrollIntoViewIfNeeded();
  await expect(lastHeading).toBeInViewport();
  await expect(rail).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("the changelog keeps the Gold sponsors beside the releases", async ({ page }) => {
  await page.goto("/changelog");

  const rail = goldRail(page);
  await expectGoldRail(rail, "changelog-rail");
  await expect(rail).toBeInViewport({ ratio: 1 });

  await page.getByRole("article").nth(2).scrollIntoViewIfNeeded();
  await expect(page.getByRole("heading", { name: "Changelog", level: 1 })).not.toBeInViewport();
  await expect(rail).toBeInViewport({ ratio: 1 });
});

test("a phone reads the changelog without the Gold rail", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/changelog");

  await expect(goldRail(page)).toBeHidden();
  await expect(page.getByRole("heading", { name: "Changelog", level: 1 })).toBeInViewport();
});

for (const tier of ["standard", "gold"] as const) {
  test(`/sponsor#${SPONSOR_TIERS[tier].anchor} opens on the ${tier} tier and its checkout`, async ({
    page,
  }) => {
    const plan = SPONSOR_TIERS[tier];
    await page.goto(`/sponsor#${plan.anchor}`);

    const card = tierCard(page, tier);
    await expect(card).toBeInViewport();
    await expect(card.getByText(plan.price, { exact: true })).toBeVisible();
    await expect(card.getByText(spotsOpen(tier))).toBeVisible();
    await expect(
      card.getByRole("link", {
        name: tier === "gold" ? "Become a Gold sponsor" : "Become a sponsor",
      }),
    ).toHaveAttribute("href", plan.checkoutUrl);
  });
}

test("/sponsor offers placement only, with no announcements", async ({ page }) => {
  for (const path of ["/sponsor", "/zh-CN/sponsor"]) {
    await page.goto(path);
    const offer = page.locator("section#company");
    await expect(offer.getByRole("heading", { level: 3 })).toHaveCount(2);
    await expect(offer).not.toContainText(/announce|shout-?out|placement only|公告|鸣谢/i);
    await expect(offer).not.toContainText(/\bX\b/);
    await expect(offer.getByRole("link", { name: "mo@paseo.sh" })).toHaveAttribute(
      "href",
      SPONSOR_CONTACT_HREF,
    );
  }
});
