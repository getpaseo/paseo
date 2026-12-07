import {
  pluginKnownReviewStatus,
  pluginReviewTone,
  type PluginMeterTone,
} from "@getpaseo/protocol/plugin-registry";
import { useTranslation } from "react-i18next";
import { useLocale, useLocalizePath } from "~/i18n";
import { InstallCount } from "./install-count";
import { pluginHref } from "./links";
import { PluginTile } from "./plugin-tile";
import { getAuthor, type Plugin, pluginListing } from "./registry";

const TONE_DOT_CLASS: Record<PluginMeterTone, string> = {
  success: "bg-[#35c264]",
  warning: "bg-[#db932e]",
  danger: "bg-[#d8847b]",
};

export function RelatedPlugins({
  plugins,
  installs,
}: {
  plugins: readonly Plugin[];
  installs: Record<string, number>;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const localize = useLocalizePath();
  if (plugins.length === 0) return null;

  return (
    <section className="mt-14 border-t border-white/[0.08] pt-10">
      <div className="mb-5 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          {t("plugins.detail.related.title")}
        </h2>
        <a
          href={localize("/plugins/all")}
          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          {t("plugins.detail.related.browseAll")} →
        </a>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {plugins.map((plugin) => {
          const listing = pluginListing(plugin, locale);
          const author = getAuthor(plugin);
          const count = installs[plugin.id] ?? plugin.installs ?? 0;
          const reviewStatus = plugin.scorecardSummary?.review?.status;
          const knownStatus = reviewStatus ? pluginKnownReviewStatus(reviewStatus) : undefined;
          const dotColor = reviewStatus ? TONE_DOT_CLASS[pluginReviewTone(reviewStatus)] : null;
          return (
            <a
              key={plugin.id}
              href={localize(pluginHref(plugin.id))}
              className="group flex min-w-0 flex-col gap-2.5 rounded-xl border border-white/[0.08] bg-card p-4 transition-colors hover:border-white/[0.18]"
            >
              <div className="flex items-center gap-2.5">
                <PluginTile plugin={plugin} size="sm" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-foreground group-hover:text-white">
                    {listing.name}
                  </p>
                  <p className="truncate text-xs text-extra-muted-foreground">@{author.github}</p>
                </div>
              </div>
              <p className="line-clamp-2 min-h-[2.5rem] text-xs leading-relaxed text-muted-foreground">
                {listing.description}
              </p>
              <div className="mt-auto flex items-center justify-between pt-1 text-[11.5px] text-extra-muted-foreground">
                {reviewStatus && dotColor ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className={`h-1.5 w-1.5 rounded-full ${dotColor}`} aria-hidden />
                    {knownStatus
                      ? t(`plugins.detail.scorecard.reviewStatuses.${knownStatus}`)
                      : reviewStatus}
                  </span>
                ) : (
                  <span />
                )}
                <InstallCount count={count} />
              </div>
            </a>
          );
        })}
      </div>
    </section>
  );
}
