import { createFileRoute, notFound } from "@tanstack/react-router";
import { useMemo } from "react";
import { getTranslator, routeLocale } from "~/i18n";
import { pageMeta } from "~/meta";
import { categoryDescription, categoryLabel, findCategory, getRegistry } from "~/plugins";
import { BrowsePage } from "~/plugins/browse-page";
import {
  type BrowseQuery,
  DEFAULT_WINDOW,
  parseSearchTerm,
  parseSort,
  parseWindow,
} from "~/plugins/links";
import { PluginsNotFound } from "~/plugins/not-found";
import "~/styles.css";

export const Route = createFileRoute("/{-$locale}/plugins/category/$slug")({
  validateSearch: (search: Record<string, unknown>): Omit<Partial<BrowseQuery>, "category"> => ({
    sort: parseSort(search.sort),
    window: parseWindow(search.window),
    q: parseSearchTerm(search.q),
  }),
  loader: async ({ params }) => {
    const registry = await getRegistry();
    const category = findCategory(params.slug, registry.categories);
    if (!category) throw notFound();
    return { ...registry, category };
  },
  head: ({ params, loaderData }) => {
    const locale = routeLocale(params);
    const t = getTranslator(locale);
    const path = `/plugins/category/${params.slug}`;
    if (!loaderData)
      return pageMeta({
        title: t("plugins.meta.categoryNotFoundTitle"),
        description: t("plugins.meta.categoryNotFoundDescription"),
        path,
        locale,
      });
    return pageMeta({
      title: t("plugins.meta.categoryTitle", {
        category: categoryLabel(loaderData.category, t),
      }),
      description: categoryDescription(loaderData.category, t),
      path,
      locale,
    });
  },
  component: CategoryPage,
  notFoundComponent: () => <PluginsNotFound kind="category" />,
});

function CategoryPage() {
  const { plugins, categories, installs, now, category } = Route.useLoaderData();
  const search = Route.useSearch();
  const query = useMemo<BrowseQuery>(
    () => ({
      category: category.slug,
      sort: search.sort ?? "installs",
      window: search.window ?? DEFAULT_WINDOW,
      q: search.q,
    }),
    [category.slug, search.sort, search.window, search.q],
  );
  return (
    <BrowsePage
      plugins={plugins}
      categories={categories}
      installs={installs}
      now={now}
      query={query}
    />
  );
}
