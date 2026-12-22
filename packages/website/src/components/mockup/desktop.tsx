import { DESIGN_HEIGHT, DESIGN_WIDTH } from "./geometry";
import type { ScenePlayer } from "./player";
import { ScaledMockup } from "./scaled-mockup";
import { MockupWindow } from "./window";

/** The desktop app as a picture that fills the width it is given. */
export function DesktopMockup({ player, label }: { player: ScenePlayer; label: string }) {
  return (
    <ScaledMockup
      width={DESIGN_WIDTH}
      height={DESIGN_HEIGHT}
      borderRadius={18}
      label={label}
      className="ring-1 ring-mockup-ring shadow-[0_24px_64px_-24px_var(--color-mockup-shadow)]"
    >
      <MockupWindow player={player} />
    </ScaledMockup>
  );
}
