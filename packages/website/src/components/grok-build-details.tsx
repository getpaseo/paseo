// What the /grok page says beyond its hero. Every claim here comes from
// public-docs/providers/grok.md, so change the two together.

import { Brain, Gauge, GitFork, KeyRound, MessageCircle, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { QuietLink } from "~/components/quiet-link";
import { PICTURE_GAP_CLASS, Point, PointGrid, Section, SectionHead } from "~/components/section";
import { useLocalizePath } from "~/i18n";

const DOCS_PATH = "/docs/providers/grok";

const FEATURES = [
  { key: "signIn", icon: KeyRound },
  { key: "models", icon: Brain },
  { key: "prompts", icon: MessageCircle },
  { key: "subagents", icon: GitFork },
  { key: "updates", icon: RefreshCw },
  { key: "usage", icon: Gauge },
] as const;

export function GrokBuildDocsLink() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return <QuietLink href={localize(DOCS_PATH)}>{t("agentPages.grok.docsLink")}</QuietLink>;
}

export function GrokBuildDetails() {
  const { t } = useTranslation();
  return (
    <Section>
      <SectionHead
        title={t("agentPages.grok.details.title")}
        description={t("agentPages.grok.details.description")}
      >
        <GrokBuildDocsLink />
      </SectionHead>
      <div className={PICTURE_GAP_CLASS}>
        <PointGrid>
          {FEATURES.map((feature) => (
            <Point
              key={feature.key}
              icon={feature.icon}
              title={t(`agentPages.grok.details.${feature.key}Title`)}
              description={t(`agentPages.grok.details.${feature.key}Description`)}
            />
          ))}
        </PointGrid>
      </div>
    </Section>
  );
}
