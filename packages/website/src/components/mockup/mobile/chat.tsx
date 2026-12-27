import {
  AudioLines,
  ChevronDown,
  Copy,
  ChartNoAxesColumn,
  Circle,
  Mic,
  MoreHorizontal,
  PanelRight,
  Plus,
  Split,
  SquareTerminal,
} from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";
import { HOMEPAGE_PR } from "../homepage-pr";
import { CodexIcon } from "../icons";

// The conversation is the desktop mockup's: the "Paseo homepage" workspace on devbox.
const TOOL_ROWS = [
  "sed -n '1,240p' src/components/hero.tsx",
  "npm run typecheck",
  "npm run format:check",
  "npx playwright test mockups.spec.ts",
  "git push -u origin homepage",
  "gh pr create --fill",
];

function Header() {
  return (
    <div className="flex h-[64px] shrink-0 items-center gap-[8px] px-[12px] text-mock-fg-muted">
      <svg width="44" height="44" viewBox="0 0 44 44" aria-hidden="true">
        <path d="M14 17h16M14 22h16M14 27h8" stroke="currentColor" strokeWidth="1.5" />
      </svg>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-medium leading-[19px] text-mock-fg">
          Paseo homepage
        </span>
        <span className="block text-[13px] leading-[16px]">paseo</span>
      </span>
      <span className="flex w-[132px] shrink-0 items-center justify-around">
        <span className="grid size-[16px] place-items-center rounded-[2px] border-[1.5px] text-[10px] leading-none">
          2
        </span>
        <MoreHorizontal size={20} />
        <PanelRight size={20} strokeWidth={1.75} />
      </span>
    </div>
  );
}

function CommandTurn() {
  const { t } = useTranslation();
  return (
    <div className="shrink-0 px-[20px] pt-[12px]">
      <div className="ml-auto w-fit rounded-[16px] rounded-tr-[2px] bg-mock-surface3 px-[16px] py-[12px] text-[16px] leading-[20px]">
        /create-pr
      </div>
      <div className="flex items-center justify-end gap-[12px] py-[10px] text-[13px] text-mock-fg-muted">
        18:52 <Copy size={14} />
      </div>
      <div className="-mx-[12px] flex h-[32px] items-center gap-[10px] rounded-full bg-mock-fg/[0.04] px-[12px] text-[15px]">
        <ChevronDown size={14} />
        {t("landing.mockup.app.ranCommands", { count: TOOL_ROWS.length })}
      </div>
    </div>
  );
}

function ToolRow({ command }: { command: string }) {
  return (
    <div className="flex items-center gap-[8px] h-[32px] pl-[20px] text-mock-fg-muted">
      <SquareTerminal size={14} className="shrink-0" strokeWidth={1.7} />
      <span className="shrink-0 text-[15px]">Shell</span>
      <span className="min-w-0 flex-1 truncate text-[15px]">{command}</span>
    </div>
  );
}

function InlineCode({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded-[4px] bg-mock-surface2 px-[5px] py-[1px] font-mono text-[13.5px] text-mock-fg">
      {children}
    </code>
  );
}

function Bullet({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex gap-[4px] text-[16px] leading-[22px] text-mock-fg">
      <span className="text-mock-fg-muted">•</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}

function Transcript() {
  const { t } = useTranslation();
  return (
    <div className="px-[20px]">
      {TOOL_ROWS.map((command) => (
        <ToolRow key={command} command={command} />
      ))}
      <div className="h-[18px]" />
      <p className="text-[16px] leading-[22px] text-mock-fg">PR opened: {HOMEPAGE_PR.title}.</p>
      <p className="mt-[6px] truncate text-[16px] leading-[22px] text-mock-accent-bright">
        {HOMEPAGE_PR.url}
      </p>
      <div className="mt-[14px] space-y-[7px]">
        <Bullet>Ships the new hero and mockups</Bullet>
        <Bullet>
          Updates tabs and diffs in <InlineCode>mockup/</InlineCode>
        </Bullet>
        <Bullet>Formatting, typecheck and lint are clean</Bullet>
      </div>
      <div className="flex items-center gap-[16px] pt-[20px] text-mock-fg-muted">
        <Copy size={14} strokeWidth={1.8} />
        <Split size={14} strokeWidth={1.8} />
        <ChartNoAxesColumn size={14} />
        <span className="text-[13px]">{t("landing.mockup.app.workedFor")}</span>
      </div>
    </div>
  );
}

function Composer() {
  const { t } = useTranslation();
  return (
    <div className="shrink-0 px-[16px] pt-[10px] pb-[34px]">
      <div className="mb-[8px]">
        <span className="inline-flex items-center gap-[6px] rounded-full border border-mock-border-accent bg-mock-surface1 px-[12px] h-[32px] text-[13px] tabular-nums">
          <span className="text-mock-success">+{HOMEPAGE_PR.changes.add}</span>
          <span className="text-mock-danger">-{HOMEPAGE_PR.changes.remove}</span>
        </span>
      </div>
      <div className="rounded-[26px] border border-mock-border-accent bg-mock-surface1 px-[8px] pt-[15px] pb-[8px]">
        <span className="block px-[8px] text-[16px] text-mock-fg-xmuted">
          {t("landing.mockup.app.mobileComposerPlaceholder")}
        </span>
        <div className="flex items-center gap-[12px] pl-[4px] pt-[19px]">
          <Plus size={20} className="shrink-0 text-mock-fg" strokeWidth={1.9} />
          <span className="flex shrink-0 items-center gap-[5px]">
            <CodexIcon size={19} className="shrink-0 text-mock-fg" />
            <span className="whitespace-nowrap text-[15px] text-mock-fg-muted">GPT-5.6-Sol</span>
            <span className="whitespace-nowrap text-[15px] text-mock-fg-muted">Medium</span>
          </span>
          <span className="flex-1" />
          <Circle size={19} className="shrink-0 text-mock-surface3" strokeWidth={2.5} />
          <Mic size={19} className="shrink-0 text-mock-fg" strokeWidth={1.8} />
          <span className="grid size-[36px] shrink-0 place-items-center rounded-full bg-mock-surface3">
            <AudioLines size={20} strokeWidth={1.75} />
          </span>
        </div>
      </div>
    </div>
  );
}

export function MobileChat() {
  return (
    <>
      <Header />
      <div className="relative flex min-h-0 flex-1 flex-col bg-mock-surface0">
        <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[48px] bg-linear-to-b from-mock-surface1 to-transparent" />
        <CommandTurn />
        <div className="min-h-0 flex-1 overflow-hidden pt-[6px]">
          <Transcript />
        </div>
        <Composer />
      </div>
    </>
  );
}
