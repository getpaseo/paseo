import { ArrowRight, Check, ExternalLink, Heart } from "lucide-react";
import * as React from "react";
import { Trans, useTranslation } from "react-i18next";
import { BuyMeACoffeeIcon, GitHubIcon, OpenCollectiveIcon } from "~/components/brand-icons";
import { HairlineGrid, SectionOpener } from "~/components/page-frame";
import {
  BUY_ME_A_COFFEE_URL,
  GITHUB_SPONSORS_URL,
  OPEN_COLLECTIVE_URL,
  SPONSORS,
  SPONSOR_CONTACT_EMAIL,
  SPONSOR_SPOT_CHECKOUT_URL,
  SPONSOR_SPOT_PRICE,
  openSpotCount,
  sponsorDomain,
  sponsorHref,
  type Sponsor,
  type SponsorSurface,
} from "~/data/sponsors";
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
          <span className="rounded-full border border-brand-green/40 bg-brand-green/20 px-2.5 py-0.5 text-xs text-accent-text">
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

const SPOT_FEATURES = ["homepage", "readme", "discord", "x"] as const;

export function SponsorSpotSection() {
  const { t } = useTranslation();
  const open = openSpotCount();
  return (
    <section id="spot" className="scroll-mt-8">
      <SectionHeading
        as="h2"
        title={t("sponsor.company.title")}
        description={t("sponsor.company.description")}
      />
      <div className="space-y-8">
        <div className="flex items-end gap-2">
          <span className="text-4xl font-medium tracking-tight">{SPONSOR_SPOT_PRICE}</span>
          <span className="mb-1 text-sm text-muted-foreground">
            {t("sponsor.company.perMonth")}
          </span>
        </div>
        <ul className="grid max-w-2xl gap-3 text-prose-strong">
          {SPOT_FEATURES.map((feature) => (
            <li key={feature} className="flex items-start gap-2.5">
              <Check aria-hidden="true" className="mt-1 size-4 shrink-0 text-accent-text" />
              <span>{t(`sponsor.company.${feature}`)}</span>
            </li>
          ))}
        </ul>
        <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center">
          {open > 0 ? (
            <a
              href={SPONSOR_SPOT_CHECKOUT_URL}
              className="inline-flex items-center rounded-lg bg-foreground px-5 py-2.5 text-sm font-medium text-background transition-colors hover:bg-foreground/90"
            >
              {t("sponsor.becomeSponsor")}
            </a>
          ) : null}
          <a
            href={`mailto:${SPONSOR_CONTACT_EMAIL}`}
            className="text-sm text-muted-foreground underline transition-colors hover:text-foreground"
          >
            {open > 0 ? t("sponsor.company.emailFirst") : t("sponsor.company.emailWhenOpen")}
          </a>
        </div>
      </div>
    </section>
  );
}

/** The /sponsor page's first section: the note and the ways to back the work. */
export function SponsorPaseoSection() {
  const { t } = useTranslation();
  return (
    <section>
      <SectionHeading as="h1" title={t("sponsor.title")} />
      <div className="space-y-10">
        <FounderNote />
        <BackingOptions />
      </div>
    </section>
  );
}

/** Standalone short sponsor note + backing options (used on /download/thanks). */
export function SponsorSection() {
  const { t } = useTranslation();
  const hubLink = useHubLinkComponents();
  return (
    <section>
      <SectionHeading as="h2" title={t("sponsor.title")} />
      <div className="space-y-8">
        <div className="max-w-2xl space-y-4 text-sm leading-relaxed text-prose">
          <p>{t("sponsor.note.independent")}</p>
          <p>{t("sponsor.shortNote.maintained")}</p>
          <p>
            <Trans i18nKey="sponsor.shortNote.selfFunded" components={hubLink} />
          </p>
          {MAINTAINER_SIGNATURE}
        </div>
        <BackingOptions />
      </div>
    </section>
  );
}

/** The homepage's invitation to individuals: the short note beside the ways to back the work. */
export function HomepageBackingSection() {
  const { t } = useTranslation();
  const hubLink = useHubLinkComponents();
  return (
    <section aria-labelledby="backing-heading">
      <SectionOpener headingId="backing-heading" title={t("sponsor.title")} className="mb-10" />
      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-start">
        <div className="space-y-4 text-sm leading-relaxed text-prose">
          <p>{t("sponsor.note.independent")}</p>
          <p>{t("sponsor.shortNote.maintained")}</p>
          <p>
            <Trans i18nKey="sponsor.shortNote.selfFunded" components={hubLink} />
          </p>
          {MAINTAINER_SIGNATURE}
        </div>
        <BackingOptions />
      </div>
    </section>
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
  title,
  className,
  children,
}: {
  sponsor: Sponsor;
  surface: SponsorSurface;
  title?: string;
  className: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={sponsorHref(sponsor, "website", surface)}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      className={className}
    >
      {children}
    </a>
  );
}

function QuietLink({
  href,
  className = "",
  children,
}: {
  href: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <a
      href={href}
      className={`inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-extra-muted-foreground transition-colors hover:text-foreground ${LINK_FOCUS_CLASS} ${className}`}
    >
      {children}
      <ArrowRight aria-hidden="true" className="size-3" />
    </a>
  );
}

const SHOWCASE_CELL_CLASS = `group flex flex-col items-start bg-background px-7 pt-7 pb-6 transition-colors hover:bg-card ${CELL_FOCUS_CLASS}`;
const SHOWCASE_TEXT_CLASS = "mt-3.5 text-sm leading-normal text-pretty text-muted-foreground";
const SHOWCASE_META_CLASS =
  "mt-auto flex items-center gap-1.5 pt-5 font-mono text-[11px] text-extra-muted-foreground transition-colors group-hover:text-accent-text";

/**
 * The homepage's company sponsors: one cell per spot, so the grid keeps its shape
 * as spots fill. An open spot is a cell that sells itself.
 */
export function SponsorShowcase() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const openSpots = Array.from({ length: openSpotCount() }, (_, spot) => `open-spot-${spot}`);
  return (
    <section aria-labelledby="sponsors-heading">
      <div className="mb-7 flex items-center justify-between gap-4">
        <h2
          id="sponsors-heading"
          className="font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-accent-text"
        >
          {t("sponsor.sponsors")}
        </h2>
        <QuietLink href={localize("/sponsor")}>{t("sponsor.title")}</QuietLink>
      </div>
      <HairlineGrid columns="4">
        {SPONSORS.map((sponsor) => (
          <SponsorLink
            key={sponsor.url}
            sponsor={sponsor}
            surface="home"
            className={SHOWCASE_CELL_CLASS}
          >
            <SponsorLogo sponsor={sponsor} className="h-8" />
            <span className={SHOWCASE_TEXT_CLASS}>{sponsor.description}</span>
            <span className={SHOWCASE_META_CLASS}>
              {sponsorDomain(sponsor)}
              <ExternalLink aria-hidden="true" className="size-3" />
            </span>
          </SponsorLink>
        ))}
        {openSpots.map((spot) => (
          <a key={spot} href={localize("/sponsor#spot")} className={SHOWCASE_CELL_CLASS}>
            <SpotIcon className="size-8 text-tick" />
            <span className={SHOWCASE_TEXT_CLASS}>{t("sponsor.becomeSponsor")}</span>
            <span className={SHOWCASE_META_CLASS}>
              {t("sponsor.spotOpen")}
              <ArrowRight aria-hidden="true" className="size-3" />
            </span>
          </a>
        ))}
      </HairlineGrid>
    </section>
  );
}

/** One column per sponsor on desktop, so the band never wraps into a ragged row. */
const BAND_LAYOUT =
  SPONSORS.length > 3
    ? { list: "grid-cols-2 gap-x-6 md:grid-cols-4", logo: "h-7 md:h-[30px]" }
    : { list: "grid-cols-1 gap-x-8 sm:grid-cols-3", logo: "h-7 sm:h-9" };

/** The band above a page's footer: each sponsor's logo and description. */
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
      <ul className={`grid items-start gap-y-7 ${BAND_LAYOUT.list}`}>
        {SPONSORS.map((sponsor) => (
          <li key={sponsor.url} className="min-w-0">
            <SponsorLink
              sponsor={sponsor}
              surface={surface}
              className={`block w-fit opacity-85 transition-opacity hover:opacity-100 ${LINK_FOCUS_CLASS}`}
            >
              <SponsorLogo sponsor={sponsor} className={BAND_LAYOUT.logo} />
            </SponsorLink>
            <p className="mt-1.5 max-w-72 text-xs text-pretty text-muted-foreground">
              {sponsor.description}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Logos only, under the docs outline, where they stay on screen while the reader scrolls. */
export function SponsorsRail() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const labelId = React.useId();
  return (
    <div
      role="group"
      aria-labelledby={labelId}
      className="shrink-0 pt-1 pr-4 pb-8 pl-3 first:pt-[42px]"
    >
      <div id={labelId} className="mb-3.5 text-xs font-medium text-muted-foreground">
        {t("sponsor.sponsors")}
      </div>
      <ul className="flex flex-col items-start gap-3.5">
        {SPONSORS.map((sponsor) => (
          <li key={sponsor.url}>
            <SponsorLink
              sponsor={sponsor}
              surface="docs-toc"
              title={sponsor.description}
              className={`block opacity-75 transition-opacity hover:opacity-100 focus-visible:opacity-100 ${LINK_FOCUS_CLASS}`}
            >
              <SponsorLogo sponsor={sponsor} className="h-[22px]" />
            </SponsorLink>
          </li>
        ))}
      </ul>
      {openSpotCount() > 0 ? (
        <QuietLink href={localize("/sponsor#spot")} className="mt-4">
          {t("sponsor.becomeSponsor")}
        </QuietLink>
      ) : null}
    </div>
  );
}
