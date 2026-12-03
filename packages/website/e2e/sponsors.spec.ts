import { SPONSORS, sponsorHref } from "../src/data/sponsors";
import { expect, test } from "./fixtures";

const PAGES = ["/", "/docs/connectivity", "/changelog"];

for (const path of PAGES) {
  test(`${path} shows the sponsors and invites the next one`, async ({ page }) => {
    await page.goto(path);

    const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
    for (const sponsor of SPONSORS) {
      await expect(sponsors.getByRole("link", { name: sponsor.name })).toHaveAttribute(
        "href",
        sponsorHref(sponsor, "website"),
      );
      await expect(sponsors.getByText(sponsor.description, { exact: true })).toBeVisible();
    }
    await expect(sponsors.getByRole("link", { name: "Become a sponsor" })).toHaveAttribute(
      "href",
      "/sponsor#spot",
    );
  });
}

test("keeps the invitation beside a sponsor instead of alone on its own row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  await test.step("homepage keeps all sponsors and the invitation in one row", async () => {
    await page.goto("/");

    const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
    const firstLogo = await sponsors.getByRole("img", { name: SPONSORS[0].name }).boundingBox();
    const invitation = await sponsors.getByRole("link", { name: "Become a sponsor" }).boundingBox();

    expect(invitation!.y).toBeLessThan(firstLogo!.y + firstLogo!.height);
  });

  await test.step("docs column pairs the invitation beside the last sponsor", async () => {
    await page.goto("/docs/connectivity");

    const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
    const lastLogo = await sponsors
      .getByRole("img", { name: SPONSORS[SPONSORS.length - 1].name })
      .boundingBox();
    const invitation = await sponsors.getByRole("link", { name: "Become a sponsor" }).boundingBox();

    expect(invitation!.y).toBeLessThan(lastLogo!.y + lastLogo!.height);
  });
});

test("arranges sponsors in two columns on mobile without overflowing", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });

  for (const path of ["/", "/docs/connectivity", "/sponsor"]) {
    await test.step(`${path} renders two sponsors per row on mobile`, async () => {
      await page.goto(path);

      const sponsors = page.getByRole("region", { name: "Sponsors", exact: true });
      const first = await sponsors.getByRole("img", { name: SPONSORS[0].name }).boundingBox();
      const second = await sponsors.getByRole("img", { name: SPONSORS[1].name }).boundingBox();
      const third = await sponsors.getByRole("img", { name: SPONSORS[2].name }).boundingBox();
      const invitation = await sponsors
        .getByRole("link", { name: "Become a sponsor" })
        .boundingBox();

      expect(second!.x).toBeGreaterThan(first!.x + first!.width);
      expect(second!.y).toBeLessThan(first!.y + first!.height);
      expect(invitation!.x).toBeGreaterThan(third!.x + third!.width);
      expect(invitation!.y).toBeLessThan(third!.y + third!.height);

      const hasHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(hasHorizontalOverflow).toBe(false);
    });
  }
});
