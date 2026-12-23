import type { ReactNode } from "react";
import { DESIGN_HEIGHT, DESIGN_WIDTH } from "./geometry";
import type { ScenePlayer } from "./player";
import { ScaledMockup } from "./scaled-mockup";
import { MockupWindow } from "./window";

const RADIUS = 18;
const EDGE_CLASS = "ring-1 ring-mockup-ring shadow-[0_24px_64px_-24px_var(--color-mockup-shadow)]";
const EDGE_STYLE = {
  borderRadius: `${(RADIUS / DESIGN_WIDTH) * 100}% / ${(RADIUS / DESIGN_HEIGHT) * 100}%`,
};

/** The desktop app as a picture that fills the width it is given. */
export function DesktopMockup({ player, label }: { player: ScenePlayer; label: string }) {
  return (
    <ScaledMockup
      width={DESIGN_WIDTH}
      height={DESIGN_HEIGHT}
      borderRadius={RADIUS}
      label={label}
      className={EDGE_CLASS}
    >
      <MockupWindow player={player} />
    </ScaledMockup>
  );
}

/**
 * The outline of the app window, kept sharp around a desktop picture that goes out of focus, and
 * around what is laid over that picture.
 */
export function WindowEdge({ children }: { children: ReactNode }) {
  return (
    <div className={`relative overflow-hidden bg-background ${EDGE_CLASS}`} style={EDGE_STYLE}>
      {children}
    </div>
  );
}
