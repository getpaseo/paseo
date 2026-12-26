import { FileDiff, Files, GitPullRequest, Plus, Puzzle, X } from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";
import { HOMEPAGE_PR } from "../homepage-pr";
import { RELEASE_RADAR } from "../release-radar";

function Tab({ active, children }: { active: boolean; children: React.ReactNode }) {
  return (
    <span
      className={`flex h-[32px] shrink-0 items-center gap-[5px] rounded-[6px] px-[8px] text-[14px] whitespace-nowrap tabular-nums ${
        active ? "bg-mock-sidebar-selected text-mock-fg" : "text-mock-fg-muted"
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
    <div className="flex shrink-0 items-center h-[50px] gap-[20px] bg-mock-sidebar pl-[6px] pt-[6px] pr-[16px]">
      <div
        className={`flex min-w-0 flex-1 items-center gap-[4px] overflow-hidden ${
          onPlugin ? "justify-end" : ""
        }`}
      >
        <Tab active={false}>
          <Files size={14} strokeWidth={1.8} />
          {t("landing.mockup.app.files")}
        </Tab>
        <Tab active={!onPlugin}>
          <FileDiff size={14} strokeWidth={1.8} />
          {t("landing.mockup.app.changes")}
        </Tab>
        <Tab active={false}>
          <GitPullRequest size={14} strokeWidth={1.8} />
          {HOMEPAGE_PR.number}
        </Tab>
        {onPlugin ? (
          <Tab active>
            <Puzzle size={14} strokeWidth={1.8} />
            {RELEASE_RADAR}
          </Tab>
        ) : null}
      </div>
      <Plus size={20} className="shrink-0 text-mock-fg-muted" />
      <X size={18} className="shrink-0 text-mock-fg-muted" strokeWidth={1.9} />
    </div>
  );
}
