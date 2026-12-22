// What the /mistral-vibe page says beyond its hero. Every claim here comes from
// public-docs/providers/mistral-vibe.md, so change the two together.

import {
  ArrowRight,
  Brain,
  Gauge,
  History,
  KeyRound,
  MessageCircle,
  SquareSlash,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { FeatureCell, FeatureSection } from "~/components/landing-page";
import { HairlineGrid } from "~/components/page-frame";
import { useLocalizePath } from "~/i18n";

const DOCS_PATH = "/docs/providers/mistral-vibe";

const FEATURES = [
  { key: "signIn", icon: KeyRound },
  { key: "thinking", icon: Brain },
  { key: "questions", icon: MessageCircle },
  { key: "commands", icon: SquareSlash },
  { key: "sessions", icon: History },
  { key: "usage", icon: Gauge },
] as const;

export function MistralVibeDocsLink() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <div className="flex justify-center pt-4">
      <a
        href={localize(DOCS_PATH)}
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-accent-text"
      >
        {t("agentPages.mistral-vibe.docsLink")}
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </a>
    </div>
  );
}

export function MistralVibeDetails() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  const links = React.useMemo(
    () => [{ href: localize(DOCS_PATH), label: t("agentPages.mistral-vibe.docsLink") }],
    [localize, t],
  );
  return (
    <FeatureSection
      title={t("agentPages.mistral-vibe.details.title")}
      description={t("agentPages.mistral-vibe.details.description")}
      links={links}
    >
      <HairlineGrid columns="3">
        {FEATURES.map((feature) => (
          <FeatureCell
            key={feature.key}
            icon={feature.icon}
            title={t(`agentPages.mistral-vibe.details.${feature.key}Title`)}
            description={t(`agentPages.mistral-vibe.details.${feature.key}Description`)}
          />
        ))}
      </HairlineGrid>
    </FeatureSection>
  );
}
