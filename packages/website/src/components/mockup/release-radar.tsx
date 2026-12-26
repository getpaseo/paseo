import { AnimatePresence, motion } from "framer-motion";
import type { TFunction } from "i18next";
import { CircleX, Puzzle, RefreshCw, Rows3 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { TABBAR_H } from "./geometry";

export const RELEASE_RADAR = "Release Radar";

const SUBHEADER_STYLE = { height: TABBAR_H };

function tiles(t: TFunction): { label: string; value: string; tile: string }[] {
  return [
    { label: t("landing.mockup.app.mergedWeek"), value: "12", tile: "text-mock-tile-teal" },
    { label: t("landing.mockup.app.inReview"), value: "4", tile: "text-mock-tile-amber" },
    { label: t("landing.mockup.app.failing"), value: "1", tile: "text-mock-tile-red" },
  ];
}

// Weekly merge counts — a small bar chart the plugin author drew. Heights and
// their style objects are precomputed so the render loop allocates nothing.
const BARS: { id: string; style: { height: string } }[] = [
  { id: "mon", style: { height: "35px" } },
  { id: "tue", style: { height: "17px" } },
  { id: "wed", style: { height: "44px" } },
  { id: "thu", style: { height: "26px" } },
  { id: "fri", style: { height: "53px" } },
  { id: "sat", style: { height: "35px" } },
  { id: "sun", style: { height: "62px" } },
];

function recentlyMerged(t: TFunction): { title: string; meta: string; tone: string }[] {
  return [
    {
      title: "Connect to remote daemons over SSH",
      meta: `#3989 · ${t("landing.mockup.app.minutesAgo", { count: 20 })}`,
      tone: "bg-mock-dot-success",
    },
    {
      title: "Keep restored workspaces out of loops",
      meta: `#3987 · ${t("landing.mockup.app.hoursAgo", { count: 1 })}`,
      tone: "bg-mock-dot-success",
    },
    {
      title: "Honor configured commit signing",
      meta: `#3976 · ${t("landing.mockup.app.reviewing")}`,
      tone: "bg-mock-dot-warning",
    },
  ];
}

const SECTION_CLOSED = { height: 0, opacity: 0 };
const SECTION_OPEN = { height: "auto", opacity: 1 };

/** The section the user asks for after the panel is live: which check is failing. */
function FailingCheck() {
  const { t } = useTranslation();
  return (
    <motion.div initial={SECTION_CLOSED} animate={SECTION_OPEN} className="overflow-hidden">
      <div className="pt-[16px] text-[11px] text-mock-fg-muted">
        {t("landing.mockup.app.failing")}
      </div>
      <div className="mt-[7px] flex items-center gap-[10px] rounded-[10px] border border-mock-border-accent bg-mock-surface1 px-[12px] py-[9px]">
        <CircleX size={15} className="shrink-0 text-mock-tile-red" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] leading-[16px] text-mock-fg">
            app-tests (macos)
          </span>
          <span className="block truncate text-[10.5px] leading-[13px] text-mock-fg-muted">
            #3976 · Honor configured commit signing
          </span>
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-mock-fg-muted">5m 02s</span>
      </div>
    </motion.div>
  );
}

/**
 * The plugin the agent builds in the plugins scene. No real one exists; it reads as something a user
 * would ask for. It fills the panel or screen it is given.
 */
export function ReleaseRadar({ failingListed }: { failingListed: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <div
        className="flex shrink-0 items-center gap-[8px] border-b border-mock-border px-[16px]"
        style={SUBHEADER_STYLE}
      >
        <Puzzle size={14} className="text-mock-accent-bright" />
        <span className="text-[13px] font-medium text-mock-fg">{RELEASE_RADAR}</span>
        <span className="text-[11px] text-mock-fg-muted">{t("landing.mockup.app.plugin")}</span>
        <span className="flex-1" />
        <RefreshCw size={13} className="text-mock-fg-muted" />
      </div>

      <div className="min-h-0 flex-1 overflow-hidden px-[16px] pt-[14px]">
        <div className="flex gap-[9px]">
          {tiles(t).map((tile) => (
            <div
              key={tile.label}
              className="flex-1 rounded-[10px] border border-mock-border-accent bg-mock-surface1 px-[12px] py-[11px]"
            >
              <div className={`text-[22px] leading-[24px] font-semibold tabular-nums ${tile.tile}`}>
                {tile.value}
              </div>
              <div className="pt-[3px] text-[10.5px] text-mock-fg-muted">{tile.label}</div>
            </div>
          ))}
        </div>

        <AnimatePresence initial={false}>
          {failingListed ? <FailingCheck key="failing-check" /> : null}
        </AnimatePresence>

        <div className="mt-[16px] rounded-[10px] border border-mock-border-accent bg-mock-surface1 px-[14px] pt-[12px] pb-[13px]">
          <div className="flex items-center justify-between text-[11px] text-mock-fg-muted">
            <span>{t("landing.mockup.app.mergesWeek")}</span>
            <span className="flex items-center gap-[5px] text-mock-tile-teal">
              <Rows3 size={11} />
              +18%
            </span>
          </div>
          <div className="flex h-[62px] items-end gap-[8px] pt-[12px]">
            {BARS.map((bar) => (
              <span
                key={bar.id}
                className="flex-1 rounded-[3px] bg-mock-accent-bright/70"
                style={bar.style}
              />
            ))}
          </div>
        </div>

        <div className="mt-[16px] text-[11px] text-mock-fg-muted">
          {t("landing.mockup.app.recentlyMerged")}
        </div>
        <div className="pt-[6px]">
          {recentlyMerged(t).map((item) => (
            <div key={item.title} className="flex items-center gap-[10px] py-[7px]">
              <span className={`size-[7px] shrink-0 rounded-full ${item.tone}`} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12px] leading-[16px] text-mock-fg">
                  {item.title}
                </span>
                <span className="block text-[10.5px] leading-[13px] text-mock-fg-muted">
                  {item.meta}
                </span>
              </span>
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
