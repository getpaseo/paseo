import { getRouteApi } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { LandingPage, type LandingPageProps } from "~/components/landing";
import { loadLandingData } from "~/components/landing/data";
import { type AgentPageSlug, getAgentPage } from "~/data/agent-pages";
import { getTranslator, routeLocale } from "~/i18n";
import { pageMeta } from "~/meta";

export function agentRouteOptions(
  slug: AgentPageSlug,
  slots?: Pick<LandingPageProps, "heroNote" | "details">,
) {
  const route = getRouteApi(`/{-$locale}/${slug}`);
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
    loader: loadLandingData,
    component: function AgentLandingPage() {
      const { t } = useTranslation();
      const page = getAgentPage(slug, t);
      return (
        <LandingPage
          title={page.title}
          subtitle={page.subtitle}
          data={route.useLoaderData()}
          heroNote={slots?.heroNote}
          details={slots?.details}
        />
      );
    },
  };
}
