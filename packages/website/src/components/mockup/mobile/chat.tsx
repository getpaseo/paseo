// Mobile agent chat — the counterpart of the desktop chat pane, drawn at phone
// width. Maps to the "agent chat" reference screenshot: header, collapsed slash
// command, muted tool-call rows, an assistant turn, the diff-stat pill, and the
// composer. Presentational only; colors come from the `--color-mock-*` tokens.

import {
  AudioLines,
  ChevronDown,
  Copy,
  LoaderCircle,
  Menu,
  Mic,
  MoreHorizontal,
  PanelRight,
  Play,
  Plus,
  Server,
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
  "npm run typecheck --workspace=website",
  "npx oxfmt --check src/components",
  "npx playwright test mockups.spec.ts",
  "git push -u origin homepage",
  "gh pr create --fill",
];

function Header() {
  return (
    <div className="flex shrink-0 items-center gap-[14px] px-[18px] pt-[6px] pb-[12px]">
      <Menu size={22} className="shrink-0 text-mock-fg" strokeWidth={1.9} />
      <span className="min-w-0 flex-1">
        <span className="block text-[18px] font-semibold leading-[21px] text-mock-fg">
          Paseo homepage
        </span>
        <span className="mt-[2px] flex items-center gap-[5px] text-[13px] leading-[16px] text-mock-fg-muted">
          <span className="shrink-0">paseo ·</span>
          <Server size={12} className="shrink-0" />
          <span className="truncate">devbox</span>
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-[17px] text-mock-fg-muted">
        <MoreHorizontal size={20} />
        <Play size={19} strokeWidth={1.8} />
        <PanelRight size={19} strokeWidth={1.8} />
      </span>
    </div>
  );
}

function SlashRow() {
  return (
    <div className="flex shrink-0 items-center gap-[11px] border-y border-mock-border px-[18px] py-[13px]">
      <CodexIcon size={19} className="shrink-0 text-mock-fg" />
      <span className="flex-1 text-[17px] text-mock-fg">/create-pr</span>
      <ChevronDown size={19} className="shrink-0 text-mock-fg-muted" />
    </div>
  );
}

function ToolRow({ command }: { command: string }) {
  return (
    <div className="flex items-center gap-[13px] py-[7px] text-mock-fg-muted">
      <SquareTerminal size={19} className="shrink-0" strokeWidth={1.7} />
      <span className="shrink-0 text-[16px]">Shell</span>
      <span className="min-w-0 flex-1 truncate text-[16px]">{command}</span>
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
    <div className="flex gap-[12px] text-[16.5px] leading-[24px] text-mock-fg">
      <span className="text-mock-fg-muted">•</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}

function Transcript() {
  return (
    <div className="px-[18px]">
      {TOOL_ROWS.map((command) => (
        <ToolRow key={command} command={command} />
      ))}
      <div className="my-[14px] h-px bg-mock-border" />
      <p className="text-[16.5px] leading-[24px] text-mock-fg">PR opened: {HOMEPAGE_PR.title}.</p>
      <p className="mt-[6px] truncate text-[16.5px] leading-[24px] text-mock-accent-bright">
        {HOMEPAGE_PR.url}
      </p>
      <div className="mt-[14px] space-y-[7px]">
        <Bullet>Ships the new hero and mockups</Bullet>
        <Bullet>
          Matches the app&rsquo;s tabs, explorer and diff tree in <InlineCode>mockup/</InlineCode>
        </Bullet>
        <Bullet>Formatting, typecheck and lint are clean</Bullet>
      </div>
      <div className="flex items-center gap-[20px] pt-[16px] text-mock-fg-muted">
        <Copy size={18} strokeWidth={1.8} />
        <Split size={18} strokeWidth={1.8} />
      </div>
    </div>
  );
}

function Composer() {
  const { t } = useTranslation();
  return (
    <div className="shrink-0 px-[18px] pt-[10px] pb-[30px]">
      <div className="mb-[16px]">
        <span className="inline-flex items-center gap-[6px] rounded-full border border-mock-border-accent px-[13px] py-[6px] text-[15px] tabular-nums">
          <span className="text-mock-success">+{HOMEPAGE_PR.changes.add}</span>
          <span className="text-mock-danger">-{HOMEPAGE_PR.changes.remove}</span>
        </span>
      </div>
      <div className="rounded-[22px] border border-mock-border-accent bg-mock-surface1 px-[17px] pt-[15px] pb-[13px]">
        <span className="block text-[16px] text-mock-fg-xmuted">
          {t("landing.mockup.app.mobileComposerPlaceholder")}
        </span>
        <div className="flex items-center gap-[13px] pt-[26px]">
          <Plus size={20} className="shrink-0 text-mock-fg-muted" strokeWidth={1.9} />
          <span className="flex shrink-0 items-center gap-[5px]">
            <CodexIcon size={19} className="shrink-0 text-mock-fg" />
            <span className="whitespace-nowrap text-[16px] text-mock-fg">GPT-5.6-Sol</span>
            <span className="whitespace-nowrap text-[16px] text-mock-fg-muted">Medium</span>
          </span>
          <span className="flex-1" />
          <LoaderCircle size={19} className="shrink-0 text-mock-fg-muted" strokeWidth={1.8} />
          <Mic size={19} className="shrink-0 text-mock-fg-muted" strokeWidth={1.8} />
          <AudioLines size={19} className="shrink-0 text-mock-fg-muted" strokeWidth={1.8} />
        </div>
      </div>
    </div>
  );
}

export function MobileChat() {
  return (
    <>
      <Header />
      <SlashRow />
      <div className="min-h-0 flex-1 overflow-hidden pt-[6px]">
        <Transcript />
      </div>
      <Composer />
    </>
  );
}
