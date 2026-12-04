import { useCallback, type ReactNode, type RefObject } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { MenuSurface, useMenuContext, type MenuSurfaceProps } from "@/components/ui/menu";
import { ToastApiProvider, type useToast } from "@/contexts/toast-context";
import type { createPluginClientStateSource } from "./client-state/source";
import { PluginInstallationProvider } from "./installation-provider";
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
  "children" | "pages" | "sheetTitle" | "sheetTrailing" | "side" | "align" | "offset" | "testID"
>;

/**
 * The surface every plugin popover opens in: anchored to its trigger on wide layouts, a bottom
 * sheet on compact ones when the enclosing `MenuRoot` uses `compactMode="sheet"`.
 */
export function PluginPopoverSurface(props: PluginPopoverSurfaceProps) {
  return <MenuSurface {...props} minWidth={280} maxWidth={420} maxHeight={440} scrollable />;
}

export function PluginPopoverContent({ children }: { children: ReactNode }) {
  return <View style={styles.content}>{children}</View>;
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

const styles = StyleSheet.create((theme) => ({
  content: { padding: theme.spacing[3], gap: theme.spacing[2] },
}));
