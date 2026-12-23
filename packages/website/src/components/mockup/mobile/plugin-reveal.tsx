import {
  AnimatePresence,
  MotionConfig,
  motion,
  type Transition,
  useReducedMotion,
  type Variants,
} from "framer-motion";
import { type ReactNode, useSyncExternalStore } from "react";
import { INSTANT_TRANSITION, PHONE_TRANSITION } from "../motion";
import type { ScenePlayer } from "../player";
import { pluginOnPhone } from "../plugin-build";
import { ReleaseRadar } from "../release-radar";
import { ScaledMockup } from "../scaled-mockup";
import { MobileExplorerTabs } from "./explorer-tabs";
import { PhoneFrame } from "./frame";

// The panel is drawn at the desktop's text size. Laid out this narrow and scaled up to the width of
// the phone, its text is as large as the rest of the phone's.
const PANEL_W = 312;
const PANEL_H = 610;
const PANEL_STYLE = { width: PANEL_W, height: PANEL_H };

const IN_FOCUS = { opacity: 1, filter: "blur(0px)" };
const OUT_OF_FOCUS = { opacity: 0.5, filter: "blur(6px)" };

// The reveal names its two states and what is in it follows, each in its own way. It leaves faster
// than it came, because a replay has already started behind it.
const LEAVING: Transition = { duration: 0.3, ease: "easeIn" };
const RISING: Variants = {
  below: { y: "90%", opacity: 0, transition: LEAVING },
  raised: { y: "0%", opacity: 1, transition: { ...PHONE_TRANSITION, opacity: INSTANT_TRANSITION } },
};
const FADING_IN: Variants = {
  below: { y: 14, opacity: 0, transition: LEAVING },
  raised: { y: 0, opacity: 1, transition: { ...PHONE_TRANSITION, delay: 0.35 } },
};

function PluginScreen() {
  return (
    <>
      <MobileExplorerTabs active="plugin" />
      <div className="border-t border-mock-border">
        <ScaledMockup width={PANEL_W} height={PANEL_H}>
          <div className="flex flex-col" style={PANEL_STYLE}>
            <ReleaseRadar failingListed />
          </div>
        </ScaledMockup>
      </div>
    </>
  );
}

/** The phone with the plugin open. It rises when the reveal around it shows. */
export function PluginPhone({ className }: { className: string }) {
  return (
    <motion.div aria-hidden="true" variants={RISING} className={className}>
      <PhoneFrame time="18:56">
        <PluginScreen />
      </PhoneFrame>
    </motion.div>
  );
}

/** Words beside the phone. They fade in once it is most of the way up. */
export function RevealCaption({ className, children }: { className: string; children: ReactNode }) {
  return (
    <motion.p variants={FADING_IN} className={className}>
      {children}
    </motion.p>
  );
}

/** Whether the plugins scene is on and has reached the phone. */
function useOnPhone(player: ScenePlayer): boolean {
  const read = () => player.scene() === "extend" && pluginOnPhone(player.elapsed("extend"));
  return useSyncExternalStore(player.subscribe, read, read);
}

/**
 * The end of the plugins scene, laid over the desktop picture: the same plugin on a phone. The
 * caller lays out the phone. A click anywhere around it plays the scene again.
 */
export function PhoneReveal({
  player,
  replayLabel,
  children,
}: {
  player: ScenePlayer;
  replayLabel: string;
  children: ReactNode;
}) {
  const shown = useOnPhone(player);
  const reduceMotion = useReducedMotion();
  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence initial={false}>
        {shown ? (
          <motion.div
            key="reveal"
            initial="below"
            animate="raised"
            exit="below"
            className="absolute inset-0"
          >
            {/* With reduced motion there is nothing to play again. */}
            {reduceMotion ? null : (
              <button
                type="button"
                aria-label={replayLabel}
                onClick={player.replay}
                className="absolute inset-0 cursor-pointer rounded-[inherit] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-text"
              />
            )}
            <div className="pointer-events-none absolute inset-0">{children}</div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </MotionConfig>
  );
}

/**
 * Takes the desktop picture out of focus while the phone is up. It blurs the picture itself: a
 * backdrop filter laid over it is dropped by the browser where the stage crops the picture.
 */
export function BehindPhone({ player, children }: { player: ScenePlayer; children: ReactNode }) {
  const phoneShown = useOnPhone(player);
  const reduceMotion = useReducedMotion();
  return (
    <motion.div
      initial={false}
      animate={phoneShown ? OUT_OF_FOCUS : IN_FOCUS}
      transition={reduceMotion ? INSTANT_TRANSITION : PHONE_TRANSITION}
    >
      {children}
    </motion.div>
  );
}
