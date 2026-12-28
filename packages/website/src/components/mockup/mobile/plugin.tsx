import { ReleaseRadar } from "../release-radar";
import { ScaledMockup } from "../scaled-mockup";
import { MobileExplorerTabs } from "./explorer-tabs";

// The panel is drawn at the desktop's text size. Laid out this narrow and scaled up to the width of
// the phone, its text is as large as the rest of the phone's.
const PANEL_W = 312;
const PANEL_H = 610;
const PANEL_STYLE = { width: PANEL_W, height: PANEL_H };

/** The desktop's plugin panel, open on the phone. */
export function MobilePlugin() {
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
