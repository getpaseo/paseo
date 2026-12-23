import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SPONSORS,
  SPONSOR_CONTACT_HREF,
  SPONSOR_TIERS,
  sponsorHref,
  tierAvailability,
  type Sponsor,
  type SponsorTier,
} from "./sponsors";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const WEBSITE_PUBLIC = fileURLToPath(new URL("../../public", import.meta.url));
// Each README invites sponsors to the sponsor page in its own language, where the website has one.
const READMES = [
  { readme: "README.md", sponsorPage: "https://paseo.sh/sponsor" },
  { readme: "README.zh-CN.md", sponsorPage: "https://paseo.sh/zh-CN/sponsor" },
  { readme: "README.ja.md", sponsorPage: "https://paseo.sh/sponsor" },
  { readme: "README.ko.md", sponsorPage: "https://paseo.sh/sponsor" },
];
const README_SPONSOR_CELLS = 3;

const ACME = {
  name: "Acme",
  tier: "standard" as const,
  url: "https://acme.dev",
  logo: { onDark: "", onLight: "" },
  description: "",
};

describe("sponsorHref", () => {
  it("tags a website link with the surface it is shown on", () => {
    expect(sponsorHref(ACME, "website", "docs-footer")).toBe(
      "https://acme.dev/?utm_source=paseo&utm_medium=website&utm_campaign=sponsor&utm_content=docs-footer",
    );
  });

  it("tags the changelog rail apart from the docs", () => {
    expect(sponsorHref(ACME, "website", "changelog-rail")).toBe(
      "https://acme.dev/?utm_source=paseo&utm_medium=website&utm_campaign=sponsor&utm_content=changelog-rail",
    );
  });

  it("tags a link outside the website with its channel only", () => {
    expect(sponsorHref(ACME, "x")).toBe(
      "https://acme.dev/?utm_source=paseo&utm_medium=x&utm_campaign=sponsor",
    );
  });
});

function readmeSponsorCells(readme: string) {
  const text = readFileSync(`${REPO_ROOT}${readme}`, "utf8");
  const table = text.slice(text.indexOf("<!-- Sponsors:")).split("</table>")[0];
  return [...table.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => {
    const logo = cell.match(
      /^<a href="([^"]+)"><picture><source media="\(prefers-color-scheme: dark\)" srcset="([^"]+)"><img src="([^"]+)"[^>]*><\/picture><\/a><br><sub>([^<]+)<\/sub>$/,
    );
    if (logo) {
      const [, href, onDark, onLight, description] = logo;
      return { href, onDark, onLight, description };
    }
    return { invite: cell.match(/^<a href="([^"]+)">/)?.[1] };
  });
}

const TIERS: ReadonlyArray<SponsorTier> = ["gold", "standard"];

function sponsorsOf(tier: SponsorTier, count: number): Sponsor[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `${tier} ${index + 1}`,
    tier,
    url: `https://${tier}-${index + 1}.example`,
    logo: { onDark: "/dark.svg", onLight: "/light.svg" },
    description: `What ${tier} ${index + 1} makes.`,
  }));
}

describe.each(TIERS)("tierAvailability for the %s tier", (tier) => {
  const { spots } = SPONSOR_TIERS[tier];
  const otherTier = tier === "gold" ? "standard" : "gold";

  it.each([
    { state: "empty", sold: 0, openSpots: spots, shouldInvite: true },
    { state: "partly sold", sold: 1, openSpots: spots - 1, shouldInvite: true },
    { state: "full", sold: spots, openSpots: 0, shouldInvite: false },
  ])("answers for a $state list", ({ sold, openSpots, shouldInvite }) => {
    const holders = sponsorsOf(tier, sold);
    const inventory = [...sponsorsOf(otherTier, 1), ...holders];

    expect(tierAvailability(inventory, tier)).toEqual({
      sponsors: holders,
      openSpots,
      shouldInvite,
    });
  });
});

describe("SPONSORS", () => {
  it("lists Gold sponsors first, the order every surface and README shows", () => {
    expect(SPONSORS).toEqual(TIERS.flatMap((tier) => tierAvailability(SPONSORS, tier).sponsors));
  });

  it.each(TIERS)("never sells more %s spots than exist", (tier) => {
    expect(tierAvailability(SPONSORS, tier).sponsors.length).toBeLessThanOrEqual(
      SPONSOR_TIERS[tier].spots,
    );
  });

  it.each(SPONSORS)("ships both logo inks for $name", (sponsor) => {
    expect(existsSync(`${WEBSITE_PUBLIC}${sponsor.logo.onDark}`)).toBe(true);
    expect(existsSync(`${WEBSITE_PUBLIC}${sponsor.logo.onLight}`)).toBe(true);
  });

  it.each(READMES)(
    "fill the sponsors table in $readme, followed by invitations",
    ({ readme, sponsorPage }) => {
      const openCells = Math.max(0, README_SPONSOR_CELLS - SPONSORS.length);

      expect(readmeSponsorCells(readme)).toEqual([
        ...SPONSORS.map((sponsor) => ({
          href: sponsorHref(sponsor, "readme"),
          onDark: `packages/website/public${sponsor.logo.onDark}`,
          onLight: `packages/website/public${sponsor.logo.onLight}`,
          description: sponsor.description,
        })),
        ...Array.from({ length: openCells }, () => ({ invite: sponsorPage })),
      ]);
    },
  );
});

describe("SPONSOR_CONTACT_HREF", () => {
  it("opens an email to Mo about sponsorship", () => {
    expect(SPONSOR_CONTACT_HREF).toBe("mailto:mo@paseo.sh?subject=Paseo%20sponsorship");
  });
});
