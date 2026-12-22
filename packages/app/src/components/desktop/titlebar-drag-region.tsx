import { useIsMobilePanelActive } from "@/mobile-panels/settled-panel";
import { getIsElectronRuntime, useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";

/**
 * VS Code-style titlebar drag region for Electron.
 *
 * Copied from VS Code at commit daa0a70:
 *   - titlebarPart.ts:463-464  → prepend(container, $('div.titlebar-drag-region'))
 *   - titlebarpart.css:57-64   → position: absolute, full size, -webkit-app-region: drag
 *   - titlebarpart.css:249-260 → top-edge resizer, no-drag, 4px
 *
 * VS Code's drag region is a static DOM element — no z-index, no pointer-events,
 * no state, no event listeners. Interactive controls only receive no-drag when
 * they sit inside a drag container, an overlay/modal host, or an explicit
 * window-owned chrome slot (see public/index.html). Controls in ordinary window
 * content emit no app regions and use normal DOM hit testing, so scrolled
 * viewports and parked browser webviews cannot subtract unclipped rects from
 * the titlebar.
 *
 * The resizer is Windows/Linux only (titlebarpart.css:249 scopes to .windows/.linux).
 * On macOS, Electron handles edge resize natively.
 */

/** Reserves a clickable area for a window-owned control mounted outside a drag container. */
export const WINDOW_NO_DRAG_DATASET = { "window-no-drag": "" };

/** Marks an in-app overlay/portal host whose interactive controls can float over the titlebar. */
export const WINDOW_OVERLAY_HOST_DATASET = { "window-overlay-host": "" };

export const titlebarDragSurfaceStyle: React.CSSProperties = {
  cursor: "default",
  // @ts-expect-error — WebkitAppRegion is not in CSSProperties
  WebkitAppRegion: "drag",
};

const DRAG_OVERLAY_STYLE: React.CSSProperties = {
  ...titlebarDragSurfaceStyle,
  top: 0,
  left: 0,
  display: "block",
  position: "absolute",
  width: "100%",
  height: "100%",
};

const TOP_RESIZER_STYLE: React.CSSProperties = {
  position: "absolute",
  top: 0,
  left: 0,
  width: "100%",
  height: 4,
  // @ts-expect-error — WebkitAppRegion is not in CSSProperties
  WebkitAppRegion: "no-drag",
};

/**
 * Static drag overlay and top-edge resizer. Returns null on non-Electron.
 * Place as FIRST child of any positioned container that should be draggable.
 */
export function TitlebarDragRegion({ inWorkspaceDrawer = false }: { inWorkspaceDrawer?: boolean }) {
  // Electron hit-tests drag regions through overlays. Keep only the drawer's blank strip draggable.
  const sidebarOpen = useIsMobilePanelActive("agent-list");
  const drawerOpen = useIsCompactFormFactor() && sidebarOpen;
  if (isNative || !getIsElectronRuntime() || drawerOpen !== inWorkspaceDrawer) {
    return null;
  }

  return (
    <>
      {/* Drag overlay — VS Code .titlebar-drag-region (titlebarpart.css:57-64) */}
      <div data-window-drag-region="" style={DRAG_OVERLAY_STYLE} />
      {/* Top-edge resizer — VS Code .resizer (titlebarpart.css:249-256) */}
      <div style={TOP_RESIZER_STYLE} />
    </>
  );
}
