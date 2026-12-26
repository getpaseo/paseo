import {
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Contrast,
  Ellipsis,
  EllipsisVertical,
  ListFilter,
  Plus,
  Search,
  Server,
  Settings,
} from "lucide-react";
import { SidebarUsage } from "../sidebar-usage";
import { useTranslation } from "react-i18next";
import { PaseoLockup } from "../../paseo-brand";
import { LetterTile, PaseoTile } from "./atoms";

const paseo = <PaseoTile />;
const blank = <img src="/blank-page.svg" alt="" className="size-[20px]" />;
const dotfiles = <LetterTile letter="D" tone="amber" />;
const selectedWorkspace = { title: "Paseo homepage", tile: paseo } as const;
const groups = [
  {
    label: "needsInput",
    icon: CircleAlert,
    tone: "text-mock-dot-warning",
    rows: [{ title: "Approve the release build", tile: paseo }],
  },
  {
    label: "readyToReview",
    icon: CircleCheck,
    tone: "text-mock-dot-success",
    rows: [selectedWorkspace, { title: "Add automatic page titles", tile: blank }],
  },
  {
    label: "working",
    icon: Contrast,
    tone: "text-mock-dot-running",
    rows: [
      { title: "Fix commit safe area in emulators", tile: paseo },
      { title: "Improve editor typing latency", tile: blank },
    ],
  },
  {
    label: "done",
    icon: CircleCheck,
    tone: "text-mock-fg-muted",
    rows: [
      { title: "Add a tmux status line", tile: dotfiles },
      { title: "Preserve focus between pages", tile: blank },
      { title: "Design semantic permissions", tile: paseo },
      { title: "Fix reconnect after sleep", tile: paseo },
      { title: "Update editor shortcuts", tile: blank },
      { title: "Add shell completions", tile: dotfiles },
    ],
  },
] as const;

const capsule =
  "flex h-[48px] items-center gap-[16px] rounded-full border border-mock-border-accent bg-mock-surface2 px-[11px]";

export function MobileSidebar() {
  const { t } = useTranslation();
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-mock-sidebar [&>*]:shrink-0 px-[16px] pt-[6px] text-[15px]">
      <div className="flex items-center justify-between">
        <PaseoLockup height={22} width={89} />
        <span className={capsule}>
          <ListFilter size={24} strokeWidth={1.75} />
          <Server size={24} strokeWidth={1.75} />
        </span>
      </div>
      <div className="flex h-[56px] items-center">
        <SidebarUsage meters />
      </div>
      <div className="mt-[10px] flex h-[24px] items-center gap-[8px] text-[13px] text-mock-fg-muted">
        {t("landing.mockup.app.workspaces")} <ChevronDown size={13} />
      </div>
      {groups.map(({ label, icon: Icon, tone, rows }) => (
        <div key={label} className="mb-[14px]">
          <div className="flex h-[44px] items-center gap-[8px] text-[13px] font-medium text-mock-fg-muted">
            <Icon className={tone} size={20} strokeWidth={1.75} />
            {t(`landing.mockup.app.${label}`)}
            <ChevronDown className="ml-auto" size={16} />
          </div>
          {rows.map((row) => (
            <div
              key={row.title}
              className={`-mx-[8px] flex h-[44px] items-center gap-[8px] rounded-[8px] px-[8px] ${row === selectedWorkspace ? "bg-mock-sidebar-selected" : ""}`}
            >
              <span className="relative shrink-0">
                {row.tile}
                {label !== "done" && (
                  <span
                    className={`absolute -right-[2px] -bottom-[2px] rounded-full bg-current ring-2 ring-mock-sidebar ${tone} ${label === "working" ? "size-[9px] border-2 border-mock-sidebar outline outline-current" : "size-[6px]"}`}
                  />
                )}
              </span>
              <span className="truncate text-mock-fg/80">{row.title}</span>
              <EllipsisVertical className="ml-auto text-mock-fg-muted" size={16} />
            </div>
          ))}
        </div>
      ))}
      <div className="absolute inset-x-0 bottom-0 h-[142px] bg-linear-to-t from-mock-sidebar from-30% to-transparent opacity-70" />
      <div className="absolute inset-x-[16px] bottom-[46px] flex items-center justify-between">
        <span className={capsule}>
          <Search size={24} strokeWidth={1.75} />
          <Settings size={24} strokeWidth={1.75} />
          <Ellipsis size={24} />
        </span>
        <span className="grid size-[48px] place-items-center rounded-full bg-mock-accent text-white">
          <Plus size={24} />
        </span>
      </div>
    </div>
  );
}
