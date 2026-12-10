import { ArrowRight, Check, ExternalLink, Heart, Mail } from "lucide-react";
import * as React from "react";
import { Trans, useTranslation } from "react-i18next";
import { BuyMeACoffeeIcon, GitHubIcon, OpenCollectiveIcon } from "~/components/brand-icons";
import { HairlineGrid, SectionOpener } from "~/components/page-frame";
import {
  BUY_ME_A_COFFEE_URL,
  GITHUB_SPONSORS_URL,
  OPEN_COLLECTIVE_URL,
  SPONSOR_CONTACT_EMAIL,
  SPONSOR_CONTACT_HREF,
  SPONSOR_TIERS,
  openSpotCount,
  sponsorDomain,
  sponsorHref,
  sponsorsInTier,
  type Sponsor,
  type SponsorSurface,
  type SponsorTier,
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
        href: localize("/sponsor#company"),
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

function GoldMark({ className = "size-[5px]" }: { className?: string }) {
  return (
    <span aria-hidden="true" className={`inline-block shrink-0 rotate-45 bg-gold ${className}`} />
  );
}

const STAT_KEYS = ["site", "readme", "discord"] as const;

const TIER_PERKS = {
  standard: [
    "sponsor.standard.perks.homepage",
    "sponsor.standard.perks.docs",
    "sponsor.standard.perks.readme",
    "sponsor.standard.perks.listing",
  ],
  gold: [
    "sponsor.gold.perks.homepage",
    "sponsor.gold.perks.rail",
    "sponsor.gold.perks.readme",
    "sponsor.gold.perks.listing",
  ],
} as const;

const PRIMARY_BUTTON_CLASS =
  "inline-flex items-center gap-2 rounded-lg bg-foreground px-5 py-2.5 text-sm font-medium text-background transition-colors hover:bg-foreground/90";
const SECONDARY_BUTTON_CLASS =
  "inline-flex items-center gap-2 rounded-lg border border-hairline-strong px-5 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover";

/** One tier on /sponsor: its price, what it buys and its own checkout. */
function TierCard({ tier }: { tier: SponsorTier }) {
  const { t } = useTranslation();
  const headingId = React.useId();
  const plan = SPONSOR_TIERS[tier];
  const open = openSpotCount(tier);
  const gold = tier === "gold";
  return (
    <article
      id={plan.anchor}
      aria-labelledby={headingId}
      className={`relative flex scroll-mt-8 flex-col items-start px-6 pt-7 pb-6 md:px-[34px] md:pt-[34px] md:pb-[30px] ${gold ? "sponsor-gold-tier" : "bg-background"}`}
    >
      <div className="flex w-full items-center justify-between gap-3">
        <h3
          id={headingId}
          className="flex items-center gap-2.5 font-display text-[22px] font-semibold tracking-[-0.02em] text-foreground"
        >
          {gold ? <GoldMark className="size-[7px]" /> : null}
          {t(`sponsor.${tier}.name`)}
        </h3>
        <span
          className={`font-mono text-[11px] tracking-[0.06em] ${gold ? "text-gold" : "text-extra-muted-foreground"}`}
        >
          {t("sponsor.company.spots", { count: plan.spots })}
        </span>
      </div>
      <div className="mt-[22px] flex items-end gap-2">
        <span className="text-[38px] leading-none font-medium tracking-[-0.025em] text-foreground">
          {plan.price}
        </span>
        <span className="mb-[3px] text-sm text-muted-foreground">
          {t("sponsor.company.perMonth")}
        </span>
      </div>
      <p className="mt-3.5 text-[14.5px] leading-[1.55] text-pretty text-muted-foreground">
        {t(`sponsor.${tier}.description`)}
      </p>
      <ul className="mt-6 grid w-full gap-3 border-t border-hairline pt-6">
        {TIER_PERKS[tier].map((perk) => (
          <li key={perk} className="flex gap-2.5 text-[14.5px] leading-normal text-prose-strong">
            <Check
              aria-hidden="true"
              className={`mt-[3px] size-4 shrink-0 ${gold ? "text-gold" : "text-accent-text"}`}
            />
            <span>{t(perk)}</span>
          </li>
        ))}
      </ul>
      <div className="mt-auto flex flex-wrap items-center gap-x-4 gap-y-3 pt-8">
        {open > 0 ? (
          <>
            <a href={plan.checkoutUrl} className={PRIMARY_BUTTON_CLASS}>
              {t(`sponsor.${tier}.checkout`)}
            </a>
            <span className="text-[13px] text-muted-foreground">
              {t("sponsor.company.spotsOpen", { open, count: plan.spots })}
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
    </article>
  );
}

const NOTE_VALUES = { email: SPONSOR_CONTACT_EMAIL };

const NOTE_COMPONENTS = {
  email: <a href={SPONSOR_CONTACT_HREF} className="underline hover:text-foreground" />,
};

/** The /sponsor page's offer to companies: the reach, both tiers and their self-serve checkouts. */
export function SponsorTiersSection() {
  const { t } = useTranslation();
  return (
    <section id="company" className="scroll-mt-8">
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
      <HairlineGrid columns="2">
        <TierCard tier="standard" />
        <TierCard tier="gold" />
      </HairlineGrid>
      <p className="mt-[22px] max-w-2xl text-[13.5px] leading-relaxed text-pretty text-muted-foreground">
        <Trans i18nKey="sponsor.company.note" values={NOTE_VALUES} components={NOTE_COMPONENTS} />
      </p>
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

const EYEBROW_CLASS = "font-mono text-[11px] font-medium uppercase tracking-[0.14em]";

function GoldCard({ sponsor }: { sponsor: Sponsor }) {
  return (
    <SponsorLink
      sponsor={sponsor}
      surface="home"
      className={`sponsor-gold-card group flex min-h-[244px] flex-col items-start rounded-xl border border-hairline px-7 pt-9 pb-[26px] transition-colors hover:border-hairline-strong md:px-[30px] ${LINK_FOCUS_CLASS}`}
    >
      <SponsorLogo sponsor={sponsor} className="h-10" />
      <span className="mt-[22px] max-w-[30ch] text-[15.5px] leading-[1.55] text-pretty text-prose-strong">
        {sponsor.description}
      </span>
      <span className="mt-auto flex items-center gap-1.5 pt-6 font-mono text-[11px] text-extra-muted-foreground transition-colors group-hover:text-accent-text">
        {sponsorDomain(sponsor)}
        <ExternalLink aria-hidden="true" className="size-3" />
      </span>
    </SponsorLink>
  );
}

function GoldSlot({ label, className }: { label: string; className: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-10 items-center justify-center rounded-lg border border-dashed border-gold-soft font-mono text-[10px] uppercase tracking-[0.12em] text-gold ${className}`}
    >
      {label}
    </span>
  );
}

/** The open spots take the columns the Gold sponsors leave, so the band keeps its shape. */
const OPEN_GOLD_SPAN: Record<number, string> = {
  1: "md:col-span-1",
  2: "md:col-span-2",
  3: "md:col-span-3",
};

/** With no Gold sponsor yet, one calm row stands in for the band and invites the first. */
function FirstGoldInvite() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const plan = SPONSOR_TIERS.gold;
  return (
    <a
      href={localize(`/sponsor#${plan.anchor}`)}
      className={`sponsor-gold-card group flex flex-col gap-6 rounded-xl border border-hairline px-7 py-[30px] transition-colors hover:border-hairline-strong md:col-span-3 md:flex-row md:items-center md:justify-between md:gap-8 md:px-8 ${LINK_FOCUS_CLASS}`}
    >
      <span className="flex flex-col items-start">
        <span className="font-mono text-[11px] text-gold">
          {t("sponsor.company.spotsOpen", { open: plan.spots, count: plan.spots })}
        </span>
        <span className="mt-2.5 font-display text-lg font-semibold tracking-[-0.015em] text-foreground">
          {t("sponsor.gold.inviteTitle")}
        </span>
        <span className="mt-1.5 max-w-[48ch] text-[15px] leading-[1.55] text-pretty text-muted-foreground">
          {t("sponsor.gold.invite")}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-7">
        <span className="hidden gap-2.5 lg:flex">
          {Array.from({ length: plan.spots }, (_, spot) => (
            <GoldSlot key={spot} label={t("sponsor.gold.name")} className="w-28" />
          ))}
        </span>
        <span className="inline-flex items-center gap-1.5 text-sm font-medium whitespace-nowrap text-gold">
          {t("sponsor.gold.checkout")}
          <ArrowRight
            aria-hidden="true"
            className="size-3.5 transition-transform group-hover:translate-x-0.5"
          />
        </span>
      </span>
    </a>
  );
}

/** Beside the Gold sponsors, the open spots share one card that spans their columns. */
function OpenGoldCard({ open }: { open: number }) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <a
      href={localize(`/sponsor#${SPONSOR_TIERS.gold.anchor}`)}
      className={`group flex min-h-[244px] flex-col items-start rounded-xl border border-dashed border-gold-soft px-7 pt-9 pb-[26px] transition-colors hover:border-gold-line md:px-[30px] ${OPEN_GOLD_SPAN[open]} ${LINK_FOCUS_CLASS}`}
    >
      <span className="flex gap-2.5">
        {Array.from({ length: open }, (_, spot) => (
          <GoldSlot key={spot} label={t("sponsor.gold.slot")} className="w-[132px]" />
        ))}
      </span>
      <span className="mt-[22px] max-w-[46ch] text-[15px] leading-[1.55] text-pretty text-muted-foreground">
        <span className="font-medium text-prose-strong">
          {t("sponsor.gold.openTitle", { count: open })}
        </span>{" "}
        {t("sponsor.gold.invite")}
      </span>
      <span className="mt-auto flex items-center gap-1.5 pt-6 font-mono text-[11px] text-gold">
        {t("sponsor.gold.checkout")}
        <ArrowRight aria-hidden="true" className="size-3" />
      </span>
    </a>
  );
}

function GoldBand() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const headingId = React.useId();
  const gold = sponsorsInTier("gold");
  const open = openSpotCount("gold");
  return (
    <section aria-labelledby={headingId}>
      <div className="mb-6 flex items-center justify-between gap-4">
        <h2 id={headingId} className={`flex items-center gap-2.5 text-gold ${EYEBROW_CLASS}`}>
          <GoldMark />
          {t("sponsor.gold.heading")}
        </h2>
        <QuietLink href={localize("/sponsor")}>{t("sponsor.title")}</QuietLink>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        {gold.map((sponsor) => (
          <GoldCard key={sponsor.url} sponsor={sponsor} />
        ))}
        {gold.length === 0 ? <FirstGoldInvite /> : null}
        {gold.length > 0 && open > 0 ? <OpenGoldCard open={open} /> : null}
      </div>
    </section>
  );
}

const STRIP_TEXT_CLASS = "mt-[11px] max-w-[30ch] text-[12.5px] leading-normal text-pretty";

function StandardStrip() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const headingId = React.useId();
  const plan = SPONSOR_TIERS.standard;
  const open = openSpotCount("standard");
  return (
    <section aria-labelledby={headingId} className="mt-[52px]">
      <div className="mb-7 flex items-center gap-[18px]">
        <h2 id={headingId} className={`text-extra-muted-foreground ${EYEBROW_CLASS}`}>
          {t("sponsor.sponsors")}
        </h2>
        <span aria-hidden="true" className="h-px flex-1 bg-hairline" />
      </div>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-[34px] px-0.5 md:grid-cols-4 md:gap-x-10">
        {sponsorsInTier("standard").map((sponsor) => (
          <li key={sponsor.url} className="min-w-0">
            <SponsorLink
              sponsor={sponsor}
              surface="home"
              className={`group flex flex-col items-start ${LINK_FOCUS_CLASS}`}
            >
              <SponsorLogo
                sponsor={sponsor}
                className="h-6 opacity-90 transition-opacity group-hover:opacity-100"
              />
              <span className={`${STRIP_TEXT_CLASS} text-muted-foreground`}>
                {sponsor.description}
              </span>
            </SponsorLink>
          </li>
        ))}
        {open > 0 ? (
          <li className="min-w-0">
            <a
              href={localize(`/sponsor#${plan.anchor}`)}
              className={`group flex flex-col items-start ${LINK_FOCUS_CLASS}`}
            >
              <span className="flex h-6 items-center gap-2.5 text-[13px] font-medium text-muted-foreground transition-colors group-hover:text-foreground">
                <SpotIcon className="size-6 text-tick" />
                {t("sponsor.becomeSponsor")}
              </span>
              <span
                className={`${STRIP_TEXT_CLASS} flex items-center gap-1.5 font-mono !text-[11px] text-extra-muted-foreground transition-colors group-hover:text-accent-text`}
              >
                {t("sponsor.company.spotsOpen", { open, count: plan.spots })}
                <ArrowRight aria-hidden="true" className="size-3" />
              </span>
            </a>
          </li>
        ) : null}
      </ul>
    </section>
  );
}

/**
 * The homepage's company sponsors: the Gold band of lifted cards, then the
 * sponsors' strip. Open spots fill the gaps, so every state keeps its shape.
 */
export function SponsorShowcase() {
  return (
    <div>
      <GoldBand />
      <StandardStrip />
    </div>
  );
}

/** The band above a page's footer: each sponsor's logo and description, four to a row. */
export function SponsorsSection({
  surface,
  sponsors,
}: {
  surface: SponsorSurface;
  sponsors: ReadonlyArray<Sponsor>;
}) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const headingId = React.useId();
  return (
    <section aria-labelledby={headingId} className="space-y-5 py-8">
      <div className="flex items-center justify-between gap-4">
        <h2
          id={headingId}
          className="flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.12em] text-extra-muted-foreground"
        >
          <Heart
            aria-hidden="true"
            className="size-3 fill-rose-400/85 text-rose-400/85"
            strokeWidth={1.5}
          />
          {t("sponsor.sponsors")}
        </h2>
        {openSpotCount("standard") > 0 ? (
          <QuietLink href={localize(`/sponsor#${SPONSOR_TIERS.standard.anchor}`)}>
            {t("sponsor.becomeSponsor")}
          </QuietLink>
        ) : null}
      </div>
      <ul className="grid grid-cols-2 items-start gap-x-6 gap-y-[26px] md:grid-cols-4">
        {sponsors.map((sponsor) => (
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

/**
 * Gold sponsors in a page's sidebar, where they stay on screen while the reader
 * scrolls: beside the docs outline and beside the changelog. A wider column, such
 * as the docs footer when the sidebar is hidden, lays the cards out side by side.
 */
export function GoldSponsorsRail({ surface }: { surface: SponsorSurface }) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const labelId = React.useId();
  const plan = SPONSOR_TIERS.gold;
  const gold = sponsorsInTier("gold");
  const open = openSpotCount("gold");
  const sponsorPage = localize(`/sponsor#${plan.anchor}`);
  return (
    <div role="group" aria-labelledby={labelId}>
      <div
        id={labelId}
        className="mb-3.5 flex items-center gap-2 text-xs font-medium text-muted-foreground"
      >
        <GoldMark />
        {t("sponsor.gold.heading")}
      </div>
      {gold.length > 0 ? (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-2">
          {gold.map((sponsor) => (
            <li key={sponsor.url}>
              <SponsorLink
                sponsor={sponsor}
                surface={surface}
                className={`flex flex-col items-start rounded-lg border border-hairline bg-surface-subtle p-3 shadow-[inset_0_1px_0_var(--color-gold-soft)] transition-colors hover:border-hairline-strong ${LINK_FOCUS_CLASS}`}
              >
                <SponsorLogo sponsor={sponsor} className="h-6" />
                <span className="mt-2 text-[11.5px] leading-[1.45] text-pretty text-muted-foreground">
                  {sponsor.description}
                </span>
              </SponsorLink>
            </li>
          ))}
        </ul>
      ) : (
        <a
          href={sponsorPage}
          className={`group block rounded-lg border border-dashed border-gold-soft p-3 transition-colors hover:border-gold-line ${LINK_FOCUS_CLASS}`}
        >
          <span className="block font-mono text-[10.5px] text-gold">
            {t("sponsor.company.spotsOpen", { open, count: plan.spots })}
          </span>
          <span className="mt-1.5 block text-[11.5px] leading-[1.45] text-pretty text-muted-foreground">
            {t("sponsor.gold.railInvite")}
          </span>
          <span className="mt-2.5 inline-flex items-center gap-1 text-[11.5px] font-medium text-gold">
            {t("sponsor.gold.checkout")}
            <ArrowRight
              aria-hidden="true"
              className="size-3 transition-transform group-hover:translate-x-0.5"
            />
          </span>
        </a>
      )}
      {gold.length > 0 && open > 0 ? (
        <QuietLink href={sponsorPage} className="mt-4">
          {t("sponsor.gold.checkout")}
        </QuietLink>
      ) : null}
    </div>
  );
}
