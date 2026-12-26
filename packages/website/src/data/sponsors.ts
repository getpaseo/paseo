/**
 * Company sponsors. This file is the inventory: the homepage, the docs, the
 * changelog and every page footer show these logos, and the open spots invite
 * the next sponsor.
 *
 * Approving a sponsor means three edits, or the site promises something it does
 * not deliver:
 *
 * 1. Add the entry below, Gold sponsors before the others, and drop both logo
 *    inks in `public/sponsors/`.
 * 2. In the sponsors table after the intro of `README.md`, `README.zh-CN.md`,
 *    `README.ja.md` and `README.ko.md`, put the logo and its description in
 *    a "become a sponsor" cell, or a new cell once none is left, two cells to a
 *    row and in this same order. Link it to `sponsorHref(sponsor, "readme")`
 *    with both inks referenced from `packages/website/public`, so the README
 *    renders from the repository and never waits on a site deploy.
 *    `sponsors.test.ts` fails until they match.
 * 3. Remove all of it when the subscription ends.
 *
 * Each tier's Stripe payment link caps itself at the tier's `spots` completed
 * checkouts, and a checkout you decline and refund still counts against that
 * cap. When you refund one, raise the link's completed-session limit by one, or
 * the page will offer a spot the link refuses to sell.
 */
export type SponsorTier = "gold" | "standard";

export interface Sponsor {
  name: string;
  tier: SponsorTier;
  /** The sponsor's own URL, without tracking. Links go through `sponsorHref`. */
  url: string;
  /** Paths under `public/`, one per ground. Use the sponsor's official lockup. */
  logo: { onDark: string; onLight: string };
  /** What the product is, in the sponsor's own words. Shown under the logo, wrapped to its width. */
  description: string;
}

export interface SponsorTierPlan {
  /** How many sponsors the tier sells to at once. */
  spots: number;
  /** Monthly price, as shown. */
  price: string;
  /** Stripe Payment Link for the tier's monthly subscription. */
  checkoutUrl: string;
  /** The tier's card on `/sponsor`, so `/sponsor#<anchor>` opens on it. */
  anchor: string;
}

export const SPONSOR_TIERS: Readonly<Record<SponsorTier, SponsorTierPlan>> = {
  gold: {
    spots: 3,
    price: "$2,000",
    checkoutUrl: "https://buy.stripe.com/fZu9AV2Zh3vx3ZWbra2sM01",
    anchor: "gold",
  },
  standard: {
    spots: 8,
    price: "$500",
    checkoutUrl: "https://buy.stripe.com/8x24gBczR7LNaokcve2sM00",
    anchor: "spot",
  },
};

export const SPONSORS: ReadonlyArray<Sponsor> = [
  {
    name: "Hoplite",
    tier: "standard",
    url: "https://hoplite.sh",
    logo: {
      onDark: "/sponsors/hoplite-on-dark.svg",
      onLight: "/sponsors/hoplite-on-light.svg",
    },
    description: "Hoplite runs swarms of coding agents in the cloud.",
  },
  {
    name: "Encore",
    tier: "standard",
    url: "https://encore.dev",
    logo: {
      onDark: "/sponsors/encore-on-dark.svg",
      onLight: "/sponsors/encore-on-light.svg",
    },
    description: "Encore lets AI agents ship to production safely, at scale, in your own cloud.",
  },
  {
    name: "Logits",
    tier: "standard",
    url: "https://logits.com",
    logo: {
      onDark: "/sponsors/logits-on-dark.svg",
      onLight: "/sponsors/logits-on-light.svg",
    },
    description:
      "Logits is a neolab that trains custom models and offers optimized inference for enterprises.",
  },
  {
    name: "my.host",
    tier: "standard",
    url: "https://my.host/",
    logo: {
      onDark: "/sponsors/myhost-on-dark.svg",
      onLight: "/sponsors/myhost-on-light.svg",
    },
    description: "my.host offers fast, affordable VPS servers, ready for your AI agents via MCP.",
  },
];

export interface TierAvailability {
  sponsors: ReadonlyArray<Sponsor>;
  openSpots: number;
  /** Whether the site asks for the next sponsor in this tier. */
  shouldInvite: boolean;
}

/** Who holds a tier in a sponsor list, and whether it has a spot left to sell. */
export function tierAvailability(
  inventory: ReadonlyArray<Sponsor>,
  tier: SponsorTier,
): TierAvailability {
  const sponsors = inventory.filter((sponsor) => sponsor.tier === tier);
  const openSpots = Math.max(0, SPONSOR_TIERS[tier].spots - sponsors.length);
  return { sponsors, openSpots, shouldInvite: openSpots > 0 };
}

/** Where on the website a sponsor link is shown. Becomes the link's `utm_content`. */
export type SponsorSurface =
  | "home"
  | "docs-toc"
  | "docs-footer"
  | "changelog-rail"
  | "footer"
  | "sponsor-page";

/** A sponsor's URL, tagged with the channel (`utm_medium`) and, on the website, the surface. */
export function sponsorHref(sponsor: Sponsor, medium: "website", surface: SponsorSurface): string;
export function sponsorHref(sponsor: Sponsor, medium: "readme" | "discord" | "x"): string;
export function sponsorHref(sponsor: Sponsor, medium: string, surface?: SponsorSurface): string {
  const url = new URL(sponsor.url);
  url.searchParams.set("utm_source", "paseo");
  url.searchParams.set("utm_medium", medium);
  url.searchParams.set("utm_campaign", "sponsor");
  if (surface) url.searchParams.set("utm_content", surface);
  return url.toString();
}

export function sponsorDomain(sponsor: Sponsor): string {
  return new URL(sponsor.url).hostname;
}

export const SPONSOR_CONTACT_EMAIL = "mo@paseo.sh";
export const SPONSOR_CONTACT_HREF = `mailto:${SPONSOR_CONTACT_EMAIL}?subject=Paseo%20sponsorship`;

export const GITHUB_SPONSORS_URL = "https://github.com/sponsors/boudra";
export const OPEN_COLLECTIVE_URL =
  "https://opencollective.com/paseo-ai/donate?interval=month&amount=10&contributeAs=me";
export const BUY_ME_A_COFFEE_URL = "https://buymeacoffee.com/paseo";
