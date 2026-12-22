import { useTranslation } from "react-i18next";
import { PICTURE_GAP_CLASS } from "~/components/section";
import { DownloadActions } from "./downloads";
import { Statement } from "./statement";

export function ClosingSection() {
  const { t } = useTranslation();
  return (
    <Statement
      id="closing-cta-heading"
      title={t("landing.closingCta.title")}
      description={t("landing.closingCta.description")}
      crop="low"
    >
      <div className={PICTURE_GAP_CLASS}>
        <DownloadActions align="center" />
      </div>
    </Statement>
  );
}
