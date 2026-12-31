/**
 * Company sponsors. This file is the inventory: the homepage, the docs and every
 * page footer show these logos, and the open spots invite the next sponsor.
 *
 * Approving a sponsor means three edits, or the site promises something it does
 * not deliver:
 *
 * 1. Add the entry below and drop both logo inks in `public/sponsors/`.
 * 2. In the sponsors table after the intro of `README.md`, `README.zh-CN.md`,
 *    `README.ja.md` and `README.ko.md`, put the logo and its description in
 *    the "become a sponsor" cell, or in a new row when there is none, two cells
 *    to a row and in this same order. A "become a sponsor" cell fills a row left
 *    with one sponsor. Link the logo to `sponsorHref(sponsor, "readme")`
 *    with both inks referenced from `packages/website/public`, so the README
 *    renders from the repository and never waits on a site deploy.
 *    `sponsors.test.ts` fails until they match.
 * 3. Remove all of it when the subscription ends.
 *
 * The Stripe payment link caps itself at `SPONSOR_SPOT_COUNT` completed
 * checkouts, and a checkout you decline and refund still counts against that
 * cap. When you refund one, raise the link's completed-session limit by one, or
 * the page will offer a spot the link refuses to sell.
 */
export interface Sponsor {
  name: string;
  /** The sponsor's own URL, without tracking. Links go through `sponsorHref`. */
  url: string;
  /** Paths under `public/`, one per ground. Use the sponsor's official lockup. */
  logo: { onDark: string; onLight: string };
  /** What the product is, in the sponsor's own words. Shown under the logo, wrapped to its width. */
  description: string;
}

export const SPONSORS: ReadonlyArray<Sponsor> = [
  {
    name: "Hoplite",
    url: "https://hoplite.sh",
    logo: {
      onDark: "/sponsors/hoplite-on-dark.svg",
      onLight: "/sponsors/hoplite-on-light.svg",
    },
    description: "Hoplite runs swarms of coding agents in the cloud.",
  },
  {
    name: "Encore",
    url: "https://encore.dev",
    logo: {
      onDark: "/sponsors/encore-on-dark.svg",
      onLight: "/sponsors/encore-on-light.svg",
    },
    description: "Encore lets AI agents ship to production safely, at scale, in your own cloud.",
  },
  {
    name: "Logits",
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
    url: "https://my.host/",
    logo: {
      onDark: "/sponsors/myhost-on-dark.svg",
      onLight: "/sponsors/myhost-on-light.svg",
    },
    description: "my.host offers fast, affordable VPS servers, ready for your AI agents via MCP.",
  },
  {
    name: "Coreload",
    url: "https://coreload.com",
    logo: {
      onDark: "/sponsors/coreload-on-dark.svg",
      onLight: "/sponsors/coreload-on-light.svg",
    },
    description:
      "Agent-scale CI. 2× faster & 14× cheaper than GitHub. Independently verified #1 on runnersbench.com.",
  },
];

/** Where on the website a sponsor link is shown. Becomes the link's `utm_content`. */
export type SponsorSurface = "home" | "docs-footer" | "footer" | "sponsor-page";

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

export const SPONSOR_SPOT_COUNT = 8;
export const SPONSOR_SPOT_PRICE = "$500";

/** Stripe Payment Link for the monthly spot subscription. */
export const SPONSOR_SPOT_CHECKOUT_URL = "https://buy.stripe.com/7sYcMYdU5f2H7e1gik0Fi00";

export const SPONSOR_CONTACT_EMAIL = "mo@paseo.sh";
export const SPONSOR_CONTACT_HREF = `mailto:${SPONSOR_CONTACT_EMAIL}?subject=Paseo%20sponsorship`;

export const GITHUB_SPONSORS_URL = "https://github.com/sponsors/boudra";
export const OPEN_COLLECTIVE_URL =
  "https://opencollective.com/paseo-ai/donate?interval=month&amount=10&contributeAs=me";
export const BUY_ME_A_COFFEE_URL = "https://buymeacoffee.com/paseo";

export function openSpotCount(): number {
  return Math.max(0, SPONSOR_SPOT_COUNT - SPONSORS.length);
}
