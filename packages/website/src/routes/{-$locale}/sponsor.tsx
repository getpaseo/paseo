import { createFileRoute } from "@tanstack/react-router";
import { SiteShell } from "~/components/site-shell";
import { SponsorPaseoSection, SponsorTiersSection } from "~/components/sponsorship";
import { getContributors } from "~/get-contributors";
import { getTranslator, routeLocale } from "~/i18n";
import { pageMeta } from "~/meta";

export const Route = createFileRoute("/{-$locale}/sponsor")({
  head: ({ params }) => {
    const locale = routeLocale(params);
    const t = getTranslator(locale);
    return pageMeta({
      title: t("sponsor.metaTitle"),
      description: t("sponsor.metaDescription"),
      path: "/sponsor",
      locale,
    });
  },
  loader: () => ({ contributors: getContributors().catch(() => null) }),
  component: Sponsor,
});

function Sponsor() {
  const { contributors } = Route.useLoaderData();
  return (
    <SiteShell width="default" sponsors="sponsor-page">
      <div className="space-y-24">
        <SponsorPaseoSection contributors={contributors} />
        <SponsorTiersSection />
      </div>
    </SiteShell>
  );
}
