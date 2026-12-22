import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { MobileChat, MobileDiff, MobileSidebar, PhoneFrame } from "~/components/mockup";
import { Section, SectionHead } from "~/components/section";

const PERSPECTIVE: CSSProperties = { perspective: 1600 };
const TURNED_RIGHT: CSSProperties = { transform: "rotateY(18deg) scale(0.95)" };
const TURNED_LEFT: CSSProperties = { transform: "rotateY(-18deg) scale(0.95)" };

const SIDE_CLASS = "w-[160px] shrink-0 sm:w-auto sm:max-w-[300px] sm:flex-1";

/** Three screens of the phone app side by side, the outer two turned in toward the middle one. */
export function PhonesSection() {
  const { t } = useTranslation();
  return (
    <Section labelledBy="phones-heading">
      <SectionHead
        id="phones-heading"
        align="center"
        title={t("landing.showcase.heading")}
        description={t("landing.showcase.subheading")}
      />
      {/* A narrow screen fits one phone, so the outer two sit partly behind it. */}
      <div
        style={PERSPECTIVE}
        className="mt-12 flex items-center justify-center sm:gap-4 lg:mt-16 lg:gap-5"
      >
        <div
          role="img"
          aria-label={t("landing.showcase.sidebarLabel")}
          style={TURNED_RIGHT}
          className={`-mr-16 sm:mr-0 ${SIDE_CLASS}`}
        >
          <PhoneFrame time="18:54">
            <MobileSidebar />
          </PhoneFrame>
        </div>
        <div
          role="img"
          aria-label={t("landing.showcase.chatLabel")}
          className="relative z-10 w-[220px] shrink-0 sm:w-auto sm:max-w-[300px] sm:flex-1"
        >
          <PhoneFrame time="18:53">
            <MobileChat />
          </PhoneFrame>
        </div>
        <div
          role="img"
          aria-label={t("landing.showcase.diffLabel")}
          style={TURNED_LEFT}
          className={`-ml-16 sm:ml-0 ${SIDE_CLASS}`}
        >
          <PhoneFrame time="18:55">
            <MobileDiff />
          </PhoneFrame>
        </div>
      </div>
    </Section>
  );
}
