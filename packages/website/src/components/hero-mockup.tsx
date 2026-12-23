import { motion, useReducedMotion } from "framer-motion";
import { type RefObject, useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  BehindPhone,
  createMockupPlayer,
  DesktopMockup,
  MOCKUP_STATES,
  type MockupStateId,
  PhoneReveal,
  PluginPhone,
  RevealCaption,
  useMockupScene,
  usePlayOnScreen,
  WindowEdge,
} from "~/components/mockup";
import { PAGE_CONTAINER_CLASS, PAGE_INSET_CLASS } from "~/components/page-frame";
import { layoutRect } from "~/layout-rect";

/** The space left between the top or bottom of the window and the pills or the mockup. */
const PAGE_MARGIN = 16;
/**
 * How far down the mockup its start line sits. A laptop shows only the top of the mockup on load,
 * and every scene begins there, so the line is close enough to the top to be on screen with it.
 */
const START_LINE_STYLE = { top: "20%" };
/** At most 1336px, against the 1048px of the text above it. */
const WINDOW_WIDTH_CLASS = "mx-auto w-full max-w-[1400px] px-5 sm:px-8";
const PILL_TRANSITION = { duration: 0.34, ease: [0.22, 0.61, 0.36, 1] as const };

/** The scene pills on the text's left rail, and the app window, which runs wider than the text. */
export function HeroMockup({ windowRef }: { windowRef: RefObject<HTMLDivElement | null> }) {
  const { t } = useTranslation();
  const [player] = useState(() => createMockupPlayer());
  const state = useMockupScene(player);
  const reduceMotion = useReducedMotion();

  const frame = useRef<HTMLDivElement>(null);
  const startLine = useRef<HTMLDivElement>(null);
  usePlayOnScreen(player, startLine);

  // The pills can sit above a mockup that is partly below the fold, most of all on a phone.
  // Picking a scene brings the pills and the mockup on screen together. A window too short for
  // both keeps the pills at its top edge, so the next pill is still in reach.
  const select = useCallback(
    (scene: MockupStateId) => {
      player.select(scene);
      if (frame.current) scrollOnScreen(frame.current, reduceMotion ? "auto" : "smooth");
    },
    [player, reduceMotion],
  );

  return (
    <div ref={frame}>
      <div className={`${PAGE_CONTAINER_CLASS} ${PAGE_INSET_CLASS}`}>
        <div className="flex flex-wrap items-center gap-1 pb-5 sm:gap-2 sm:pb-7">
          {MOCKUP_STATES.map((option) => (
            <StatePill
              key={option}
              id={option}
              label={t(`landing.mockup.${option}`)}
              selected={option === state}
              onSelect={select}
            />
          ))}
        </div>
      </div>

      <div className={WINDOW_WIDTH_CLASS}>
        <div ref={windowRef} className="relative">
          <div
            ref={startLine}
            aria-hidden="true"
            style={START_LINE_STYLE}
            className="pointer-events-none absolute inset-x-0 h-px"
          />
          <WindowEdge>
            <BehindPhone player={player}>
              <DesktopMockup player={player} label={t("landing.mockup.alt")} />
            </BehindPhone>
            <PhoneReveal player={player} replayLabel={t("landing.mockup.replay")}>
              <div className="flex h-full justify-center gap-[7%] pt-[5%]">
                <RevealCaption className="max-w-[6.8em] self-center pb-[5%] font-display text-lg leading-[1.15] font-medium tracking-[-0.02em] text-balance text-foreground sm:text-3xl lg:text-[42px]">
                  {t("landing.mockup.onPhone")}
                </RevealCaption>
                <PluginPhone className="w-[38%] shrink-0 sm:w-[28%] sm:max-w-[350px]" />
              </div>
            </PhoneReveal>
          </WindowEdge>
        </div>
      </div>
    </div>
  );
}

/**
 * Scrolls the least that shows all of an element, and never past the point where its top edge is
 * at the top of the window. The element is measured where it settles, because the hero slides up
 * as it enters and a click can come before it stops.
 */
function scrollOnScreen(element: HTMLElement, behavior: ScrollBehavior) {
  const { top, bottom } = layoutRect(element);
  const aboveWindow = top - PAGE_MARGIN;
  const belowWindow = bottom + PAGE_MARGIN - window.innerHeight;
  const distance = aboveWindow < 0 ? aboveWindow : Math.min(Math.max(belowWindow, 0), aboveWindow);
  if (distance !== 0) window.scrollBy({ top: distance, behavior });
}

function StatePill({
  id,
  label,
  selected,
  onSelect,
}: {
  id: MockupStateId;
  label: string;
  selected: boolean;
  onSelect: (id: MockupStateId) => void;
}) {
  const select = useCallback(() => onSelect(id), [onSelect, id]);
  return (
    <button
      type="button"
      onClick={select}
      aria-pressed={selected}
      className={`relative cursor-pointer rounded-full px-3 py-1.5 text-[13px] leading-5 transition-colors sm:px-3.5 sm:text-sm sm:leading-5 ${
        selected ? "text-foreground" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {selected ? (
        <motion.span
          layoutId="hero-mockup-pill"
          transition={PILL_TRANSITION}
          className="absolute inset-0 rounded-full bg-surface-active ring-1 ring-hairline-strong ring-inset"
        />
      ) : null}
      <span className="relative">{label}</span>
    </button>
  );
}
