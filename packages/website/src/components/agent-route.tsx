import { useLoaderData } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { LandingPage, type LandingPageProps } from "~/components/landing-page";
import type { Contributors } from "~/contributors";
import { type AgentPageSlug, getAgentPage } from "~/data/agent-pages";
import { getContributors } from "~/get-contributors";
import { getTranslator, routeLocale } from "~/i18n";
import { pageMeta } from "~/meta";
import { getPluginCount } from "~/plugins";

export function agentRouteOptions(
  slug: AgentPageSlug,
  slots?: Pick<LandingPageProps, "heroNote" | "details">,
) {
  return {
    head: ({ params }: { params: { locale?: string } }) => {
      const locale = routeLocale(params);
      const page = getAgentPage(slug, getTranslator(locale));
      return pageMeta({
        title: page.metaTitle,
        description: page.metaDescription,
        path: `/${slug}`,
        locale,
      });
    },
    loader: () => ({
      pluginCount: getPluginCount().catch(() => null),
      contributors: getContributors().catch(() => null),
    }),
    component: function AgentLandingPage() {
      const { t } = useTranslation();
      const { pluginCount, contributors } = useLoaderData({ strict: false }) as {
        pluginCount: Promise<number | null>;
        contributors: Promise<Contributors | null>;
      };
      const page = getAgentPage(slug, t);
      return (
        <LandingPage
          title={page.title}
          subtitle={page.subtitle}
          pluginCount={pluginCount}
          contributors={contributors}
          heroNote={slots?.heroNote}
          details={slots?.details}
        />
      );
    },
  };
}
