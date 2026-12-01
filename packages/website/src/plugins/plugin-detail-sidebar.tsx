import { Link } from "@tanstack/react-router";
import {
  BookOpen,
  Bug,
  Code2,
  ExternalLink,
  Globe,
  Heart,
  History,
  MessageSquare,
  MoreHorizontal,
  Package,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useLocale, useLocalizePath } from "~/i18n";
import { AuthorAvatar } from "./author-link";
import { categoryHref, pluginOwnerHref } from "./links";
import { PluginContentLink } from "./overview";
import { ScorecardGlanceCard } from "./plugin-scorecard";
import {
  authorGitHubUrl,
  authorNpmUrl,
  formatPluginDate,
  getAuthor,
  getCategory,
  npmUrl,
  type PluginDetail,
  pluginFundingLinks,
  pluginSafeHttpsUrl,
  pluginSafeLinks,
  pluginVersion,
  reportBugUrl,
  updatedAgo,
} from "./registry";

function LinkGlyph({ icon }: { icon?: string }) {
  const cls = "h-3.5 w-3.5 flex-shrink-0 text-muted-foreground";
  switch (icon) {
    case "globe":
      return <Globe className={cls} aria-hidden />;
    case "book":
      return <BookOpen className={cls} aria-hidden />;
    case "bug":
      return <Bug className={cls} aria-hidden />;
    case "message":
      return <MessageSquare className={cls} aria-hidden />;
    case "code":
      return <Code2 className={cls} aria-hidden />;
    case "heart":
      return <Heart className={cls} aria-hidden />;
    case "changelog":
      return <History className={cls} aria-hidden />;
    default:
      return <ExternalLink className={cls} aria-hidden />;
  }
}

export function PluginActionsMenu({ plugin }: { plugin: PluginDetail }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggleMenu = useCallback(() => setOpen((current) => !current), []);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const sourceUrl = pluginSafeHttpsUrl(plugin.repository.url);
  const bugUrl = reportBugUrl(plugin);
  const pkgUrl = npmUrl(plugin);
  const customLinks = pluginSafeLinks(plugin);

  const itemClass =
    "flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-[13px] text-foreground/90 transition-colors hover:bg-white/[0.07] hover:text-foreground";

  return (
    <div ref={containerRef} className="relative flex-shrink-0">
      <button
        type="button"
        onClick={toggleMenu}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("plugins.detail.actions.more")}
        className={`flex h-10 w-10 items-center justify-center rounded-lg border transition-colors ${
          open
            ? "border-white/25 bg-white/[0.09] text-foreground"
            : "border-white/12 bg-black/30 text-muted-foreground hover:border-white/20 hover:bg-white/10 hover:text-foreground"
        }`}
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden />
      </button>

      {open ? (
        <div
          role="menu"
          className="absolute right-0 z-30 mt-1.5 w-56 rounded-xl border border-white/[0.14] bg-[#171f1d] p-1.5 shadow-2xl sm:left-0 sm:right-auto"
        >
          <p className="px-2.5 pt-1 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-extra-muted-foreground">
            {t("plugins.detail.actions.pluginGroup")}
          </p>
          {sourceUrl ? (
            <PluginContentLink href={sourceUrl} className={itemClass}>
              <span className="flex items-center gap-2.5">
                <Code2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                {t("plugins.detail.actions.viewSource")}
              </span>
              <ExternalLink className="h-3 w-3 text-extra-muted-foreground" aria-hidden />
            </PluginContentLink>
          ) : null}
          {bugUrl ? (
            <PluginContentLink href={bugUrl} className={itemClass}>
              <span className="flex items-center gap-2.5">
                <Bug className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                {t("plugins.reportBug")}
              </span>
              <ExternalLink className="h-3 w-3 text-extra-muted-foreground" aria-hidden />
            </PluginContentLink>
          ) : null}
          {pkgUrl ? (
            <PluginContentLink href={pkgUrl} className={itemClass}>
              <span className="flex items-center gap-2.5">
                <Package className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                {t("plugins.detail.actions.viewOnNpm")}
              </span>
              <ExternalLink className="h-3 w-3 text-extra-muted-foreground" aria-hidden />
            </PluginContentLink>
          ) : null}

          {customLinks.length > 0 ? (
            <>
              <div className="my-1.5 border-t border-white/[0.08]" />
              <p className="px-2.5 pt-0.5 pb-1 text-[10.5px] font-medium uppercase tracking-wider text-extra-muted-foreground">
                {t("plugins.detail.actions.authorLinksGroup")}
              </p>
              {customLinks.map((entry) => (
                <PluginContentLink
                  key={`${entry.label}-${entry.url}`}
                  href={entry.url}
                  className={itemClass}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <LinkGlyph icon={entry.icon} />
                    <span className="truncate">{entry.label}</span>
                  </span>
                  <ExternalLink
                    className="h-3 w-3 flex-shrink-0 text-extra-muted-foreground"
                    aria-hidden
                  />
                </PluginContentLink>
              ))}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function formatPlatforms(
  platforms: readonly string[] | undefined,
  t: TFunction,
): string | undefined {
  if (!platforms || platforms.length === 0) return undefined;
  const normalized = new Set(platforms.map((entry) => entry.toLowerCase()));
  const hasBothMobile = normalized.has("ios") && normalized.has("android");
  const labels: string[] = [];
  let mobileAdded = false;
  for (const raw of platforms) {
    const key = raw.toLowerCase();
    if (key === "desktop") {
      labels.push(t("plugins.detail.details.platformNames.desktop"));
    } else if (key === "web") {
      labels.push(t("plugins.detail.details.platformNames.web"));
    } else if ((key === "ios" || key === "android") && hasBothMobile) {
      if (!mobileAdded) {
        labels.push(t("plugins.detail.details.platformNames.mobile"));
        mobileAdded = true;
      }
    } else if (key === "ios") {
      labels.push(t("plugins.detail.details.platformNames.ios"));
    } else if (key === "android") {
      labels.push(t("plugins.detail.details.platformNames.android"));
    } else {
      labels.push(raw);
    }
  }
  return labels.length > 0 ? labels.join(" · ") : undefined;
}

function displayHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function SidebarDetailsCard({ plugin, now }: { plugin: PluginDetail; now: string }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const localize = useLocalizePath();
  const platforms = formatPlatforms(plugin.review?.platforms, t);
  const categories = plugin.categories
    .map((slug) => getCategory(slug))
    .filter((slug): slug is NonNullable<typeof slug> => slug !== null);

  return (
    <div className="rounded-xl border border-white/[0.08] bg-card p-4">
      <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-extra-muted-foreground">
        {t("plugins.detail.details.title")}
      </h2>
      <dl className="space-y-2.5 text-[13px]">
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-extra-muted-foreground">{t("plugins.detail.details.version")}</dt>
          <dd className="truncate font-mono text-foreground">{pluginVersion(plugin)}</dd>
        </div>
        {plugin.requirements?.paseo ? (
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-extra-muted-foreground">
              {t("plugins.detail.details.compatibility")}
            </dt>
            <dd className="truncate font-mono text-foreground">
              Paseo {plugin.requirements.paseo}
            </dd>
          </div>
        ) : null}
        {platforms ? (
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-extra-muted-foreground">{t("plugins.detail.details.platforms")}</dt>
            <dd className="truncate text-foreground">{platforms}</dd>
          </div>
        ) : null}
        {plugin.license ? (
          <div className="flex items-baseline justify-between gap-3">
            <dt className="text-extra-muted-foreground">{t("plugins.detail.details.license")}</dt>
            <dd className="truncate text-foreground">{plugin.license}</dd>
          </div>
        ) : null}
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-extra-muted-foreground">{t("plugins.detail.details.published")}</dt>
          <dd className="text-muted-foreground">{formatPluginDate(plugin.publishedAt, locale)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <dt className="text-extra-muted-foreground">{t("plugins.detail.details.updated")}</dt>
          <dd className="text-muted-foreground">{updatedAgo(plugin, now, t)}</dd>
        </div>
      </dl>

      {categories.length > 0 ? (
        <div className="mt-3.5 flex flex-wrap gap-1.5 border-t border-white/[0.08] pt-3">
          {categories.map((category) => (
            <a
              key={category}
              href={localize(categoryHref(category))}
              className="rounded-full border border-white/[0.08] bg-white/[0.04] px-2.5 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:border-white/20 hover:text-foreground"
            >
              {t(`plugins.categories.${category}.label`)}
            </a>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SidebarAuthorCard({
  plugin,
  authorPluginCount,
}: {
  plugin: PluginDetail;
  authorPluginCount: number;
}) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const author = getAuthor(plugin);
  const authorNpm = authorNpmUrl(author);
  const fundingLinks = pluginFundingLinks(plugin);

  return (
    <div className="rounded-xl border border-white/[0.08] bg-card p-4">
      <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-extra-muted-foreground">
        {t("plugins.detail.author.title")}
      </h2>
      <div className="flex items-center gap-2.5">
        <AuthorAvatar author={author} size="sm" />
        <div className="min-w-0">
          <p className="truncate text-[13.5px] font-medium text-foreground">{author.name}</p>
          <p className="truncate text-xs text-extra-muted-foreground">@{author.github}</p>
        </div>
      </div>
      {author.bio ? (
        <p className="mt-2.5 text-xs leading-relaxed text-muted-foreground">{author.bio}</p>
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
        <PluginContentLink
          href={authorGitHubUrl(author)}
          className="text-muted-foreground underline decoration-white/20 underline-offset-2 transition-colors hover:text-foreground"
        >
          GitHub
        </PluginContentLink>
        {authorNpm ? (
          <PluginContentLink
            href={authorNpm}
            className="text-muted-foreground underline decoration-white/20 underline-offset-2 transition-colors hover:text-foreground"
          >
            npm
          </PluginContentLink>
        ) : null}
        {author.website ? (
          <PluginContentLink
            href={author.website}
            className="text-muted-foreground underline decoration-white/20 underline-offset-2 transition-colors hover:text-foreground"
          >
            {displayHost(author.website)}
          </PluginContentLink>
        ) : null}
        <Link
          to={localize(pluginOwnerHref(author.username))}
          className="text-muted-foreground underline decoration-white/20 underline-offset-2 transition-colors hover:text-foreground"
        >
          {t("plugins.detail.author.morePlugins", { count: authorPluginCount })} →
        </Link>
      </div>

      {fundingLinks.length > 0 ? (
        <div className="mt-3.5 flex flex-col gap-2">
          {fundingLinks.map((entry) => {
            const sponsorLabel =
              entry.label ??
              (entry.platform === "github"
                ? t("plugins.detail.actions.sponsorOnGitHub")
                : t("plugins.detail.actions.sponsor"));
            return (
              <PluginContentLink
                key={entry.url}
                href={entry.url}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#d8847b]/25 bg-[#d8847b]/[0.08] px-3 py-2 text-xs font-medium text-[#efb0a9] transition-colors hover:border-[#d8847b]/40 hover:bg-[#d8847b]/[0.14]"
              >
                <Heart className="h-3.5 w-3.5" aria-hidden />
                {sponsorLabel}
              </PluginContentLink>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function PluginDetailSidebar({
  plugin,
  now,
  authorPluginCount,
  scorecardActive,
  onOpenScorecard,
}: {
  plugin: PluginDetail;
  now: string;
  authorPluginCount: number;
  scorecardActive: boolean;
  onOpenScorecard(): void;
}) {
  return (
    <aside className="flex flex-col gap-4 lg:sticky lg:top-8">
      <div className="hidden lg:block">
        <ScorecardGlanceCard
          plugin={plugin}
          active={scorecardActive}
          onOpenScorecard={onOpenScorecard}
        />
      </div>
      <SidebarDetailsCard plugin={plugin} now={now} />
      <SidebarAuthorCard plugin={plugin} authorPluginCount={authorPluginCount} />
    </aside>
  );
}
