import {
  SPONSORS,
  SPONSOR_SPOT_CHECKOUT_URL,
  SPONSOR_SPOT_COUNT,
  openSpotCount,
  sponsorHref,
  type SponsorSurface,
} from "../src/data/sponsors";
import contributors from "./contributors.fixture.json" with { type: "json" };
import { expect, test, type Locator, type Page } from "./fixtures";

const CONTRIBUTORS_URL = "https://github.com/getpaseo/paseo/graphs/contributors";
const SPOTS_OPEN = `${openSpotCount()} of ${SPONSOR_SPOT_COUNT} spots open`;

const PAGES: ReadonlyArray<{ path: string; surface: SponsorSurface }> = [
  { path: "/", surface: "home" },
  { path: "/docs/server/remote-access", surface: "docs-footer" },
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
  await page.goto("/docs/server/remote-access");

  const logos = page.getByRole("region", { name: "Sponsors", exact: true }).getByRole("img");
  await expect(logos).toHaveCount(SPONSORS.length);
  const tops = await logos.evaluateAll((images) =>
    images.map((image) => Math.round(image.getBoundingClientRect().top)),
  );
  expect(new Set(tops).size).toBe(1);
});

test("the docs right rail holds only the page outline", async ({ page }) => {
  await page.goto("/docs/reference/plugins");

  const outline = page.getByRole("navigation", { name: "On this page" });
  await expect(outline).toBeVisible();
  const rail = page.getByRole("complementary").filter({ has: outline });
  for (const sponsor of SPONSORS) {
    await expect(rail.getByRole("link", { name: sponsor.name })).toHaveCount(0);
  }
  await expect(page.getByRole("group", { name: "Sponsors", exact: true })).toHaveCount(0);
});

test("the docs footer shows each sponsor's logo and tagline below the page", async ({ page }) => {
  await page.goto("/docs/server/remote-access");

  const main = page.getByRole("main");
  const sponsors = main.getByRole("region", { name: "Sponsors", exact: true });
  await expectSponsorLinks(sponsors, "docs-footer");
  for (const sponsor of SPONSORS) {
    const logo = sponsors.getByRole("img", { name: sponsor.name }).filter({ visible: true });
    await expect(logo).toHaveCount(1);
    await expect(sponsors.getByText(sponsor.description, { exact: true })).toBeVisible();
  }
  // The source link closes the article, so the sponsors must come after all of its content.
  const articleBottom = await main
    .getByRole("link", { name: "View on GitHub" })
    .evaluate((link) => link.getBoundingClientRect().bottom);
  const sponsorsTop = await sponsors.evaluate((region) => region.getBoundingClientRect().top);
  expect(sponsorsTop).toBeGreaterThan(articleBottom);
});

test("the homepage invites one more sponsor in a single cell", async ({ page }) => {
  await page.goto("/");

  const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
  const invite = sponsors.getByRole("link", { name: "Become a sponsor" });
  await expect(invite).toHaveCount(1);
  await expect(invite).toContainText(SPOTS_OPEN);
});

// The showcase grid has four columns at 1280px and two at 800px. The strip replaces the invite
// cell only when the sponsors fill four-column rows, so a sixth sponsor fails the 800px case:
// the invite cell would start a row alone there.
for (const width of [1280, 800]) {
  test(`the homepage invite never starts a sponsor row alone at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");

    const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
    const lastSponsor = sponsors.getByRole("link", { name: SPONSORS.at(-1)?.name });
    const invite = sponsors.getByRole("link", { name: "Become a sponsor" });
    const lastSponsorTop = await lastSponsor.evaluate((cell) => cell.getBoundingClientRect().top);
    const placement = await invite.evaluate((cell) => ({
      top: cell.getBoundingClientRect().top,
      width: cell.getBoundingClientRect().width,
      gridWidth: cell.parentElement?.clientWidth,
    }));

    const sharesLastRow = Math.round(placement.top) === Math.round(lastSponsorTop);
    const spansGrid = Math.round(placement.width) === placement.gridWidth;
    expect(sharesLastRow || spansGrid).toBe(true);
  });
}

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

test("companies subscribe to a spot from the sponsor page", async ({ page }) => {
  await page.goto("/sponsor#spot");

  const offer = page.locator("#spot");
  await expect(offer.getByRole("heading", { name: "Sponsor as a company" })).toBeVisible();
  for (const stat of [
    "monthly visitors on paseo.sh",
    "monthly visitors on the GitHub README",
    "Discord members",
  ]) {
    await expect(offer.getByText(stat, { exact: true })).toBeVisible();
  }
  await expect(offer.getByText(`${SPONSOR_SPOT_COUNT} spots`, { exact: true })).toBeVisible();
  await expect(offer.getByText(SPOTS_OPEN, { exact: true })).toBeVisible();
  await expect(offer.getByRole("link", { name: "Become a sponsor" })).toHaveAttribute(
    "href",
    SPONSOR_SPOT_CHECKOUT_URL,
  );
  await expect(
    offer.getByText("Logo and tagline in the footer of every docs page", { exact: true }),
  ).toBeVisible();
  const perks = offer.getByRole("listitem");
  await expect(perks).toHaveCount(4);
  await expect(perks.filter({ hasText: /sidebar|announcement|social|discord/i })).toHaveCount(0);
  await expect(
    offer.getByText(
      "Sponsorship covers site and README placement only, not social or Discord announcements.",
    ),
  ).toBeVisible();
  await expect(offer.getByRole("link", { name: "mo@paseo.sh" })).toHaveAttribute(
    "href",
    "mailto:mo@paseo.sh?subject=Paseo%20sponsorship",
  );
});
