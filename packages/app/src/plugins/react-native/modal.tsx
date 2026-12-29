import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import type { ModalComponent, ModalContentProps, ModalProps } from "@getpaseo/plugin/client/ui";
import { usePluginRuntimeContextBridge } from "@getpaseo/plugin/client/host";
import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from "react";
import type { ViewStyle } from "react-native";
import { useAssistantFileLinkEnvironmentBridge } from "@/assistant-file-links";
import { useMarkdownOccurrenceBridge } from "@/components/markdown/occurrence-context";
import { SeparateSettingsCards } from "@/components/settings";
import { ToastApiProvider, useToast as useAppToast } from "@/contexts/toast-api-context";
import { usePluginMarkdownSurfaceBridge } from "../markdown-surface";
import { usePluginInstallationServerIdBridge } from "../installation-provider";
import { PluginOverlayLeaveProvider, useLeavePluginOverlay } from "../overlay-leave";

interface ModalContextValue {
  open: boolean;
  dismiss(): void;
  header: {
    title: string;
    leading?: ReactNode;
  };
}

const ModalContext = createContext<ModalContextValue | null>(null);
const footerStyle: ViewStyle = {
  paddingHorizontal: 0,
  paddingVertical: 0,
  borderTopWidth: 0,
  flexDirection: "column",
  alignItems: "stretch",
  gap: 0,
};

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

function ModalContent({
  children,
  style,
  contentContainerStyle,
  scrollable = true,
  footer,
}: ModalContentProps) {
  const modal = useModalContext();
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const bridgePluginRuntime = usePluginRuntimeContextBridge();
  const bridgePluginServerId = usePluginInstallationServerIdBridge();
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
    (content: ReactNode) => (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          {bridgeMarkdownOccurrence(
            bridgeFileLinkEnvironment(
              bridgePluginServerId(
                bridgePluginRuntime(
                  bridgeMarkdownSurface(<SeparateSettingsCards>{content}</SeparateSettingsCards>),
                ),
              ),
            ),
          )}
        </ToastApiProvider>
      </QueryClientProvider>
    ),
    [
      bridgeMarkdownSurface,
      bridgeFileLinkEnvironment,
      bridgeMarkdownOccurrence,
      bridgePluginRuntime,
      bridgePluginServerId,
      queryClient,
      toast,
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
      footer={footer}
      footerContainerStyle={footerStyle}
      stableFooterViewport
      desktopHeight={scrollable ? undefined : "85%"}
    >
      <PluginOverlayLeaveProvider value={leave}>{children}</PluginOverlayLeaveProvider>
    </AdaptiveModalSheet>
  );
}

export const Modal: ModalComponent = Object.assign(ModalRoot, {
  Content: ModalContent,
  supportsFooter: true,
});
