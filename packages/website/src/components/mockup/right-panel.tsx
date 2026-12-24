import {
  CircleCheck,
  ChevronDown,
  ExternalLink,
  FileDiff,
  Files,
  GitPullRequest,
  PanelRight,
  Puzzle,
  RefreshCw,
} from "lucide-react";
import type { TFunction } from "i18next";
import type * as React from "react";
import { useTranslation } from "react-i18next";
import { ChangesBranchRow, ChangesCommitsRow, ChangesScopeRow, ExplorerChangesTree } from "./diff";
import { RIGHT_PANEL_W, RIGHT_PANEL_WIDE_W, TABBAR_H, TITLEBAR_H } from "./geometry";
import { HOMEPAGE_PR } from "./homepage-pr";
import { useSceneClock } from "./player";
import { failingCheckListed } from "./plugin-build";
import { RELEASE_RADAR, ReleaseRadar } from "./release-radar";

const TABBAR_STYLE = { height: TITLEBAR_H };
const SUBHEADER_STYLE = { height: TABBAR_H };

export type PanelId = "changes" | "ship" | "plugin";

/** How wide the docked panel is for what it shows. Only the file tree fits the narrow width. */
export function panelWidth(panel: PanelId): number {
  return panel === "changes" ? RIGHT_PANEL_W : RIGHT_PANEL_WIDE_W;
}

const PANEL_STYLES: Record<PanelId, { width: number }> = {
  changes: { width: panelWidth("changes") },
  ship: { width: panelWidth("ship") },
  plugin: { width: panelWidth("plugin") },
};

interface PanelTab {
  label: string;
  icon: React.ReactNode;
}

function PanelTabs({ tabs, active }: { tabs: PanelTab[]; active: number }) {
  return (
    <div
      className="flex shrink-0 items-center gap-[4px] border-b border-mock-border px-[8px]"
      style={TABBAR_STYLE}
    >
      {tabs.map((tab, index) => (
        <span
          key={tab.label}
          className={`flex items-center gap-[6px] rounded-[6px] px-[9px] py-[3px] text-[12px] ${
            index === active ? "bg-mock-surface2 text-mock-fg" : "text-mock-fg-muted"
          }`}
        >
          {tab.icon}
          {tab.label}
        </span>
      ))}
      <span className="flex-1" />
      <span className="flex size-[24px] items-center justify-center text-mock-fg-muted">
        <PanelRight size={14} />
      </span>
    </div>
  );
}

function PanelShell({
  panel,
  tabs,
  active,
  children,
}: {
  panel: PanelId;
  tabs: PanelTab[];
  active: number;
  children: React.ReactNode;
}) {
  return (
    <div
      className="flex h-full shrink-0 flex-col overflow-hidden bg-mock-sidebar"
      style={PANEL_STYLES[panel]}
    >
      <PanelTabs tabs={tabs} active={active} />
      {children}
    </div>
  );
}

const PR_TAB_GLYPH = <GitPullRequest size={12} />;
const CHANGES_TAB_GLYPH = <FileDiff size={12} />;
const FILES_TAB_GLYPH = <Files size={12} />;

// --- Changes ---------------------------------------------------------------

function changesTabs(t: TFunction): PanelTab[] {
  return [
    { label: t("landing.mockup.app.files"), icon: FILES_TAB_GLYPH },
    { label: t("landing.mockup.app.changes"), icon: CHANGES_TAB_GLYPH },
    { label: HOMEPAGE_PR.number, icon: PR_TAB_GLYPH },
  ];
}

function ChangesPanel({ selectedFile }: { selectedFile?: string }) {
  const { t } = useTranslation();
  return (
    <PanelShell panel="changes" tabs={changesTabs(t)} active={1}>
      <ChangesBranchRow />
      <ChangesScopeRow />
      <ExplorerChangesTree selectedFile={selectedFile} />
      <ChangesCommitsRow />
    </PanelShell>
  );
}

// --- Ship (GitHub PR checks) ------------------------------------------------

const CHECKS: { name: string; context: string; time: string }[] = [
  { name: "changes", context: "CI", time: "11s" },
  { name: "setup", context: "Docker", time: "5s" },
  { name: "build", context: "Docker", time: "16m 18s" },
  { name: "format", context: "CI", time: "1m 23s" },
  { name: "build-desktop-darwin", context: "Nix", time: "6m 40s" },
  { name: "lint", context: "CI", time: "1m 43s" },
  { name: "typecheck", context: "CI", time: "2m 19s" },
  { name: "server-tests (ubuntu-latest)", context: "CI", time: "7m 15s" },
  { name: "app-tests (macos)", context: "CI", time: "5m 02s" },
];

function CheckGlyph() {
  return <CircleCheck size={14} className="shrink-0 text-mock-success" />;
}

function ShipPanel() {
  const { t } = useTranslation();
  return (
    <PanelShell panel="ship" tabs={changesTabs(t)} active={2}>
      <div
        className="flex shrink-0 items-center border-b border-mock-border px-[16px]"
        style={SUBHEADER_STYLE}
      >
        <span className="flex items-center gap-[6px] text-[12px] text-mock-fg-muted">
          <ExternalLink size={13} />
          {t("landing.mockup.app.viewPr")}
        </span>
        <span className="flex-1" />
        <RefreshCw size={13} className="text-mock-fg-muted" />
      </div>

      <div className="px-[16px] pt-[13px] pb-[11px]">
        <div className="text-[13.5px] leading-[18px] text-mock-fg">
          {HOMEPAGE_PR.title} <span className="text-mock-fg-muted">#{HOMEPAGE_PR.number}</span>
        </div>
        <div className="flex items-center gap-[7px] pt-[6px] text-[11.5px]">
          <span className="flex items-center gap-[5px] text-mock-success">
            <GitPullRequest size={12} />
            {t("landing.mockup.app.prOpen")}
          </span>
          <span className="text-mock-fg-muted">getpaseo/paseo</span>
        </div>
      </div>

      <div className="flex items-center gap-[11px] bg-mock-surface1 px-[16px] py-[11px]">
        <CheckGlyph />
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium text-mock-fg">
            {t("landing.mockup.app.checksPassed")}
          </span>
          <span className="block text-[11px] text-mock-fg-muted">
            {t("landing.mockup.app.checksDetail", { successful: 9, skipped: 13 })}
          </span>
        </span>
        <ChevronDown size={14} className="text-mock-fg-muted" />
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        <div className="flex items-center gap-[6px] px-[16px] pt-[11px] pb-[4px] text-[11.5px] text-mock-fg-muted">
          {t("landing.mockup.app.successfulChecks", { count: 9 })}
          <ChevronDown size={12} />
        </div>
        {CHECKS.map((check) => (
          <div key={check.name} className="flex items-center gap-[9px] px-[16px] py-[5px]">
            <CheckGlyph />
            <span className="shrink-0 truncate text-[12.5px] text-mock-fg">{check.name}</span>
            <span className="text-[11px] text-mock-fg-muted">{check.context}</span>
            <span className="flex-1" />
            <span className="shrink-0 text-[11px] tabular-nums text-mock-fg-muted">
              {check.time}
            </span>
          </div>
        ))}
        <div className="flex items-center gap-[6px] px-[16px] pt-[13px] pb-[4px] text-[11.5px] text-mock-fg-muted">
          <ChevronDown size={12} />
          {t("landing.mockup.app.activity")}
        </div>
        <div className="px-[16px] pt-[2px] text-[12px] text-mock-fg-muted">
          {t("landing.mockup.app.noActivity")}
        </div>
      </div>
    </PanelShell>
  );
}

// --- Plugins ----------------------------------------------------------------

const PLUGIN_TAB: PanelTab = { label: RELEASE_RADAR, icon: <Puzzle size={12} /> };

function pluginTabs(t: TFunction): PanelTab[] {
  return [...changesTabs(t), PLUGIN_TAB];
}

function PluginDashboard() {
  const { t } = useTranslation();
  const failingListed = useSceneClock("extend", failingCheckListed);
  return (
    <PanelShell panel="plugin" tabs={pluginTabs(t)} active={3}>
      <ReleaseRadar failingListed={failingListed} />
    </PanelShell>
  );
}

export function RightPanel({ panel }: { panel: PanelId }) {
  if (panel === "ship") return <ShipPanel />;
  if (panel === "plugin") return <PluginDashboard />;
  return <ChangesPanel />;
}
