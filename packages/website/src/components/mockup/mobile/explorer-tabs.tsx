import { FileDiff, Files, GitPullRequest, Puzzle, X } from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";
import { HOMEPAGE_PR } from "../homepage-pr";
import { RELEASE_RADAR } from "../release-radar";

function Tab({ active, children }: { active: boolean; children: React.ReactNode }) {
  return (
    <span
      className={`flex shrink-0 items-center gap-[7px] rounded-[8px] px-[10px] py-[6px] text-[16px] whitespace-nowrap tabular-nums ${
        active ? "bg-mock-surface2 text-mock-fg" : "text-mock-fg-muted"
      }`}
    >
      {children}
    </span>
  );
}

/**
 * The header of the phone's explorer. An installed plugin adds its tab at the end, and the strip is
 * then scrolled to it, so the first tab runs off the left edge.
 */
export function MobileExplorerTabs({ active }: { active: "changes" | "plugin" }) {
  const { t } = useTranslation();
  const onPlugin = active === "plugin";
  return (
    <div className="flex shrink-0 items-center gap-[12px] pt-[4px] pr-[18px] pb-[14px]">
      <div
        className={`flex min-w-0 flex-1 items-center gap-[5px] overflow-hidden ${
          onPlugin ? "justify-end" : "pl-[18px]"
        }`}
      >
        <Tab active={false}>
          <Files size={17} strokeWidth={1.8} />
          {t("landing.mockup.app.files")}
        </Tab>
        <Tab active={!onPlugin}>
          <FileDiff size={17} strokeWidth={1.8} />
          {t("landing.mockup.app.changes")}
        </Tab>
        <Tab active={false}>
          <GitPullRequest size={17} strokeWidth={1.8} />
          {HOMEPAGE_PR.number}
        </Tab>
        {onPlugin ? (
          <Tab active>
            <Puzzle size={17} strokeWidth={1.8} />
            {RELEASE_RADAR}
          </Tab>
        ) : null}
      </div>
      <X size={22} className="shrink-0 text-mock-fg-muted" strokeWidth={1.9} />
    </div>
  );
}
