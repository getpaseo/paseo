import { AnimatePresence, motion } from "framer-motion";
import {
  CalendarClock,
  CircleCheck,
  CircleHelp,
  GitPullRequest,
  Archive,
  ChevronDown,
  FolderPlus,
  PanelLeft,
  Plus,
  Puzzle,
  Search,
  Server,
  Settings,
  Settings2,
} from "lucide-react";
import type * as React from "react";
import { useMemo } from "react";
import { SidebarUsage } from "./sidebar-usage";
import { useTranslation } from "react-i18next";
import { SIDEBAR_W, TITLEBAR_H } from "./geometry";
import { HOMEPAGE_PR } from "./homepage-pr";
import { HostBadge, type RemoteHostId } from "./hosts";
import { PaseoMark } from "./icons";
import { FADE_IN, FADE_OUT } from "./motion";
import { DELEGATED_TASKS, tasksDelegated } from "./orchestration";
import { useSceneClock } from "./player";
import { pluginInstalled } from "./plugin-build";
import type { MockupStateId } from "./states";

const SIDEBAR_STYLE = { width: SIDEBAR_W };
const TITLEBAR_STYLE = { height: TITLEBAR_H };
const NAV_DEFAULT_LAYOUT = { height: 0 };
const NAV_EXTENDED_LAYOUT = { height: 32 };

// --- data -------------------------------------------------------------------

type Avatar =
  | { kind: "paseo" }
  | { kind: "blank-page" }
  | { kind: "tile"; letter: string; tile: string };

interface WorkspaceRow {
  id: string;
  title: string;
  avatar: Avatar;
  time: string;
  host?: RemoteHostId;
  pr?: string;
  passed?: boolean;
  selected?: boolean;
}

const PASEO: Avatar = { kind: "paseo" };
const BLANK_PAGE: Avatar = { kind: "blank-page" };

const PINNED_ROWS: WorkspaceRow[] = [
  {
    id: "pin-skills-dotfiles",
    title: "skills / dotfiles",
    avatar: { kind: "tile", letter: "S", tile: "bg-mock-tile-red" },
    time: "1h",
  },
];

const WORKING_ROWS: WorkspaceRow[] = [
  {
    id: "safe-area",
    title: "Fix commit safe area in emulators",
    avatar: PASEO,
    host: "mac-mini",
    time: "4m",
  },
  {
    id: "blank-page-typing",
    title: "Improve editor typing latency",
    avatar: BLANK_PAGE,
    time: "18m",
  },
];

const READY_TO_REVIEW_ROWS: WorkspaceRow[] = [
  {
    id: "lineage",
    title: "Paseo homepage",
    avatar: PASEO,
    host: "devbox",
    pr: HOMEPAGE_PR.number,
    passed: true,
    time: "now",
    selected: true,
  },
  {
    id: "blank-page-titles",
    title: "Add automatic page titles",
    avatar: BLANK_PAGE,
    pr: "761",
    passed: true,
    time: "12m",
  },
];

/** The workspaces the orchestrating agent created, one per delegated task. */
const DELEGATED_ROWS: WorkspaceRow[] = DELEGATED_TASKS.map((task) => ({
  id: task.id,
  title: task.title,
  avatar: PASEO,
  host: task.host,
  time: "now",
}));

const DONE_ROWS: WorkspaceRow[] = [
  { id: "beta", title: "Release v0.7.0-beta.2", avatar: PASEO, time: "2h" },
  {
    id: "blank-page-focus",
    title: "Preserve focus between pages",
    avatar: BLANK_PAGE,
    pr: "750",
    passed: true,
    time: "3h",
  },
  {
    id: "perms",
    title: "Design semantic permission system",
    avatar: PASEO,
    host: "devbox",
    pr: "3974",
    passed: true,
    time: "7h",
  },
];

// --- pieces -----------------------------------------------------------------

// Icons passed as props are hoisted so they are not rebuilt on every render.
const PLUGIN_ICON = <Puzzle size={16} />;
const WORKING_ICON = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    className="text-mock-dot-running"
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="11.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path d="M12 5a7 7 0 0 1 0 14Z" fill="currentColor" />
  </svg>
);
const READY_TO_REVIEW_ICON = <CircleCheck size={14} className="text-mock-dot-success" />;
const DONE_ICON = <CircleCheck size={14} className="text-mock-fg-muted" />;

function NavItem({
  icon,
  label,
  active,
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
}) {
  return (
    <div
      className={`flex h-[28px] items-center gap-[8px] rounded-[8px] px-[8px] text-[14px] text-mock-fg ${
        active ? "bg-mock-sidebar-selected" : ""
      }`}
    >
      <span className="text-mock-fg-muted">{icon}</span>
      {label}
    </div>
  );
}

function AvatarIcon({ avatar }: { avatar: Avatar }) {
  if (avatar.kind === "paseo") {
    return (
      <span className="flex size-[16px] items-center justify-center rounded-[5px] bg-black text-white">
        <PaseoMark size={14} />
      </span>
    );
  }
  if (avatar.kind === "blank-page") {
    return <img src="/blank-page.svg" alt="" className="size-[16px]" />;
  }
  return (
    <span
      className={`flex size-[16px] items-center justify-center rounded-[5px] text-[9px] font-semibold text-white ${avatar.tile}`}
    >
      {avatar.letter}
    </span>
  );
}

function RowMeta({ row }: { row: WorkspaceRow }) {
  const { t } = useTranslation();
  if (row.host || row.pr) {
    return (
      <span className="flex items-center gap-[6px] text-[12px] leading-[16px] text-mock-fg-muted">
        {row.host ? <HostBadge host={row.host} /> : null}
        {row.host && row.pr ? <span className="text-mock-fg-xmuted">·</span> : null}
        {row.pr ? (
          <span className="flex items-center gap-[4px]">
            <GitPullRequest size={12} className="shrink-0" />
            {row.pr}
          </span>
        ) : null}
        {row.passed ? (
          <>
            <span className="text-mock-fg-xmuted">·</span>
            <span className="flex items-center gap-[4px] text-mock-success">
              <CircleCheck size={12} className="shrink-0" />
              {t("landing.mockup.app.checksPassedShort")}
            </span>
          </>
        ) : null}
      </span>
    );
  }
  return null;
}

function Row({ row, status }: { row: WorkspaceRow; status?: "ready" | "working" }) {
  return (
    <motion.div
      layout="position"
      className={`mb-[2px] flex gap-[8px] rounded-[8px] py-[8px] pr-[10px] pl-[8px] ${row.selected ? "bg-mock-sidebar-selected" : ""}`}
    >
      <span className="relative mt-[2px] size-[16px] shrink-0">
        <AvatarIcon avatar={row.avatar} />
        {status && (
          <span
            className={`absolute -right-[2px] -bottom-[2px] size-[6px] rounded-full ring-2 ${row.selected ? "ring-mock-sidebar-selected" : "ring-mock-sidebar"} ${status === "ready" ? "bg-mock-dot-success" : "bg-mock-dot-running"}`}
          />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-[8px] leading-[20px]">
          <span className="min-w-0 flex-1 truncate text-[14px] text-mock-fg/76">{row.title}</span>
          <span className="shrink-0 text-[12px] text-mock-fg-xmuted">{row.time}</span>
        </span>
        <RowMeta row={row} />
      </span>
    </motion.div>
  );
}

function GroupHeader({ icon, label }: { icon: React.ReactNode; label: string }) {
  return (
    <div className="mb-[2px] flex h-[30px] items-center gap-[8px] pr-[7px] pl-[8px] text-mock-fg-muted">
      <span className="flex size-[16px] items-center justify-center">{icon}</span>
      <span className="text-[13px] leading-[16px] font-medium">{label}</span>
      <ChevronDown size={14} className="ml-auto" />
    </div>
  );
}

export function Sidebar({ state }: { state: MockupStateId }) {
  const { t } = useTranslation();
  // The plugin's item joins the nav when the plugin is installed, and each delegated workspace
  // joins Working when the orchestrator creates it.
  const pluginIsInstalled = useSceneClock("extend", pluginInstalled);
  const delegated = useSceneClock("orchestrate", tasksDelegated);
  const extending = state === "extend" && pluginIsInstalled;
  const workingRows = useMemo(
    () =>
      state === "orchestrate"
        ? [...DELEGATED_ROWS.slice(0, delegated), ...WORKING_ROWS]
        : WORKING_ROWS,
    [state, delegated],
  );

  return (
    <div
      className="flex shrink-0 flex-col overflow-hidden bg-mock-sidebar [&_.lucide]:stroke-[1.5]"
      style={SIDEBAR_STYLE}
    >
      {/* The sidebar is one full-height column with no header border of its own. */}
      <div
        className="flex shrink-0 items-center gap-[12px] pr-[14px] pb-px pl-[16px] text-mock-fg-muted"
        style={TITLEBAR_STYLE}
      >
        <div className="flex items-center gap-[8px]">
          <i className="block size-[12px] rounded-full bg-[#ff5f57]" />
          <i className="block size-[12px] rounded-full bg-[#febc2e]" />
          <i className="block size-[12px] rounded-full bg-[#28c840]" />
        </div>
        <PanelLeft size={16} />
        <span className="ml-auto flex items-center gap-[12px]">
          <Search size={16} />
          <Plus size={16} />
        </span>
      </div>

      <motion.div
        initial={false}
        animate={extending ? NAV_EXTENDED_LAYOUT : NAV_DEFAULT_LAYOUT}
        className="shrink-0 overflow-hidden px-[8px]"
      >
        <NavItem icon={PLUGIN_ICON} label="Release Radar" active />
      </motion.div>

      <div className="min-h-0 flex-1 overflow-hidden px-[8px] pt-[10px] [mask-image:linear-gradient(transparent,black_16px,black_calc(100%-12px),transparent)]">
        <div className="mb-[3px] flex h-[32px] items-center px-[8px] text-[12px] text-mock-fg-muted">
          {t("landing.mockup.app.pinned")}
        </div>
        {PINNED_ROWS.map((row) => (
          <Row key={row.id} row={row} />
        ))}

        <div className="-mx-[8px] mt-[10px] mb-[6px] flex h-[33px] items-center justify-between border-t border-mock-border pr-[15px] pl-[16px] text-[12px] text-mock-fg-muted">
          {t("landing.mockup.app.workspaces")}
          <Settings2 size={14} />
        </div>

        <GroupHeader icon={READY_TO_REVIEW_ICON} label={t("landing.mockup.app.readyToReview")} />
        {READY_TO_REVIEW_ROWS.map((row) => (
          <Row key={row.id} row={row} status="ready" />
        ))}

        <div className="py-[14px]">
          <GroupHeader icon={WORKING_ICON} label={t("landing.mockup.app.working")} />
          <AnimatePresence initial={false} mode="popLayout">
            {workingRows.map((row) => (
              <motion.div key={row.id} layout initial={FADE_OUT} animate={FADE_IN} exit={FADE_OUT}>
                <Row row={row} status="working" />
              </motion.div>
            ))}
          </AnimatePresence>
        </div>

        <GroupHeader icon={DONE_ICON} label={t("landing.mockup.app.done")} />
        {DONE_ROWS.map((row) => (
          <Row key={row.id} row={row} />
        ))}
      </div>

      <div className="flex h-[42px] shrink-0 items-center px-[16px]">
        <SidebarUsage />
      </div>
      <div className="flex h-[40px] shrink-0 items-center gap-[12px] px-[14px] text-mock-fg-muted">
        <FolderPlus size={16} />
        <Server size={16} className={state === "remote" ? "text-mock-fg" : ""} />
        <CalendarClock size={16} />
        <Archive size={16} />
        <CircleHelp className="ml-auto" size={16} />
        <Settings size={16} />
      </div>
    </div>
  );
}
