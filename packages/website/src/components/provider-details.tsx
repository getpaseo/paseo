// Shared layout for built-in provider details on /<slug> landing pages.

import type { ParseKeys } from "i18next";
import type { LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { QuietLink } from "~/components/quiet-link";
import { PICTURE_GAP_CLASS, Point, PointGrid, Section, SectionHead } from "~/components/section";
import { useLocalizePath } from "~/i18n";

export interface ProviderDetailFeature {
  readonly icon: LucideIcon;
  readonly titleKey: ParseKeys;
  readonly descriptionKey: ParseKeys;
}

export function ProviderDocsLink({
  docsPath,
  labelKey,
}: {
  docsPath: string;
  labelKey: ParseKeys;
}) {
  const { t } = useTranslation();
  const localize = useLocalizePath();
  return <QuietLink href={localize(docsPath)}>{t(labelKey)}</QuietLink>;
}

export function ProviderDetails({
  docsPath,
  docsLinkKey,
  titleKey,
  descriptionKey,
  features,
}: {
  docsPath: string;
  docsLinkKey: ParseKeys;
  titleKey: ParseKeys;
  descriptionKey: ParseKeys;
  features: readonly ProviderDetailFeature[];
}) {
  const { t } = useTranslation();
  return (
    <Section>
      <SectionHead title={t(titleKey)} description={t(descriptionKey)}>
        <ProviderDocsLink docsPath={docsPath} labelKey={docsLinkKey} />
      </SectionHead>
      <div className={PICTURE_GAP_CLASS}>
        <PointGrid>
          {features.map((feature) => (
            <Point
              key={feature.titleKey}
              icon={feature.icon}
              title={t(feature.titleKey)}
              description={t(feature.descriptionKey)}
            />
          ))}
        </PointGrid>
      </div>
    </Section>
  );
}
