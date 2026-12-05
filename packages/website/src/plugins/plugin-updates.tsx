import { ChevronRight } from "lucide-react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  pluginRevisionBadge,
  pluginRevisionDestinationKind,
  type PluginRevision,
} from "@getpaseo/protocol/plugin-registry";
import { useLocale } from "~/i18n";
import { PluginContentLink } from "./overview";
import {
  formatPluginDate,
  githubReleasesUrl,
  type PluginDetail,
  pluginRevisions,
  pluginSafeHttpsUrl,
} from "./registry";

function revisionDestinationLabel(revision: PluginRevision, t: TFunction): string {
  switch (pluginRevisionDestinationKind(revision)) {
    case "release":
      return t("plugins.detail.updates.githubRelease");
    case "commit":
      return t("plugins.detail.updates.commitSnapshot");
    case "npm":
      return t("plugins.detail.updates.npmPackage");
    default:
      return t("plugins.source");
  }
}

function reviewPrNumber(url: string): string | undefined {
  const match = /\/pull\/(\d+)/.exec(url);
  return match ? `#${match[1]}` : undefined;
}

export function PluginUpdates({ plugin }: { plugin: PluginDetail }) {
  const { t } = useTranslation();
  const locale = useLocale();
  const revisions = pluginRevisions(plugin);
  const releasesUrl = githubReleasesUrl(plugin);
  const footerHref = releasesUrl ?? pluginSafeHttpsUrl(plugin.repository.url);

  return (
    <div className="rounded-2xl border border-white/[0.08] bg-card px-5 py-2 sm:px-6">
      <div className="divide-y divide-white/[0.06]">
        {revisions.map((revision, index) => {
          const href = pluginSafeHttpsUrl(revision.url);
          const reviewHref = pluginSafeHttpsUrl(revision.reviewUrl);
          const prLabel = reviewHref ? reviewPrNumber(reviewHref) : undefined;
          const kindBadge = pluginRevisionBadge(revision);
          const destination = revisionDestinationLabel(revision, t);

          return (
            <div
              key={`${revision.kind}-${revision.label}-${revision.publishedAt}`}
              className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3.5"
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="font-mono text-sm font-semibold text-foreground tabular-nums">
                  {revision.label}
                </span>
                <span className="text-[13px] text-muted-foreground">
                  {formatPluginDate(revision.publishedAt, locale)}
                </span>
                <span className="rounded-md border border-white/[0.08] bg-white/[0.05] px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {kindBadge}
                </span>
                {index === 0 ? (
                  <span className="rounded-full border border-accent-text/30 bg-primary/15 px-2 py-0.5 text-[11px] font-medium text-accent-text">
                    {t("plugins.detail.updates.currentPin")}
                  </span>
                ) : null}
              </div>

              <div className="flex items-center gap-3 text-xs text-extra-muted-foreground">
                {reviewHref ? (
                  <PluginContentLink
                    href={reviewHref}
                    className="transition-colors hover:text-foreground"
                  >
                    {t("plugins.detail.updates.reviewPr")} {prLabel ?? ""}
                  </PluginContentLink>
                ) : null}
                {href ? (
                  <PluginContentLink
                    href={href}
                    className="inline-flex items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    {destination}
                    <ChevronRight className="h-3.5 w-3.5" />
                  </PluginContentLink>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] py-3.5 text-xs text-muted-foreground">
        <span>{t("plugins.detail.updates.showingCount", { count: revisions.length })}</span>
        {footerHref ? (
          <PluginContentLink
            href={footerHref}
            className="text-foreground transition-colors hover:text-accent-text"
          >
            {releasesUrl
              ? t("plugins.detail.updates.viewReleases")
              : t("plugins.detail.updates.viewSource")}{" "}
            →
          </PluginContentLink>
        ) : null}
      </div>
    </div>
  );
}
