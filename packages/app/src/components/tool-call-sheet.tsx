import React, { createContext, useContext, useCallback, useEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { BottomSheetScrollView } from "@gorhom/bottom-sheet";
import type {
  ToolCallDetail,
  ToolCallImage,
  McpToolIdentity,
} from "@getpaseo/protocol/agent-types";
import {
  IsolatedBottomSheetModal,
  type ContextBridge,
  useIsolatedBottomSheetVisibility,
} from "@/components/ui/isolated-bottom-sheet-modal";
import {
  SheetBottomInset,
  SheetHeaderView,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { RetainedPanelActivity, useRetainedPanelActive } from "@/components/retained-panel";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { useOverlayKeyHandler, type KeyboardInputEvent } from "@/keyboard";
import { OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { ICON_SIZE } from "@/styles/theme";
import type { ToolCallImageStatus } from "@/tool-calls/images";
import type { ToolCallIconComponent } from "@/utils/tool-call-icon";
import { ToolCallDetailsContent } from "./tool-call-details";
import {
  ToolCallSheetNestedOverlayContext,
  type RegisterToolCallSheetNestedOverlay,
} from "./tool-call-sheet-overlay";

// ----- Types -----

export interface ToolCallSheetData {
  toolName: string;
  mcp?: McpToolIdentity;
  displayName: string;
  summary?: string;
  detail?: ToolCallDetail;
  images?: readonly ToolCallImage[];
  status?: ToolCallImageStatus;
  serverId?: string;
  cwd?: string;
  occurrenceKey?: string;
  itemTimestampMs?: number;
  errorText?: string;
  icon: ToolCallIconComponent;
  showLoadingSkeleton?: boolean;
}

interface ToolCallSheetContextValue {
  openToolCall: (data: ToolCallSheetData) => void;
  closeToolCall: () => void;
}

// ----- Context -----

const ToolCallSheetContext = createContext<ToolCallSheetContextValue | null>(null);

export function useToolCallSheet(): ToolCallSheetContextValue {
  const context = useContext(ToolCallSheetContext);
  if (!context) {
    throw new Error("useToolCallSheet must be used within a ToolCallSheetProvider");
  }
  return context;
}

export function useToolCallSheetContextBridge(): ContextBridge {
  const context = useToolCallSheet();
  return useCallback(
    (children) => (
      <ToolCallSheetContext.Provider value={context}>{children}</ToolCallSheetContext.Provider>
    ),
    [context],
  );
}

interface ToolCallHeaderIconProps {
  icon: ToolCallIconComponent;
  size: number;
  color?: string;
}

function ToolCallHeaderIcon({ icon: Icon, size, color }: ToolCallHeaderIconProps) {
  return <Icon size={size} color={color} />;
}

const ThemedToolCallHeaderIcon = withUnistyles(ToolCallHeaderIcon, (theme) => ({
  color: theme.colors.foreground,
}));

export const ToolCallSheetModal = withUnistyles(IsolatedBottomSheetModal, (theme) => ({
  backgroundStyle: {
    backgroundColor: theme.colors.surface2,
    borderRadius: 16,
  },
  handleIndicatorStyle: {
    backgroundColor: theme.colors.palette.zinc[600],
  },
}));

// ----- Provider Component -----

interface ToolCallSheetProviderProps {
  children: ReactNode;
}

export function ToolCallSheetProvider({ children }: ToolCallSheetProviderProps) {
  const [sheetData, setSheetData] = React.useState<ToolCallSheetData | null>(null);
  const [isSheetOpen, setIsSheetOpen] = React.useState(false);
  const [nestedOverlayCount, setNestedOverlayCount] = React.useState(0);
  const nestedOverlaysRef = useRef<Set<() => void>>(new Set());

  const panelActive = useRetainedPanelActive({ subscribe: isSheetOpen });
  const sheetLayer = useGlobalOverlayLayer("modal", isSheetOpen);
  const hasNestedOverlay = nestedOverlayCount > 0;

  const snapPoints = useMemo(() => ["60%", "95%"], []);

  const openToolCall = useCallback((data: ToolCallSheetData) => {
    setSheetData(data);
    setIsSheetOpen(true);
  }, []);

  const closeToolCall = useCallback(() => {
    setIsSheetOpen(false);
  }, []);

  useEffect(() => {
    if (!panelActive && isSheetOpen) {
      setIsSheetOpen(false);
    }
  }, [isSheetOpen, panelActive]);

  const registerNestedOverlay = useCallback<RegisterToolCallSheetNestedOverlay>((close) => {
    nestedOverlaysRef.current.add(close);
    setNestedOverlayCount(nestedOverlaysRef.current.size);
    return () => {
      nestedOverlaysRef.current.delete(close);
      setNestedOverlayCount(nestedOverlaysRef.current.size);
    };
  }, []);

  const closeTopNestedOverlay = useCallback(() => {
    const latest = Array.from(nestedOverlaysRef.current).at(-1);
    latest?.();
  }, []);

  // When a nested overlay (such as AttachmentLightbox) is open above the sheet, yield Back and
  // Escape to it and register the nested close with OverlayDismissalScope so dismissing the
  // lightbox returns to ToolCallSheet instead of closing both.
  useDismissibleOverlay(isSheetOpen && hasNestedOverlay, closeTopNestedOverlay);

  const handleSheetKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      closeToolCall();
      return true;
    },
    [closeToolCall],
  );
  useOverlayKeyHandler({
    keys: ["Escape"],
    active: isSheetOpen && !hasNestedOverlay,
    layer: sheetLayer,
    onKeyDown: handleSheetKeyDown,
  });

  const {
    sheetRef: bottomSheetRef,
    handleSheetChange,
    handleSheetDismiss,
  } = useIsolatedBottomSheetVisibility({
    visible: isSheetOpen,
    onClose: closeToolCall,
    handlesBack: !hasNestedOverlay,
  });

  const handleToolCallSheetDismiss = useCallback(() => {
    handleSheetDismiss();
    setSheetData(null);
  }, [handleSheetDismiss]);

  const contextBridge = useCallback<ContextBridge>(
    (content) => (
      <RetainedPanelActivity active={panelActive}>
        <OverlayLayerProvider layer={sheetLayer}>
          <ToolCallSheetNestedOverlayContext.Provider value={registerNestedOverlay}>
            {content}
          </ToolCallSheetNestedOverlayContext.Provider>
        </OverlayLayerProvider>
      </RetainedPanelActivity>
    ),
    [panelActive, registerNestedOverlay, sheetLayer],
  );

  const contextValue = useMemo(
    () => ({ openToolCall, closeToolCall }),
    [openToolCall, closeToolCall],
  );

  return (
    <ToolCallSheetContext.Provider value={contextValue}>
      {children}
      <ToolCallSheetModal
        ref={bottomSheetRef}
        contextBridge={contextBridge}
        snapPoints={snapPoints}
        index={0}
        enableDynamicSizing={false}
        onChange={handleSheetChange}
        onDismiss={handleToolCallSheetDismiss}
        backdropOpacity={0.5}
        enablePanDownToClose={!hasNestedOverlay}
      >
        {sheetData && <ToolCallSheetContent data={sheetData} onClose={closeToolCall} />}
      </ToolCallSheetModal>
    </ToolCallSheetContext.Provider>
  );
}

// ----- Sheet Content Component -----

interface ToolCallSheetContentProps {
  data: ToolCallSheetData;
  onClose: () => void;
}

function ToolCallSheetContent({ data, onClose }: ToolCallSheetContentProps) {
  const {
    toolName,
    mcp,
    displayName,
    detail,
    images,
    status,
    serverId,
    cwd,
    occurrenceKey,
    itemTimestampMs,
    errorText,
    icon: IconComponent,
    showLoadingSkeleton,
  } = data;
  const header = useMemo<SheetHeader>(
    () => ({
      title: displayName,
      leading: <ThemedToolCallHeaderIcon icon={IconComponent} size={ICON_SIZE.md} />,
    }),
    [IconComponent, displayName],
  );

  return (
    <SheetBottomInset style={styles.container}>
      <SheetHeaderView header={header} onClose={onClose} closeTestID="tool-call-sheet-close" />

      {/* Content */}
      <BottomSheetScrollView style={styles.content} contentContainerStyle={styles.contentContainer}>
        <ToolCallDetailsContent
          toolName={toolName}
          mcp={mcp}
          detail={detail}
          images={images}
          status={status}
          serverId={serverId}
          cwd={cwd}
          occurrenceKey={occurrenceKey}
          itemTimestampMs={itemTimestampMs}
          errorText={errorText}
          fillAvailableHeight
          showLoadingSkeleton={showLoadingSkeleton}
        />
      </BottomSheetScrollView>
    </SheetBottomInset>
  );
}

// ----- Styles -----

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface2,
  },
  content: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface2,
  },
  contentContainer: {
    padding: 0,
    flexGrow: 1,
  },
}));
