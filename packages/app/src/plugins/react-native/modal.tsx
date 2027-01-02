import type { ModalComponent, ModalContentProps, ModalProps } from "@getpaseo/plugin/client/ui";
import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from "react";
import { useAssistantFileLinkEnvironmentBridge } from "@/assistant-file-links";
import { useMarkdownOccurrenceBridge } from "@/components/markdown/occurrence-context";
import { SeparateSettingsCards } from "@/components/settings";
import { usePluginMarkdownSurfaceBridge } from "../markdown-surface";
import { PluginOverlayLeaveProvider, useLeavePluginOverlay } from "../overlay-leave";
import { usePluginPortalContextBridge } from "./portal-context-bridge";

interface ModalContextValue {
  open: boolean;
  dismiss(): void;
  header: {
    title: string;
    leading?: ReactNode;
  };
}

const ModalContext = createContext<ModalContextValue | null>(null);

function ModalRoot({ title, icon, open, onOpenChange, children }: ModalProps) {
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const dismiss = useCallback(() => onOpenChangeRef.current(false), []);
  const header = useMemo(() => ({ title, leading: icon }), [icon, title]);
  const value = useMemo(() => ({ open, dismiss, header }), [dismiss, header, open]);
  return <ModalContext.Provider value={value}>{children}</ModalContext.Provider>;
}

function useModalContext(): ModalContextValue {
  const context = useContext(ModalContext);
  if (!context) throw new Error("Modal.Content must be rendered inside Modal");
  return context;
}

export function resolveModalDesktopHeight(
  scrollable: boolean,
  sizing: ModalContentProps["desktopSizing"],
) {
  return scrollable || sizing === "content" ? undefined : "85%";
}

function ModalContent({
  children,
  style,
  contentContainerStyle,
  scrollable = true,
  desktopSizing = "fill",
}: ModalContentProps) {
  const modal = useModalContext();
  const bridgePluginPortal = usePluginPortalContextBridge();
  const bridgeFileLinkEnvironment = useAssistantFileLinkEnvironmentBridge();
  const bridgeMarkdownOccurrence = useMarkdownOccurrenceBridge();
  const bridgeMarkdownSurface = usePluginMarkdownSurfaceBridge();
  // Leaving from inside the modal also leaves the overlay that opened it.
  const leaveOuterOverlay = useLeavePluginOverlay();
  const { dismiss } = modal;
  const leave = useCallback(() => {
    dismiss();
    leaveOuterOverlay();
  }, [dismiss, leaveOuterOverlay]);
  const contextBridge = useCallback(
    (content: ReactNode) =>
      bridgePluginPortal(
        bridgeMarkdownOccurrence(
          bridgeFileLinkEnvironment(
            bridgeMarkdownSurface(<SeparateSettingsCards>{content}</SeparateSettingsCards>),
          ),
        ),
      ),
    [
      bridgeFileLinkEnvironment,
      bridgeMarkdownOccurrence,
      bridgeMarkdownSurface,
      bridgePluginPortal,
    ],
  );
  const { AdaptiveModalSheet } =
    require("../../components/adaptive-modal-sheet") as typeof import("../../components/adaptive-modal-sheet");

  return (
    <AdaptiveModalSheet
      visible={modal.open}
      onClose={modal.dismiss}
      header={modal.header}
      contextBridge={contextBridge}
      bodyStyle={style}
      contentStyle={contentContainerStyle}
      scrollable={scrollable}
      desktopHeight={resolveModalDesktopHeight(scrollable, desktopSizing)}
    >
      <PluginOverlayLeaveProvider value={leave}>{children}</PluginOverlayLeaveProvider>
    </AdaptiveModalSheet>
  );
}

export const Modal: ModalComponent = Object.assign(ModalRoot, { Content: ModalContent });
