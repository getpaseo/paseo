import {
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Contrast,
  EllipsisVertical,
  Plus,
  Search,
  Settings,
} from "lucide-react";
import { SidebarUsage } from "../sidebar-usage";
import { useTranslation } from "react-i18next";
import { PaseoLockup } from "../../paseo-brand";
import { FilterGlyph, GlassCapsule, HostsGlyph, LetterTile, MoreGlyph, PaseoTile } from "./atoms";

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

export function MobileSidebar() {
  const { t } = useTranslation();
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-mock-surface0 [&>*]:shrink-0 px-[16px] pt-[6px] text-[15px]">
      <div className="flex items-center justify-between">
        <PaseoLockup height={22} width={89} />
        <GlassCapsule>
          <span>
            <FilterGlyph />
          </span>
          <span>
            <HostsGlyph />
          </span>
        </GlassCapsule>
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
              className={`-mx-[8px] flex h-[44px] items-center gap-[8px] rounded-[8px] px-[8px] ${row === selectedWorkspace ? "bg-mock-fg/10" : ""}`}
            >
              <span className="relative shrink-0">
                {row.tile}
                {label !== "done" && (
                  <span
                    className={`absolute -right-[2px] -bottom-[2px] rounded-full bg-current ring-2 ring-mock-surface0 ${tone} ${label === "working" ? "size-[9px] border-2 border-mock-surface0 outline outline-current" : "size-[6px]"}`}
                  />
                )}
              </span>
              <span className="truncate text-mock-fg/80">{row.title}</span>
              <EllipsisVertical className="ml-auto text-mock-fg-muted" size={16} />
            </div>
          ))}
        </div>
      ))}
      <div className="absolute inset-x-0 bottom-0 h-[142px] bg-linear-to-t from-mock-surface0 from-30% to-transparent opacity-70" />
      <div className="absolute inset-x-[16px] bottom-[46px] flex items-center justify-between">
        <GlassCapsule>
          <span>
            <Search size={24} strokeWidth={2} />
          </span>
          <span>
            <Settings size={24} strokeWidth={1.8} />
          </span>
          <span>
            <MoreGlyph />
          </span>
        </GlassCapsule>
        <span className="grid size-[48px] place-items-center rounded-full bg-mock-accent text-white">
          <Plus size={24} />
        </span>
      </div>
    </div>
  );
}
