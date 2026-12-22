// What the /mistral-vibe page says beyond its hero. Every claim here comes from
// public-docs/providers/mistral-vibe.md, so change the two together.

import { Brain, Gauge, History, KeyRound, MessageCircle, SquareSlash } from "lucide-react";
import { useTranslation } from "react-i18next";
import { QuietLink } from "~/components/quiet-link";
import { PICTURE_GAP_CLASS, Point, PointGrid, Section, SectionHead } from "~/components/section";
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
  return <QuietLink href={localize(DOCS_PATH)}>{t("agentPages.mistral-vibe.docsLink")}</QuietLink>;
}

export function MistralVibeDetails() {
  const { t } = useTranslation();
  return (
    <Section labelledBy="mistral-vibe-heading">
      <SectionHead
        id="mistral-vibe-heading"
        title={t("agentPages.mistral-vibe.details.title")}
        description={t("agentPages.mistral-vibe.details.description")}
      >
        <MistralVibeDocsLink />
      </SectionHead>
      <div className={PICTURE_GAP_CLASS}>
        <PointGrid>
          {FEATURES.map((feature) => (
            <Point
              key={feature.key}
              icon={feature.icon}
              title={t(`agentPages.mistral-vibe.details.${feature.key}Title`)}
              description={t(`agentPages.mistral-vibe.details.${feature.key}Description`)}
            />
          ))}
        </PointGrid>
      </div>
    </Section>
  );
}
