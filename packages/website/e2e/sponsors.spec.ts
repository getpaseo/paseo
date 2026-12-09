import {
  SPONSORS,
  SPONSOR_INQUIRY_HREF,
  openSpotCount,
  sponsorHref,
  type SponsorSurface,
} from "../src/data/sponsors";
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
  const becomeSponsorLink = block.getByRole("link", { name: "Become a sponsor" });
  if (openSpotCount() > 0) {
    await expect(becomeSponsorLink).toHaveAttribute("href", "/sponsor#spot");
  } else {
    await expect(becomeSponsorLink).toHaveCount(0);
  }
}

for (const { path, surface } of PAGES) {
  test(`${path} shows the sponsors`, async ({ page }) => {
    await page.goto(path);

    const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
    await expectSponsorLinks(sponsors, surface);
    for (const sponsor of SPONSORS) {
      await expect(sponsors.getByText(sponsor.description, { exact: true })).toBeVisible();
    }
  });
}

test("the homepage sponsor band balances 3 sponsors across 3 columns with no empty cell", async ({
  page,
}) => {
  await page.goto("/");

  const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
  await expect(sponsors.getByRole("link", { name: "Sponsor Paseo", exact: true })).toHaveAttribute(
    "href",
    "/sponsor",
  );
  const grid = sponsors.locator("> div").nth(1);
  await expect(grid.locator("> a")).toHaveCount(SPONSORS.length);
  const tops = await grid
    .locator("> a")
    .evaluateAll((cells) => cells.map((cell) => Math.round(cell.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
});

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

for (const { locale, path, heading, badge, ctaLabel, waitlistText, stats } of [
  {
    locale: "English",
    path: "/sponsor",
    heading: "Sponsor as a company",
    badge: "All spots filled",
    ctaLabel: "Email mo@paseo.sh",
    waitlistText: "All current spots are filled. Reach out to join the waitlist when spots reopen.",
    stats: [
      "over 100,000 visitors a month",
      "around 50,000 visitors a month",
      "around 3,000 members",
    ],
  },
  {
    locale: "Simplified Chinese",
    path: "/zh-CN/sponsor",
    heading: "以公司身份赞助",
    badge: "名额已满",
    ctaLabel: "发邮件至 mo@paseo.sh",
    waitlistText: "当前名额已满。欢迎联系加入候补名单，名额重新开放时会通知你。",
    stats: ["每月超过 100,000 名访客", "每月约 50,000 名访客", "约 3,000 名成员"],
  },
]) {
  test(`${locale} /sponsor#spot shows spots full, no $500 or Stripe checkout, mailto CTA, and updated stats`, async ({
    page,
  }) => {
    await page.goto(`${path}#spot`);

    const section = page.locator("#spot");
    await expect(section.getByRole("heading", { name: heading, level: 2 })).toBeVisible();
    await expect(section.getByText(badge, { exact: true })).toBeVisible();

    await expect(page.locator("body")).not.toContainText("$500");
    await expect(page.locator('a[href*="buy.stripe.com"]')).toHaveCount(0);

    const cta = section.getByRole("link", { name: ctaLabel });
    await expect(cta).toBeVisible();
    await expect(cta).toHaveAttribute("href", SPONSOR_INQUIRY_HREF);
    await expect(section.getByText(waitlistText, { exact: true })).toBeVisible();

    for (const stat of stats) {
      await expect(section.getByText(stat)).toBeVisible();
    }
  });
}
