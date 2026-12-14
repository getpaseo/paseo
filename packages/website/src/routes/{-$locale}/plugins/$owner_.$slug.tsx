import { createFileRoute, notFound } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { CodeBlock } from "~/components/code-block";
import { SiteShell } from "~/components/site-shell";
import { UntranslatedNotice } from "~/components/untranslated-notice";
import { getTranslator, routeLocale, useLocale, useLocalizePath } from "~/i18n";
import { pageMeta } from "~/meta";
import {
  firstMediaImage,
  getAuthor,
  getRegistry,
  getRegistryPlugin,
  installCommand,
  pluginAuthorCount,
  pluginListing,
  pluginLocalizedMedia,
  pluginOverview,
  pluginOwner,
  pluginRevisions,
  readmeBody,
  selectRelatedPlugins,
} from "~/plugins";
import { AuthorAvatar, AuthorLink } from "~/plugins/author-link";
import { InstallCount } from "~/plugins/install-count";
import { MediaGallery } from "~/plugins/media-gallery";
import { PluginsNotFound } from "~/plugins/not-found";
import { PluginOverview } from "~/plugins/overview";
import { PluginActionsMenu, PluginDetailSidebar } from "~/plugins/plugin-detail-sidebar";
import { PluginScorecard, ScorecardGlanceCard } from "~/plugins/plugin-scorecard";
import { PluginTile } from "~/plugins/plugin-tile";
import { PluginUpdates } from "~/plugins/plugin-updates";
import { RelatedPlugins } from "~/plugins/related-plugins";
import "~/styles.css";

type PluginDetailTab = "overview" | "scorecard" | "updates";

export const Route = createFileRoute("/{-$locale}/plugins/$owner_/$slug")({
  loader: async ({ params }) => {
    const [registry, plugin] = await Promise.all([
      getRegistry(),
      getRegistryPlugin({ data: `${params.owner}/${params.slug}` }),
    ]);
    if (!plugin) throw notFound();
    const installsById = Object.fromEntries(
      Object.entries(registry.installs).map(([id, counts]) => [id, counts.all]),
    );
    const related = selectRelatedPlugins(registry.plugins, plugin, 6, installsById);
    const authorPluginCount = pluginAuthorCount(registry.plugins, pluginOwner(plugin));
    return {
      plugin,
      categories: registry.categories,
      installs: installsById[plugin.id] ?? plugin.installs ?? 0,
      now: registry.now,
      reviewPolicyUrl: registry.reviewPolicyUrl,
      authorPluginCount,
      related,
      relatedInstalls: Object.fromEntries(
        related.map((item) => [item.id, installsById[item.id] ?? item.installs ?? 0]),
      ),
    };
  },
  head: ({ params, loaderData }) => {
    const locale = routeLocale(params);
    const t = getTranslator(locale);
    const path = `/plugins/${params.owner}/${params.slug}`;
    if (!loaderData)
      return pageMeta({
        title: t("plugins.meta.pluginNotFoundTitle"),
        description: t("plugins.meta.pluginNotFoundDescription"),
        path,
        locale,
      });
    const listing = pluginListing(loaderData.plugin, locale);
    return pageMeta({
      title: t("plugins.meta.pluginTitle", { name: listing.name }),
      description: listing.description,
      path,
      locale,
      image: firstMediaImage(loaderData.plugin, locale),
    });
  },
  component: PluginPage,
  notFoundComponent: () => <PluginsNotFound kind="plugin" />,
});

function TabButton({
  id,
  label,
  selected,
  badge,
  dot,
  onSelect,
}: {
  id: PluginDetailTab;
  label: string;
  selected: boolean;
  badge?: number;
  dot?: boolean;
  onSelect(tab: PluginDetailTab): void;
}) {
  const handleClick = useCallback(() => onSelect(id), [id, onSelect]);
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={handleClick}
      className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[13px] font-medium transition-colors ${
        selected
          ? "bg-surface-active text-foreground"
          : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {label}
      {dot ? <span className="h-1.5 w-1.5 rounded-full bg-dot-warning" aria-hidden /> : null}
      {badge !== undefined ? (
        <span
          className={`rounded-full px-1.5 py-0.5 text-[11px] tabular-nums ${
            selected ? "bg-primary/25 text-accent-text" : "bg-surface-hover text-muted-foreground"
          }`}
        >
          {badge}
        </span>
      ) : null}
    </button>
  );
}

function PluginPage() {
  const {
    plugin,
    categories,
    installs,
    now,
    reviewPolicyUrl,
    authorPluginCount,
    related,
    relatedInstalls,
  } = Route.useLoaderData();
  const { t } = useTranslation();
  const locale = useLocale();
  const localize = useLocalizePath();
  const [activeTab, setActiveTab] = useState<PluginDetailTab>("overview");
  const openScorecard = useCallback(() => setActiveTab("scorecard"), []);
  const listing = pluginListing(plugin, locale);
  const overview = pluginOverview(plugin, locale);
  const author = getAuthor(plugin);
  const revisionCount = pluginRevisions(plugin).length;
  const hasReviewNotes = (plugin.review?.notes.length ?? 0) > 0;

  let tabPanel: React.ReactNode;
  if (activeTab === "scorecard") {
    tabPanel = <PluginScorecard plugin={plugin} reviewPolicyUrl={reviewPolicyUrl} />;
  } else if (activeTab === "updates") {
    tabPanel = <PluginUpdates plugin={plugin} />;
  } else {
    tabPanel = (
      <div>
        <UntranslatedNotice
          contentLocale={overview.locale}
          message={t("plugins.untranslatedOverview")}
        />
        <PluginOverview lang={overview.locale}>{readmeBody(overview.raw)}</PluginOverview>
      </div>
    );
  }

  return (
    <SiteShell width="default">
      <a
        href={localize("/plugins")}
        className="inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        ← {t("plugins.back")}
      </a>

      <div className="mt-4 flex items-center gap-3.5">
        <PluginTile plugin={plugin} size="lg" />
        <div className="min-w-0">
          <h1 className="text-3xl font-medium tracking-tight">{listing.name}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            <AuthorLink
              author={author}
              className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground"
            >
              <AuthorAvatar author={author} size="xs" />
              <span>{author.name}</span>
            </AuthorLink>
            <span aria-hidden className="text-extra-muted-foreground">
              ·
            </span>
            <span className="font-medium text-foreground">
              <InstallCount count={installs} />
            </span>
          </div>
        </div>
      </div>

      <p className="mt-4 text-lg leading-relaxed text-muted-foreground">{listing.description}</p>

      <div className="mt-6 flex flex-wrap items-center gap-3">
        <div className="w-fit max-w-full">
          <CodeBlock size="sm">{installCommand(plugin)}</CodeBlock>
        </div>
        <PluginActionsMenu plugin={plugin} />
      </div>

      <MediaGallery name={listing.name} media={pluginLocalizedMedia(plugin, locale)} />

      <div className="mt-10 border-t border-hairline pt-8">
        <div className="mb-5 lg:hidden">
          <ScorecardGlanceCard
            plugin={plugin}
            active={activeTab === "scorecard"}
            inline
            onOpenScorecard={openScorecard}
          />
        </div>
        <div className="grid grid-cols-1 items-start gap-10 lg:grid-cols-[minmax(0,1fr)_300px] lg:gap-11">
          <div className="min-w-0">
            <div
              role="tablist"
              aria-label={listing.name}
              className="mb-6 inline-flex items-center gap-1 rounded-full border border-hairline bg-card p-1"
            >
              <TabButton
                id="overview"
                label={t("plugins.detail.tabs.overview")}
                selected={activeTab === "overview"}
                onSelect={setActiveTab}
              />
              <TabButton
                id="scorecard"
                label={t("plugins.detail.tabs.scorecard")}
                selected={activeTab === "scorecard"}
                dot={hasReviewNotes}
                onSelect={setActiveTab}
              />
              <TabButton
                id="updates"
                label={t("plugins.detail.tabs.updates")}
                selected={activeTab === "updates"}
                badge={revisionCount}
                onSelect={setActiveTab}
              />
            </div>

            {tabPanel}
          </div>

          <PluginDetailSidebar
            plugin={plugin}
            categories={categories}
            now={now}
            authorPluginCount={authorPluginCount}
            scorecardActive={activeTab === "scorecard"}
            onOpenScorecard={openScorecard}
          />
        </div>
      </div>

      <RelatedPlugins plugins={related} installs={relatedInstalls} />
    </SiteShell>
  );
}
