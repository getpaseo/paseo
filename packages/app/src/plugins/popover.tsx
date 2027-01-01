import { useCallback, type ReactNode, type RefObject } from "react";
import type { View } from "react-native";
import { MenuSurface, useMenuContext, type MenuSurfaceProps } from "@/components/ui/menu";
import { ToastApiProvider, type useToast } from "@/contexts/toast-context";
import type { createPluginClientStateSource } from "./client-state/source";
import { PluginInstallationProvider } from "./installation-provider";
import { PluginOverlayLeaveProvider } from "./overlay-leave";
import { PluginSurfaceScope } from "./shortcuts";
import type { InstalledPlugin } from "./types";

export interface PluginEnvironment {
  installation: InstalledPlugin;
  state: ReturnType<typeof createPluginClientStateSource>;
  toast: ReturnType<typeof useToast>;
}

interface PluginEnvironmentProviderProps {
  environment: PluginEnvironment;
  children: ReactNode;
}

/**
 * The providers plugin UI runs under. Render it around a contribution and again inside every
 * surface it opens: native sheets teleport their children, so providers around the trigger alone
 * cannot reach a popover body.
 */
export function PluginEnvironmentProvider({
  environment,
  children,
}: PluginEnvironmentProviderProps) {
  return (
    <ToastApiProvider api={environment.toast}>
      <PluginInstallationProvider plugin={environment.installation} state={environment.state}>
        {children}
      </PluginInstallationProvider>
    </ToastApiProvider>
  );
}

type PluginPopoverSurfaceProps = Pick<
  MenuSurfaceProps,
  | "children"
  | "pages"
  | "sheetTitle"
  | "sheetTrailing"
  | "side"
  | "align"
  | "offset"
  | "scrollable"
  | "testID"
  | "minWidth"
  | "maxWidth"
>;

/**
 * The surface every plugin popover opens in: anchored to its trigger on wide layouts, a bottom
 * sheet on compact ones when the enclosing `MenuRoot` uses `compactMode="sheet"`. Hands plugins a
 * raw bounded canvas (`scrollable={false}`) unless a menu caller opts into `scrollable`.
 */
export function PluginPopoverSurface({
  minWidth = 280,
  maxWidth = 420,
  scrollable = false,
  ...props
}: PluginPopoverSurfaceProps) {
  return (
    <MenuSurface
      {...props}
      minWidth={minWidth}
      maxWidth={maxWidth}
      maxHeight={440}
      scrollable={scrollable}
    />
  );
}

/**
 * Raw canvas boundary inside `PluginPopoverSurface`. Hands spacing and flex sizing directly to
 * the plugin so `<View style={{ flex: 1, minHeight: 0 }}>` + `<ScrollView style={{ flex: 1 }}>`
 * receives the bounded host container without an intermediate wrapper breaking flex sizing.
 * While open, the popover is the plugin surface the user is in, so its scopes take the keys.
 * `leave` closes what the popover covers the app with, for links that go elsewhere.
 */
export function PluginPopoverContent({
  leave,
  children,
}: {
  leave: () => void;
  children: ReactNode;
}) {
  return (
    <PluginOverlayLeaveProvider value={leave}>
      <PluginSurfaceScope active>{children}</PluginSurfaceScope>
    </PluginOverlayLeaveProvider>
  );
}

function assignRef(ref: RefObject<View | null>, node: View | null) {
  Object.assign(ref, { current: node });
}

/**
 * Shared popover anchor plumbing for declarative plugin item slots (`SidebarRow`, `ComposerPill`).
 * `anchorTo` moves the anchor to the pressed element; `offerAnchor` sets it only when nothing is
 * anchored; `releaseAnchor` drops a departing element; `anchorToFallback` covers items with none.
 */
export function usePluginPopoverAnchor(name: string): {
  triggerRef: RefObject<View | null>;
  anchorTo: (node: View | null) => void;
  offerAnchor: (node: View | null) => void;
  releaseAnchor: (node: View | null) => void;
  anchorToFallback: (fallback: RefObject<View | null>) => void;
} {
  const { triggerRef } = useMenuContext(name);
  const anchorTo = useCallback((node: View | null) => assignRef(triggerRef, node), [triggerRef]);
  const offerAnchor = useCallback(
    (node: View | null) => {
      if (!triggerRef.current) assignRef(triggerRef, node);
    },
    [triggerRef],
  );
  const releaseAnchor = useCallback(
    (node: View | null) => {
      if (triggerRef.current === node) assignRef(triggerRef, null);
    },
    [triggerRef],
  );
  const anchorToFallback = useCallback(
    (fallback: RefObject<View | null>) => offerAnchor(fallback.current),
    [offerAnchor],
  );
  return { triggerRef, anchorTo, offerAnchor, releaseAnchor, anchorToFallback };
}
