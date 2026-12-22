import { ArrowRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { HubLandingFlow } from "~/components/hub-flow";
import { PaseoHubLockup } from "~/components/paseo-brand";
import { QuietLink } from "~/components/quiet-link";
import { PICTURE_GAP_CLASS, Section, SectionHead } from "~/components/section";
import { useLocalizePath } from "~/i18n";
import { PRIMARY_CTA_CLASS } from "./downloads";

export function HubSection() {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return (
    <Section labelledBy="hub-section-heading">
      <PaseoHubLockup size="display" className="mb-5.5 h-7 w-auto text-foreground" />
      <SectionHead
        id="hub-section-heading"
        title={t("landing.hubSection.title")}
        description={t("landing.hubSection.description")}
      />
      <div className={PICTURE_GAP_CLASS}>
        <HubLandingFlow />
      </div>
      <div className="mt-7 flex flex-wrap items-center gap-x-6 gap-y-4">
        <a href={localize("/hub")} className={PRIMARY_CTA_CLASS}>
          {t("landing.hubSection.exploreCta")}
          <ArrowRight className="size-4" aria-hidden="true" />
        </a>
        <QuietLink href={localize("/docs/hub")}>{t("landing.hubSection.docsCta")}</QuietLink>
      </div>
    </Section>
  );
}
