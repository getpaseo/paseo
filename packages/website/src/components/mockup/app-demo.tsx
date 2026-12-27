import {
  AnimatePresence,
  MotionConfig,
  motion,
  type Transition,
  useReducedMotion,
  type Variants,
} from "framer-motion";
import { useSyncExternalStore } from "react";
import { DesktopMockup } from "./desktop";
import { PhoneFrame } from "./mobile/frame";
import { MobilePlugin } from "./mobile/plugin";
import { INSTANT_TRANSITION, PHONE_TRANSITION } from "./motion";
import type { ScenePlayer } from "./player";
import { pluginOnPhone } from "./plugin-build";

/** Class names that place the parts of a demo in the picture around it. */
export interface AppDemoLayout {
  /** What the desktop is placed in, for a picture that crops it. */
  desktopArea?: string;
  desktop?: string;
  /** What the phone and the caption are placed in. It covers the whole picture. */
  phoneArea: string;
  phone: string;
  caption?: string;
}

interface AppDemoProps {
  player: ScenePlayer;
  /** Describes the desktop to a screen reader. */
  label: string;
  replayLabel: string;
  /** Words beside the phone. */
  caption?: string;
  layout: AppDemoLayout;
}

const IN_FOCUS = { opacity: 1, filter: "blur(0px)" };
const OUT_OF_FOCUS = { opacity: 0.5, filter: "blur(6px)" };

// The phone's layer names its two states and what is in it follows, each in its own way. It leaves
// faster than it came, because a replay has already started behind it.
const LEAVING: Transition = { duration: 0.3, ease: "easeIn" };
const RISING: Variants = {
  below: { y: "90%", opacity: 0, transition: LEAVING },
  raised: { y: "0%", opacity: 1, transition: { ...PHONE_TRANSITION, opacity: INSTANT_TRANSITION } },
};
const FADING_IN: Variants = {
  below: { y: 14, opacity: 0, transition: LEAVING },
  raised: { y: 0, opacity: 1, transition: { ...PHONE_TRANSITION, delay: 0.35 } },
};

/** Whether the plugins scene is on and has reached the phone. */
function useOnPhone(player: ScenePlayer): boolean {
  const read = () => player.scene() === "extend" && pluginOnPhone(player.elapsed("extend"));
  return useSyncExternalStore(player.subscribe, read, read);
}

/**
 * The desktop app playing its scenes. The plugins scene ends with the same plugin on a phone, which
 * rises over the desktop as that goes out of focus, and a click anywhere then plays it again.
 *
 * It fills the picture it is in, which has to be positioned and has to crop what is outside it.
 */
export function AppDemo({ player, label, replayLabel, caption, layout }: AppDemoProps) {
  const onPhone = useOnPhone(player);
  const reduceMotion = useReducedMotion();
  return (
    <MotionConfig reducedMotion="user">
      <div className={layout.desktopArea}>
        {/* The blur is on the desktop itself: a backdrop filter laid over it is dropped by the
            browser where the picture crops the desktop. */}
        <motion.div
          initial={false}
          animate={onPhone ? OUT_OF_FOCUS : IN_FOCUS}
          transition={reduceMotion ? INSTANT_TRANSITION : PHONE_TRANSITION}
          className={layout.desktop}
        >
          <DesktopMockup player={player} label={label} />
        </motion.div>
      </div>
      <AnimatePresence initial={false}>
        {onPhone ? (
          <motion.div
            key="phone"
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
            <div className={`pointer-events-none absolute inset-0 ${layout.phoneArea}`}>
              {caption ? (
                <motion.p variants={FADING_IN} className={layout.caption}>
                  {caption}
                </motion.p>
              ) : null}
              <motion.div aria-hidden="true" variants={RISING} className={layout.phone}>
                <PhoneFrame sidebar time="18:56">
                  <MobilePlugin />
                </PhoneFrame>
              </motion.div>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </MotionConfig>
  );
}
