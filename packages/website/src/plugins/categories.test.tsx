import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { getTranslator, LocaleProvider } from "~/i18n";
import {
  categoryDescription,
  categoryLabel,
  FALLBACK_CATEGORIES,
  findCategory,
  getCategory,
  resolveCategories,
  type PluginCategory,
} from "./categories";
import { PluginRankRow } from "./plugin-card";
import { PluginDetailSidebar } from "./plugin-detail-sidebar";
import type { PluginDetail } from "./registry";

const DYNAMIC_CATEGORIES: PluginCategory[] = [
  { slug: "themes", label: "Themes" },
  {
    slug: "workflows",
    label: "Workflows",
    description: "Automate multi-step tasks across workspaces.",
  },
];

const pluginDetail: PluginDetail = {
  id: "acme/flow",
  name: "Flow",
  description: "Workflow automation plugin",
  categories: ["workflows", "themes"],
  author: { github: "acme" },
  repository: { url: "https://github.com/acme/flow" },
  artifact: {
    kind: "npm",
    package: "paseo-flow",
    version: "1.0.0",
    resolved: "https://registry.npmjs.org/paseo-flow.tgz",
    integrity: "sha512-YWJj",
  },
  media: [],
  submittedAt: "2026-10-03",
  reviewedAt: "2026-10-03",
  updatedAt: "2026-10-03",
  publishedAt: "2026-10-03",
  installs: 12,
  readme: "# Flow",
};

const noop = () => undefined;

async function renderOnPage(element: ReactElement, path = "/") {
  const rootRoute = createRootRoute();
  const localeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/{-$locale}",
    component: () => <LocaleProvider>{element}</LocaleProvider>,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([localeRoute]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  return renderToStaticMarkup(<RouterProvider router={router} />);
}

describe("dynamic plugin categories", () => {
  it("uses categories from index.categories and falls back when absent or empty", () => {
    expect(resolveCategories(DYNAMIC_CATEGORIES)).toEqual(DYNAMIC_CATEGORIES);
    expect(resolveCategories(undefined)).toEqual(FALLBACK_CATEGORIES);
    expect(resolveCategories([])).toEqual(FALLBACK_CATEGORIES);
    expect(
      resolveCategories([
        { slug: "tools&helpers", label: "Unsafe &" },
        { slug: "foo/bar", label: "Unsafe /" },
        { slug: "workflows", label: "Workflows" },
      ]),
    ).toEqual([{ slug: "workflows", label: "Workflows" }]);
    expect(resolveCategories([{ slug: "bad&slug", label: "Bad" }])).toEqual(FALLBACK_CATEGORIES);

    expect(getCategory("workflows", DYNAMIC_CATEGORIES)).toBe("workflows");
    expect(getCategory("unknown", DYNAMIC_CATEGORIES)).toBeNull();
    expect(findCategory("workflows", DYNAMIC_CATEGORIES)).toEqual(DYNAMIC_CATEGORIES[1]);
  });

  it("uses site translations for known categories and registry copy for new ones", () => {
    const en = getTranslator("en");
    const zh = getTranslator("zh-CN");
    expect(categoryLabel(DYNAMIC_CATEGORIES[0], en)).toBe("Themes");
    expect(categoryLabel(DYNAMIC_CATEGORIES[0], zh)).toBe("主题");
    expect(categoryLabel(DYNAMIC_CATEGORIES[1], en)).toBe("Workflows");
    expect(categoryLabel(DYNAMIC_CATEGORIES[1], zh)).toBe("Workflows");
    expect(categoryDescription(DYNAMIC_CATEGORIES[1], en)).toBe(
      "Automate multi-step tasks across workspaces.",
    );
  });

  it("renders dynamic categories in PluginDetailSidebar and PluginRankRow", async () => {
    const sidebarHtml = await renderOnPage(
      <PluginDetailSidebar
        plugin={pluginDetail}
        categories={DYNAMIC_CATEGORIES}
        now="2026-10-04T00:00:00.000Z"
        authorPluginCount={1}
        scorecardActive={false}
        onOpenScorecard={noop}
      />,
    );
    expect(sidebarHtml).toContain('href="/plugins/category/workflows"');
    expect(sidebarHtml).toContain(">Workflows<");
    expect(sidebarHtml).toContain('href="/plugins/category/themes"');
    expect(sidebarHtml).toContain(">Themes<");

    const rowHtml = await renderOnPage(
      <PluginRankRow
        plugin={pluginDetail}
        categories={DYNAMIC_CATEGORIES}
        rank={1}
        installs={12}
      />,
    );
    expect(rowHtml).toContain(">Workflows<");
  });
});
