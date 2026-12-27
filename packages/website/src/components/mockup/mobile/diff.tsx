import {
  ArrowRight,
  FolderTree,
  ChevronRight,
  ChevronDown,
  GitBranch,
  GitPullRequest,
  MoreHorizontal,
  RotateCw,
  SquareArrowOutUpRight,
  SquareDot,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Code } from "../atoms";
import { HOMEPAGE_PR } from "../homepage-pr";
import { GlassButton } from "./atoms";
import { MobileExplorerTabs } from "./explorer-tabs";

type MobileDiffMark = "add" | "remove" | "context";

interface MobileDiffLine {
  n: number;
  text: string;
  mark: MobileDiffMark;
}

const ROW_COLOR: Record<MobileDiffMark, string> = {
  add: "bg-mock-diff-add",
  remove: "bg-mock-diff-remove",
  context: "",
};

const NUMBER_COLOR: Record<MobileDiffMark, string> = {
  add: "text-mock-success",
  remove: "text-mock-danger",
  context: "text-mock-fg-muted",
};

const DIFF_LINES: MobileDiffLine[] = [
  { n: 7, text: 'type DotTone = "success" | "danger" | "idle";', mark: "remove" },
  { n: 7, text: "export type DotTone =", mark: "add" },
  { n: 8, text: '  | "success"', mark: "add" },
  { n: 9, text: '  | "danger"', mark: "add" },
  { n: 10, text: '  | "warning"', mark: "add" },
  { n: 11, text: '  | "running"', mark: "add" },
  { n: 12, text: '  | "idle";', mark: "add" },
  { n: 13, text: "", mark: "context" },
  { n: 14, text: "interface DiffStatProps {", mark: "context" },
  { n: 15, text: "  add: string;", mark: "context" },
  { n: 16, text: "  remove: string;", mark: "context" },
  { n: 17, text: "}", mark: "context" },
  { n: 18, text: "", mark: "context" },
  { n: 19, text: "/** Compact diff summary. */", mark: "add" },
  { n: 20, text: "export function DiffStat({", mark: "add" },
  { n: 21, text: "  add,", mark: "add" },
  { n: 22, text: "  remove,", mark: "add" },
  { n: 23, text: "}: DiffStatProps) {", mark: "add" },
  { n: 24, text: "  return (", mark: "context" },
  { n: 25, text: '    <span className="flex gap-1">', mark: "remove" },
  { n: 25, text: '    <span className="flex gap-[4px]">', mark: "add" },
  { n: 26, text: '      <span className="text-mock-success">', mark: "context" },
  { n: 27, text: "        +{add}", mark: "context" },
  { n: 28, text: "      </span>", mark: "context" },
  { n: 29, text: '      <span className="text-mock-danger">', mark: "context" },
  { n: 30, text: "        -{remove}", mark: "context" },
  { n: 31, text: "      </span>", mark: "context" },
  { n: 32, text: "    </span>", mark: "context" },
  { n: 33, text: "  )", mark: "remove" },
  { n: 33, text: "  );", mark: "add" },
  { n: 34, text: "}", mark: "context" },
];

function BranchRow() {
  return (
    <div className="flex shrink-0 items-center h-[44px] border-t border-mock-border px-[12px]">
      <span className="flex items-center gap-[6px] text-[13px] text-mock-fg-muted">
        homepage
        <ChevronDown size={14} />
        <ArrowRight size={14} className="mx-[4px]" />
        main
        <ChevronDown size={14} />
      </span>
      <span className="flex-1" />
      <GitPullRequest size={14} className="text-mock-success" />
      <span className="ml-[5px] text-[13px] tabular-nums text-mock-fg-muted">
        #{HOMEPAGE_PR.number}
      </span>
      <SquareArrowOutUpRight size={17} className="mx-[16px] text-mock-fg-muted" strokeWidth={1.7} />
      <span className="flex items-center gap-[6px] rounded-[8px] border border-mock-border-accent px-[10px] py-[5px] text-mock-fg-muted">
        <GitBranch size={15} />
        <ChevronDown size={14} />
      </span>
    </div>
  );
}

function ScopeRow() {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 items-center h-[44px] gap-[10px] border-y border-mock-border px-[12px]">
      <span className="flex items-center gap-[5px] text-[13px] text-mock-fg-muted">
        {t("landing.mockup.app.allChanges")}
        <ChevronDown size={14} />
      </span>
      <span className="flex items-center gap-[6px] text-[13px] tabular-nums">
        <span className="text-mock-success">+{HOMEPAGE_PR.changes.add}</span>
        <span className="text-mock-danger">-{HOMEPAGE_PR.changes.remove}</span>
      </span>
      <span className="flex-1" />
      <span className="flex items-center gap-[24px] text-mock-fg-muted">
        <RotateCw size={17} strokeWidth={1.8} />
        <MoreHorizontal size={19} />
      </span>
    </div>
  );
}

function FileHeader() {
  return (
    <div className="flex shrink-0 items-center h-[30px] gap-[6px] border-b border-mock-border-accent px-[12px]">
      <span className="shrink-0 text-[15px] text-mock-fg">atoms.tsx</span>
      <span className="min-w-0 flex-1 truncate text-[14px] text-mock-fg-muted">
        packages/website/src/components/mockup
      </span>
      <span className="flex shrink-0 items-center gap-[3px] text-[13px] tabular-nums">
        <span className="text-mock-success">+56</span>
        <span className="text-mock-danger">-18</span>
      </span>
      <SquareDot size={17} className="shrink-0 text-mock-warning" strokeWidth={1.7} />
    </div>
  );
}

function DiffLine({ n, text, mark }: MobileDiffLine) {
  const comment = text.trimStart().startsWith("/") || text.trimStart().startsWith("*");
  return (
    <div className={`flex items-center ${ROW_COLOR[mark]}`} style={ROW_STYLE}>
      <span
        className={`shrink-0 pr-[10px] text-right font-mono text-[12px] tabular-nums ${NUMBER_COLOR[mark]}`}
        style={GUTTER_STYLE}
      >
        {n}
      </span>
      <span className="min-w-0 flex-1 overflow-hidden whitespace-pre pl-[12px] font-mono text-[12px] leading-[18px]">
        {comment ? <span className="text-syn-comment">{text}</span> : <Code line={text} />}
      </span>
    </div>
  );
}

const ROW_H = 18;
const GUTTER_W = 32;
const ROW_STYLE = { height: ROW_H };
const GUTTER_STYLE = { width: GUTTER_W };
const GUTTER_RULE_STYLE = { left: GUTTER_W };

export function MobileDiff() {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-mock-surface0">
      <MobileExplorerTabs active="changes" />
      <BranchRow />
      <ScopeRow />
      <FileHeader />
      <div className="relative min-h-0 flex-1 overflow-hidden bg-mock-surface0">
        <div
          className="pointer-events-none absolute top-0 bottom-0 w-px bg-mock-border"
          style={GUTTER_RULE_STYLE}
        />
        <div className="flex items-center" style={ROW_STYLE}>
          <span className="shrink-0" style={GUTTER_STYLE} />
          <span className="pl-[12px] font-mono text-[13px] text-mock-fg-muted">
            @@ -7,20 +7,28 @@
          </span>
        </div>
        {DIFF_LINES.map((line) => (
          <DiffLine key={`${line.n}-${line.mark}-${line.text}`} {...line} />
        ))}
        <div className="absolute right-[16px] bottom-[46px]">
          <GlassButton>
            <FolderTree size={24} strokeWidth={1.75} />
          </GlassButton>
        </div>
      </div>
      <div className="flex h-[68px] shrink-0 items-center gap-[10px] border-t border-mock-border bg-mock-surface0 px-[12px] pb-[34px] text-[15px] text-mock-fg">
        <ChevronRight size={14} className="text-mock-fg-muted" />
        {t("landing.mockup.app.commits")}
      </div>
    </div>
  );
}
