import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SPONSORS,
  SPONSOR_CONTACT_HREF,
  SPONSOR_TIERS,
  openSpotCount,
  sponsorHref,
  sponsorsInTier,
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

describe("SPONSORS", () => {
  it("lists Gold sponsors first, the order every surface and README shows", () => {
    expect(SPONSORS).toEqual([...sponsorsInTier("gold"), ...sponsorsInTier("standard")]);
  });

  it.each(Object.values(SPONSOR_TIERS))("never sells more $tier spots than exist", (plan) => {
    expect(sponsorsInTier(plan.tier).length).toBeLessThanOrEqual(plan.spots);
    expect(openSpotCount(plan.tier)).toBe(plan.spots - sponsorsInTier(plan.tier).length);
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
