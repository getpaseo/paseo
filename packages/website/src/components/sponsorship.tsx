import { ArrowRight, Check, ExternalLink, Heart, Mail } from "lucide-react";
import * as React from "react";
import { Trans, useTranslation } from "react-i18next";
import { BuyMeACoffeeIcon, GitHubIcon, OpenCollectiveIcon } from "~/components/brand-icons";
import { ContributorsBand } from "~/components/contributors-band";
import { HairlineGrid } from "~/components/page-frame";
import { QuietLink } from "~/components/quiet-link";
import { Section, SectionHead, Split } from "~/components/section";
import {
  BUY_ME_A_COFFEE_URL,
  GITHUB_SPONSORS_URL,
  OPEN_COLLECTIVE_URL,
  SPONSORS,
  SPONSOR_CONTACT_EMAIL,
  SPONSOR_CONTACT_HREF,
  SPONSOR_SPOT_CHECKOUT_URL,
  SPONSOR_SPOT_COUNT,
  SPONSOR_SPOT_PRICE,
  openSpotCount,
  sponsorDomain,
  sponsorHref,
  type Sponsor,
  type SponsorSurface,
} from "~/data/sponsors";
import type { Contributors } from "~/contributors";
import { useLocalizePath } from "~/i18n";

function SectionHeading({
  as: Heading,
  title,
  description,
  badge,
}: {
  as: "h1" | "h2";
  title: string;
  description?: string;
  badge?: string;
}) {
  return (
    <div className="mb-10 space-y-2.5">
      <div className="flex items-center gap-3">
        <Heading className="font-display text-3xl font-semibold tracking-[-0.025em] md:text-[42px]">
          {title}
        </Heading>
        {badge ? (
          <span className="rounded-full border border-emphasis/40 bg-emphasis/20 px-2.5 py-0.5 text-xs text-accent-text">
            {badge}
          </span>
        ) : null}
      </div>
      {description ? (
        <p className="max-w-lg text-base text-pretty text-muted-foreground">{description}</p>
      ) : null}
    </div>
  );
}

const MAINTAINER_COMPONENTS = {
  maintainer: (
    <a
      href="https://github.com/boudra"
      target="_blank"
      rel="noopener noreferrer"
      className="underline hover:text-foreground"
    />
  ),
};

const MAINTAINER_SIGNATURE = (
  <p className="text-sm text-muted-foreground">
    <Trans i18nKey="sponsor.maintainer" components={MAINTAINER_COMPONENTS} />
  </p>
);

/** Links `<hub>` in sponsorship copy to the Hub page in the reader's language. */
function useHubLinkComponents() {
  const localize = useLocalizePath();
  return React.useMemo(
    () => ({
      hub: <a href={localize("/hub")} className="underline hover:text-foreground" />,
    }),
    [localize],
  );
}

export function FounderNote() {
  const { t } = useTranslation();
  const hubLink = useHubLinkComponents();
  return (
    <div className="max-w-2xl space-y-5 leading-relaxed text-prose-strong">
      <p>{t("sponsor.note.independent")}</p>
      <p>{t("sponsor.note.maintained")}</p>
      <p>{t("sponsor.note.community")}</p>
      <p>{t("sponsor.note.neutral")}</p>
      <p>
        <Trans i18nKey="sponsor.note.selfFunded" components={hubLink} />
      </p>
      {MAINTAINER_SIGNATURE}
    </div>
  );
}

/** For links inside a clipped grid, where an outline outside the cell would be cut off. */
const CELL_FOCUS_CLASS =
  "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text";
const LINK_FOCUS_CLASS =
  "rounded-sm focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent-text";

interface BackingOption {
  href: string;
  name: string;
  icon: React.ComponentType<{ className?: string }>;
  external: boolean;
}

const DONATION_OPTIONS: ReadonlyArray<BackingOption> = [
  {
    href: GITHUB_SPONSORS_URL,
    name: "GitHub Sponsors",
    icon: GitHubIcon,
    external: true,
  },
  {
    href: OPEN_COLLECTIVE_URL,
    name: "Open Collective",
    icon: OpenCollectiveIcon,
    external: true,
  },
  {
    href: BUY_ME_A_COFFEE_URL,
    name: "Buy Me a Coffee",
    icon: BuyMeACoffeeIcon,
    external: true,
  },
];

function SpotIcon({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block rounded-md border border-dashed border-current ${className ?? ""}`}
    />
  );
}

export function BackingOptions() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const options = React.useMemo(
    () => [
      ...DONATION_OPTIONS,
      {
        href: localize("/sponsor#spot"),
        name: t("sponsor.company.title"),
        icon: SpotIcon,
        external: false,
      },
    ],
    [localize, t],
  );
  return (
    <HairlineGrid columns="2">
      {options.map((option) => (
        <a
          key={option.href}
          href={option.href}
          {...(option.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
          className={`group flex items-center justify-between gap-4 bg-background px-5 py-4 transition-colors hover:bg-surface-hover ${CELL_FOCUS_CLASS}`}
        >
          <span className="flex items-center gap-3.5">
            <option.icon className="h-5 w-5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
            <span className="text-sm font-medium text-foreground/90 group-hover:text-foreground">
              {option.name}
            </span>
          </span>
          {option.external ? (
            <ExternalLink className="h-3.5 w-3.5 shrink-0 text-extra-muted-foreground transition-colors group-hover:text-accent-text" />
          ) : (
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-extra-muted-foreground transition-colors group-hover:text-accent-text" />
          )}
        </a>
      ))}
    </HairlineGrid>
  );
}

const STAT_KEYS = ["site", "readme", "discord"] as const;
const SPOT_PERKS = ["homepage", "docs", "readme", "listing"] as const;

const PRIMARY_BUTTON_CLASS =
  "inline-flex items-center gap-2 rounded-lg bg-foreground px-5 py-2.5 text-sm font-medium text-background transition-colors hover:bg-foreground/90";
const SECONDARY_BUTTON_CLASS =
  "inline-flex items-center gap-2 rounded-lg border border-hairline-strong px-5 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover";

const NOTE_VALUES = { email: SPONSOR_CONTACT_EMAIL };
const NOTE_COMPONENTS = {
  email: <a href={SPONSOR_CONTACT_HREF} className="underline hover:text-foreground" />,
};

/** The monthly spot: its price, what it buys and its self-serve checkout. */
function SpotCard() {
  const { t } = useTranslation();
  const open = openSpotCount();
  return (
    <div className="flex flex-col items-start rounded-xl border border-hairline bg-background px-6 pt-7 pb-6 md:px-[34px] md:pt-[34px] md:pb-[30px]">
      <div className="flex w-full items-end justify-between gap-3">
        <div className="flex items-end gap-2">
          <span className="text-[38px] leading-none font-medium tracking-[-0.025em] text-foreground">
            {SPONSOR_SPOT_PRICE}
          </span>
          <span className="mb-[3px] text-sm text-muted-foreground">
            {t("sponsor.company.perMonth")}
          </span>
        </div>
        <span className="mb-[3px] font-mono text-[11px] tracking-[0.06em] text-extra-muted-foreground">
          {t("sponsor.company.spots", { count: SPONSOR_SPOT_COUNT })}
        </span>
      </div>
      <ul className="mt-6 grid w-full gap-3 border-t border-hairline pt-6">
        {SPOT_PERKS.map((perk) => (
          <li key={perk} className="flex gap-2.5 text-[14.5px] leading-normal text-prose-strong">
            <Check aria-hidden="true" className="mt-[3px] size-4 shrink-0 text-accent-text" />
            <span>{t(`sponsor.company.perks.${perk}`)}</span>
          </li>
        ))}
      </ul>
      <div className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-3">
        {open > 0 ? (
          <>
            <a href={SPONSOR_SPOT_CHECKOUT_URL} className={PRIMARY_BUTTON_CLASS}>
              {t("sponsor.becomeSponsor")}
            </a>
            <span className="text-[13px] text-muted-foreground">
              {t("sponsor.company.spotsOpen", { open, count: SPONSOR_SPOT_COUNT })}
            </span>
          </>
        ) : (
          <>
            <a href={SPONSOR_CONTACT_HREF} className={SECONDARY_BUTTON_CLASS}>
              <Mail aria-hidden="true" className="size-3.5" />
              {t("sponsor.company.allFilled")}
            </a>
            <span className="text-[13px] text-muted-foreground">
              {t("sponsor.company.allFilledNote")}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/** The /sponsor page's offer to companies: the reach, the monthly spot and its checkout. */
export function SponsorSpotSection() {
  const { t } = useTranslation();
  return (
    <section id="spot" className="scroll-mt-8">
      <SectionHeading
        as="h2"
        title={t("sponsor.company.title")}
        description={t("sponsor.company.description")}
      />
      <HairlineGrid columns="3" className="mb-5">
        {STAT_KEYS.map((stat) => (
          <div key={stat} className="bg-background px-6 py-[22px]">
            <span className="block font-display text-[26px] font-semibold tracking-[-0.02em] text-foreground">
              {t(`sponsor.company.stats.${stat}.value`)}
            </span>
            <span className="mt-1 block text-[13px] text-muted-foreground">
              {t(`sponsor.company.stats.${stat}.label`)}
            </span>
          </div>
        ))}
      </HairlineGrid>
      <div className="max-w-xl">
        <SpotCard />
      </div>
      <p className="mt-[22px] max-w-2xl text-[13.5px] leading-relaxed text-pretty text-muted-foreground">
        <Trans i18nKey="sponsor.company.note" values={NOTE_VALUES} components={NOTE_COMPONENTS} />
      </p>
    </section>
  );
}

/** The /sponsor page's first section: the note and the ways to back the work. */
export function SponsorPaseoSection({
  contributors,
}: {
  contributors: Promise<Contributors | null>;
}) {
  const { t } = useTranslation();
  return (
    <section>
      <SectionHeading as="h1" title={t("sponsor.title")} />
      <div className="space-y-10">
        <FounderNote />
        <BackingOptions />
      </div>
      <ContributorsBand contributors={contributors} />
    </section>
  );
}

/** The maintainer's note, cut to what fits beside the ways to back the work. */
function ShortNote({ className }: { className: string }) {
  const { t } = useTranslation();
  const hubLink = useHubLinkComponents();
  return (
    <div className={className}>
      <p>{t("sponsor.note.independent")}</p>
      <p>{t("sponsor.shortNote.maintained")}</p>
      <p>
        <Trans i18nKey="sponsor.shortNote.selfFunded" components={hubLink} />
      </p>
      {MAINTAINER_SIGNATURE}
    </div>
  );
}

/** Standalone short sponsor note + backing options (used on /download/thanks). */
export function SponsorSection() {
  const { t } = useTranslation();
  return (
    <section>
      <SectionHeading as="h2" title={t("sponsor.title")} />
      <div className="space-y-8">
        <ShortNote className="max-w-2xl space-y-4 text-sm leading-relaxed text-prose" />
        <BackingOptions />
      </div>
    </section>
  );
}

/**
 * The homepage's invitation to individuals: the ways to back the work beside the short note, then
 * the people who already contribute.
 */
export function HomepageBackingSection({
  contributors,
}: {
  contributors: Promise<Contributors | null>;
}) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const text = React.useMemo(
    () => (
      <SectionHead id="backing-heading" title={t("sponsor.title")}>
        <ul className="flex flex-col items-start gap-2.5">
          {DONATION_OPTIONS.map((option) => (
            <li key={option.href}>
              <QuietLink href={option.href} external>
                {option.name}
              </QuietLink>
            </li>
          ))}
          <li>
            <QuietLink href={localize("/sponsor#spot")}>{t("sponsor.company.title")}</QuietLink>
          </li>
        </ul>
      </SectionHead>
    ),
    [localize, t],
  );
  return (
    <Section labelledBy="backing-heading">
      <Split align="start" text={text}>
        <ShortNote className="max-w-[34rem] space-y-3.5 text-pretty text-[15px] leading-[1.65] text-muted-foreground *:first:text-foreground" />
      </Split>
      <ContributorsBand contributors={contributors} />
    </Section>
  );
}

function SponsorLogo({ sponsor, className }: { sponsor: Sponsor; className: string }) {
  return (
    <>
      <img
        src={sponsor.logo.onDark}
        alt={sponsor.name}
        className={`theme-dark-only w-auto ${className}`}
      />
      <img
        src={sponsor.logo.onLight}
        alt={sponsor.name}
        className={`theme-light-only w-auto ${className}`}
      />
    </>
  );
}

function SponsorLink({
  sponsor,
  surface,
  className,
  children,
}: {
  sponsor: Sponsor;
  surface: SponsorSurface;
  className: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={sponsorHref(sponsor, "website", surface)}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
    >
      {children}
    </a>
  );
}

/** The homepage's company sponsors, with a link for the next one. */
export function SponsorShowcase() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <Section gap="strip" labelledBy="sponsors-heading">
      <div className="flex items-baseline justify-between gap-6">
        <h2 id="sponsors-heading" className="text-sm text-muted-foreground">
          {t("sponsor.sponsors")}
        </h2>
        <QuietLink href={localize("/sponsor#spot")}>{t("sponsor.becomeSponsor")}</QuietLink>
      </div>
      <ul className="mt-7 grid gap-x-10 gap-y-9 sm:grid-cols-2 lg:grid-cols-4">
        {SPONSORS.map((sponsor) => (
          <li key={sponsor.url}>
            <SponsorLink
              sponsor={sponsor}
              surface="home"
              className={`group block max-w-[20rem] lg:max-w-[16rem] ${LINK_FOCUS_CLASS}`}
            >
              <SponsorLogo sponsor={sponsor} className="h-[30px]" />
              <span className="mt-3.5 block text-sm leading-normal text-pretty text-muted-foreground">
                {sponsor.description}
              </span>
              <span className="mt-3 block text-xs text-extra-muted-foreground transition-colors group-hover:text-foreground">
                {sponsorDomain(sponsor)}
              </span>
            </SponsorLink>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** The band above a page's footer: each sponsor's logo and description, four to a row. */
export function SponsorsSection({ surface }: { surface: SponsorSurface }) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <section aria-labelledby="sponsors-heading" className="space-y-5 py-8">
      <div className="flex items-center justify-between gap-4">
        <h2
          id="sponsors-heading"
          className="flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.12em] text-extra-muted-foreground"
        >
          <Heart
            aria-hidden="true"
            className="size-3 fill-rose-400/85 text-rose-400/85"
            strokeWidth={1.5}
          />
          {t("sponsor.sponsors")}
        </h2>
        {openSpotCount() > 0 ? (
          <QuietLink href={localize("/sponsor#spot")}>{t("sponsor.becomeSponsor")}</QuietLink>
        ) : null}
      </div>
      <ul className="grid grid-cols-2 items-start gap-x-6 gap-y-[26px] md:grid-cols-4">
        {SPONSORS.map((sponsor) => (
          <li key={sponsor.url} className="min-w-0">
            <SponsorLink
              sponsor={sponsor}
              surface={surface}
              className={`block w-fit opacity-85 transition-opacity hover:opacity-100 ${LINK_FOCUS_CLASS}`}
            >
              <SponsorLogo sponsor={sponsor} className="h-6" />
            </SponsorLink>
            <p className="mt-[7px] max-w-72 text-xs leading-[1.45] text-pretty text-muted-foreground">
              {sponsor.description}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
