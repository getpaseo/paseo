import {
  SPONSORS,
  sponsorHref,
  tierAvailability,
  type Sponsor,
  type SponsorSurface,
  type SponsorTier,
} from "../src/data/sponsors";
import contributors from "./contributors.fixture.json" with { type: "json" };
import { expect, test, type Locator, type Page } from "./fixtures";

const CONTRIBUTORS_URL = "https://github.com/getpaseo/paseo/graphs/contributors";
const GOLD = tierAvailability(SPONSORS, "gold").sponsors;
const STANDARD = tierAvailability(SPONSORS, "standard").sponsors;
const TIERS: ReadonlyArray<SponsorTier> = ["standard", "gold"];
const CONTACT_HREF = "mailto:mo@paseo.sh?subject=Paseo%20sponsorship";
/** What the site publishes for each tier, written out so a change to it fails here. */
const PUBLISHED = {
  standard: {
    path: "/sponsor#spot",
    card: "article#spot",
    price: "$500",
    spots: 8,
    checkoutLabel: "Become a sponsor",
    checkoutUrl: "https://buy.stripe.com/8x24gBczR7LNaokcve2sM00",
  },
  gold: {
    path: "/sponsor#gold",
    card: "article#gold",
    price: "$2,000",
    spots: 3,
    checkoutLabel: "Become a Gold sponsor",
    checkoutUrl: "https://buy.stripe.com/fZu9AV2Zh3vx3ZWbra2sM01",
  },
} as const;

function sponsorsBand(page: Page): Locator {
  return page.getByRole("region", { name: "Sponsors", exact: true });
}

function goldRail(page: Page): Locator {
  return page.getByRole("group", { name: "Gold sponsors", exact: true });
}

function tierCard(page: Page, tier: SponsorTier): Locator {
  return page.locator(PUBLISHED[tier].card);
}

/** What a tier's card offers: checkout while it has spots, an email link once it is sold out. */
function cardOffer(tier: SponsorTier) {
  const { spots, checkoutLabel, checkoutUrl } = PUBLISHED[tier];
  const { openSpots, shouldInvite } = tierAvailability(SPONSORS, tier);
  return shouldInvite
    ? {
        action: checkoutLabel,
        href: checkoutUrl,
        note: `${openSpots} of ${spots} spots open`,
      }
    : {
        action: "All spots filled",
        href: CONTACT_HREF,
        note: "Email me to hear when one opens",
      };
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

async function expectNoSponsorLinks(block: Locator, sponsors: ReadonlyArray<Sponsor>) {
  for (const sponsor of sponsors) {
    await expect(block.getByRole("link", { name: sponsor.name })).toHaveCount(0);
  }
}

/** A block links to a tier's card while the tier has spots, and drops the link once sold out. */
async function expectInvitation(block: Locator, tier: SponsorTier) {
  const { path, checkoutLabel } = PUBLISHED[tier];
  const links = block.getByRole("link", { name: checkoutLabel });
  const { shouldInvite } = tierAvailability(SPONSORS, tier);
  const invites = shouldInvite ? [path] : [];
  await expect
    .poll(() => links.evaluateAll((found) => found.map((link) => link.getAttribute("href"))))
    .toEqual(invites);
}

/** Makes one block far taller than any viewport, so a scroll test does not depend on page copy. */
async function stretch(block: Locator) {
  await block.evaluate((element) => {
    element.style.display = "block";
    element.style.minHeight = "3000px";
  });
}

async function expectGoldRail(rail: Locator, surface: SponsorSurface) {
  await expectSponsorLinks(rail, GOLD, surface);
  await expectNoSponsorLinks(rail, STANDARD);
  await expectInvitation(rail, "gold");
}

test("the homepage shows the Gold band above the standard sponsors", async ({ page }) => {
  await page.goto("/");

  const gold = page.getByRole("region", { name: "Gold sponsors", exact: true });
  await expectSponsorLinks(gold, GOLD, "home");
  await expectNoSponsorLinks(gold, STANDARD);
  await expectInvitation(gold, "gold");

  const standard = sponsorsBand(page);
  await expectSponsorLinks(standard, STANDARD, "home");
  await expectNoSponsorLinks(standard, GOLD);
  await expectInvitation(standard, "standard");

  await expect(page.getByRole("main")).toMatchAriaSnapshot(`
    - region "Gold sponsors"
    - region "Sponsors"
  `);
});

for (const { path, surface } of [
  { path: "/changelog", surface: "footer" },
  { path: "/sponsor", surface: "sponsor-page" },
] as const) {
  test(`${path} lists every sponsor above the footer`, async ({ page }) => {
    await page.goto(path);

    const band = sponsorsBand(page);
    await expectSponsorLinks(band, SPONSORS, surface);
    await expectInvitation(band, "standard");
  });
}

test("the first four docs sponsors share a row", async ({ page }) => {
  await page.goto("/docs/server/remote-access");

  const logos = sponsorsBand(page).getByRole("img");
  await expect(logos).toHaveCount(STANDARD.length);
  const tops = await logos.evaluateAll((images) =>
    images.map((image) => Math.round(image.getBoundingClientRect().top)),
  );
  // Four to a row: a fifth sponsor starts the second one.
  expect(new Set(tops.slice(0, 4)).size).toBeLessThanOrEqual(1);
});

test("the docs right rail holds the page outline and the Gold sponsors", async ({ page }) => {
  await page.goto("/docs/reference/plugins");

  const outline = page.getByRole("navigation", { name: "On this page" });
  await expect(outline).toBeVisible();
  const column = page.getByRole("complementary").filter({ has: outline });
  await expectNoSponsorLinks(column, STANDARD);
  await expect(page.getByRole("group", { name: "Sponsors", exact: true })).toHaveCount(0);
  const rail = goldRail(page);
  await expectGoldRail(rail, "docs-toc");
  await expect(rail).toBeInViewport({ ratio: 1 });

  // A long outline scrolls inside itself, so the Gold sponsors stay on screen.
  await stretch(outline.getByRole("link").first());
  const lastHeading = outline.getByRole("link").last();
  await expect(lastHeading).not.toBeInViewport();
  await lastHeading.scrollIntoViewIfNeeded();
  await expect(lastHeading).toBeInViewport();
  await expect(rail).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("the docs footer shows each sponsor's logo and tagline below the page", async ({ page }) => {
  await page.goto("/docs/server/remote-access");

  const main = page.getByRole("main");
  const sponsors = main.getByRole("region", { name: "Sponsors", exact: true });
  await expectSponsorLinks(sponsors, STANDARD, "docs-footer");
  await expectNoSponsorLinks(sponsors, GOLD);
  await expectInvitation(sponsors, "standard");
  for (const sponsor of STANDARD) {
    const logo = sponsors.getByRole("img", { name: sponsor.name }).filter({ visible: true });
    await expect(logo).toHaveCount(1);
  }
  // The right rail shows Gold at this width, so the footer does not repeat it.
  await expect(main.getByRole("group", { name: "Gold sponsors", exact: true })).toHaveCount(0);
  // The source link closes the article, so the sponsors must come after all of its content.
  const articleBottom = await main
    .getByRole("link", { name: "View on GitHub" })
    .evaluate((link) => link.getBoundingClientRect().bottom);
  const sponsorsTop = await sponsors.evaluate((region) => region.getBoundingClientRect().top);
  expect(sponsorsTop).toBeGreaterThan(articleBottom);
});

test("below the rail's breakpoint the docs footer shows the Gold sponsors first", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto("/docs/server/remote-access");

  await expect(page.getByRole("navigation", { name: "On this page" })).toBeHidden();
  const main = page.getByRole("main");
  await expectGoldRail(goldRail(page), "docs-footer");
  await expectSponsorLinks(sponsorsBand(page), STANDARD, "docs-footer");
  await expect(main).toMatchAriaSnapshot(`
    - group "Gold sponsors"
    - region "Sponsors"
  `);
});

test("the changelog keeps the Gold sponsors beside the releases", async ({ page }) => {
  await page.goto("/changelog");

  const rail = goldRail(page);
  await expectGoldRail(rail, "changelog-rail");
  await expect(rail).toBeInViewport({ ratio: 1 });

  await stretch(page.getByRole("article").first());
  await page.evaluate(() => window.scrollTo(0, 2000));
  await expect(page.getByRole("heading", { name: "Changelog", level: 1 })).not.toBeInViewport();
  await expect(rail).toBeInViewport({ ratio: 1 });
});

test("a phone reads the changelog without the Gold rail", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/changelog");

  await expect(page.getByRole("heading", { name: "Changelog", level: 1 })).toBeInViewport();
  await expect(goldRail(page)).toBeHidden();
});

function contributorBand(page: Page) {
  return page.getByRole("list", { name: "Contributors", exact: true });
}

for (const path of ["/", "/sponsor"]) {
  test(`${path} thanks the contributors in three full rows`, async ({ page }) => {
    await page.goto(path);

    await expect(page.getByRole("heading", { name: "Support Paseo" })).toBeVisible();
    await expect(page.getByText(`${contributors.total} contributors`)).toBeVisible();
    await expect(
      page.getByText("Thank you to everyone who has contributed to Paseo.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "All contributors" })).toHaveAttribute(
      "href",
      CONTRIBUTORS_URL,
    );

    const wall = contributorBand(page);
    const faces = wall.getByRole("img");
    await expect(faces.filter({ visible: true })).toHaveCount(62);
    const [first] = contributors.shown;
    await expect(wall.getByRole("link", { name: first.login, exact: true })).toHaveAttribute(
      "href",
      first.htmlUrl,
    );
    const more = wall.getByRole("link", { name: `${contributors.total - 62} more contributors` });
    await expect(more).toHaveText(`+${contributors.total - 62}`);
    await expect(more).toHaveAttribute("href", CONTRIBUTORS_URL);

    const rows = await faces
      .filter({ visible: true })
      .evaluateAll((images) =>
        images.map((image) => Math.round(image.getBoundingClientRect().top)),
      );
    expect(new Set(rows).size).toBe(3);
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("the contributor wall shows four rows of seven", async ({ page }) => {
    await page.goto("/sponsor");

    const wall = contributorBand(page);
    await expect(wall.getByRole("img").filter({ visible: true })).toHaveCount(27);
    await expect(
      wall
        .getByRole("link", { name: `${contributors.total - 27} more contributors` })
        .filter({ visible: true }),
    ).toHaveText(`+${contributors.total - 27}`);
  });
});

for (const tier of TIERS) {
  const { path, price, spots } = PUBLISHED[tier];
  test(`${path} opens on the ${tier} tier and its offer`, async ({ page }) => {
    await page.goto(path);

    const card = tierCard(page, tier);
    await expect(card).toBeInViewport();
    await expect(card.getByText(price, { exact: true })).toBeVisible();
    await expect(card.getByText(`${spots} spots`, { exact: true })).toBeVisible();
    const offer = cardOffer(tier);
    await expect(card.getByText(offer.note, { exact: true })).toBeVisible();
    await expect(card.getByRole("link", { name: offer.action })).toHaveAttribute(
      "href",
      offer.href,
    );
  });
}

test("companies compare the two tiers on the sponsor page", async ({ page }) => {
  await page.goto("/sponsor#company");

  const offer = page.locator("section#company");
  await expect(offer.getByRole("heading", { name: "Sponsor as a company" })).toBeVisible();
  for (const stat of [
    "monthly visitors on paseo.sh",
    "monthly visitors on the GitHub README",
    "Discord members",
  ]) {
    await expect(offer.getByText(stat, { exact: true })).toBeVisible();
  }
  await expect(offer.getByRole("article")).toHaveCount(TIERS.length);
  await expect(
    tierCard(page, "standard").getByText("Logo and tagline in the footer of every docs page", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    tierCard(page, "gold").getByText(
      "Persistent sidebar card on every docs page and the changelog",
      {
        exact: true,
      },
    ),
  ).toBeVisible();
  for (const tier of TIERS) {
    const perks = tierCard(page, tier).getByRole("listitem");
    await expect(perks).toHaveCount(4);
    await expect(perks.filter({ hasText: /announcement|social|discord/i })).toHaveCount(0);
  }
  // Only Gold buys a place in a sidebar.
  await expect(
    tierCard(page, "standard")
      .getByRole("listitem")
      .filter({ hasText: /sidebar/i }),
  ).toHaveCount(0);
  await expect(
    offer.getByText(
      "Sponsorship covers site and README placement only, not social or Discord announcements.",
    ),
  ).toBeVisible();
  await expect(offer.getByRole("link", { name: "mo@paseo.sh" })).toHaveAttribute(
    "href",
    CONTACT_HREF,
  );
});
