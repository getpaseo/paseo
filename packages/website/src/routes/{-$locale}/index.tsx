import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import { LandingPage } from "~/components/landing";
import { loadLandingData } from "~/components/landing/data";
import { getTranslator, routeLocale, useLocalizePath } from "~/i18n";
import { pageMeta } from "~/meta";

export const Route = createFileRoute("/{-$locale}/")({
  head: ({ params }) => {
    const locale = routeLocale(params);
    const t = getTranslator(locale);
    return pageMeta({
      title: t("home.metaTitle"),
      description: t("home.metaDescription"),
      path: "/",
      locale,
    });
  },
  loader: loadLandingData,
  component: Home,
});

// Trans reads the page language from context when it renders, so these elements can be hoisted.
const TITLE = <Trans i18nKey="home.title" components={{ br: <br /> }} />;
const SUBTITLE = (
  <Trans
    i18nKey="home.subtitle"
    components={{
      mobileBreak: <br className="sm:hidden" />,
      wideSpace: <span className="hidden sm:inline"> </span>,
      br: <br />,
    }}
  />
);

function BlogHeroEyebrow() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <Link
      to={localize("/blog/first-year-of-paseo")}
      className="group inline-flex max-w-full items-center gap-2 whitespace-nowrap rounded-full border border-hairline bg-surface-subtle px-3 py-1 text-xs text-muted-foreground transition-colors hover:border-hairline-strong hover:bg-surface-hover hover:text-foreground"
    >
      <span className="font-medium text-foreground">{t("home.announcement.tag")}</span>
      <span aria-hidden="true" className="h-3 w-px shrink-0 bg-hairline-strong" />
      <span className="truncate text-muted-foreground">{t("home.announcement.label")}</span>
      <ArrowRight
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0 text-extra-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
      />
    </Link>
  );
}

// BlogHeroEyebrow reads language and locale from context when it renders, so this element can be hoisted.
const HERO_EYEBROW = <BlogHeroEyebrow />;

function Home() {
  return (
    <LandingPage
      heroEyebrow={HERO_EYEBROW}
      title={TITLE}
      subtitle={SUBTITLE}
      data={Route.useLoaderData()}
    />
  );
}
