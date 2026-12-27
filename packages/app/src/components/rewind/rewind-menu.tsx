import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import FileText from "lucide-react-native/icons/file-text";
import Layers from "lucide-react-native/icons/layers";
import MessageSquare from "lucide-react-native/icons/message-square";
import Undo2 from "lucide-react-native/icons/undo-2";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTriggerButton,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import type { Theme } from "@/styles/theme";
import type { UserMessageItem } from "@/types/stream";
import { useRewindAgentMutation } from "./use-rewind-agent-mutation";
import {
  hasRewindCapabilities,
  type RewindMode,
  useRewindMenuItems,
} from "./use-rewind-capabilities";

interface RewindMenuProps {
  capabilities: AgentCapabilityFlags;
  rewoundText: string;
  onRewind: (input: { mode: RewindMode; rewoundText: string }) => Promise<void> | void;
  isPending?: boolean;
  testID?: string;
}

interface UserMessageRewindMenuProps {
  serverId?: string;
  agentId?: string;
  messageId?: string;
  client?: DaemonClient | null;
  images: UserMessageItem["images"];
  attachments: UserMessageItem["attachments"];
  capabilities: AgentCapabilityFlags;
  rewoundText: string;
  testID?: string;
}

const ThemedUndo2 = withUnistyles(Undo2);
const ThemedMessageSquare = withUnistyles(MessageSquare);
const ThemedFileText = withUnistyles(FileText);
const ThemedLayers = withUnistyles(Layers);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function getIcon(mode: RewindMode): ReactElement {
  switch (mode) {
    case "conversation":
      return <ThemedMessageSquare size={16} uniProps={foregroundColorMapping} />;
    case "files":
      return <ThemedFileText size={16} uniProps={foregroundColorMapping} />;
    case "both":
      return <ThemedLayers size={16} uniProps={foregroundColorMapping} />;
  }
}

function RewindMenuTrigger({
  triggerRef,
  isOpen,
  isLocked,
  onPress,
  testID,
}: {
  triggerRef: RefObject<View | null>;
  isOpen: boolean;
  isLocked: boolean;
  onPress: () => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const { finePointer } = usePointerCapabilities();
  const [mountTooltip, setMountTooltip] = useState(finePointer);
  if (finePointer && !mountTooltip) {
    setMountTooltip(true);
  }

  const triggerStyle = useMemo(
    () => [styles.trigger, isLocked ? styles.triggerDisabled : null],
    [isLocked],
  );

  const triggerButton = (
    <View style={styles.triggerSlot} collapsable={false}>
      <DropdownMenuTriggerButton
        ref={triggerRef}
        accessibilityLabel={t("rewind.tooltip")}
        accessibilityRole="button"
        disabled={isLocked}
        onPress={onPress}
        open={isOpen}
        style={triggerStyle}
        testID={`${testID}-trigger`}
      >
        {({ hovered, open }) => (
          <ThemedUndo2
            size={16}
            uniProps={hovered || open ? foregroundColorMapping : foregroundMutedColorMapping}
          />
        )}
      </DropdownMenuTriggerButton>
    </View>
  );

  if (!mountTooltip) {
    return triggerButton;
  }

  return (
    <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild>{triggerButton}</TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltipText}>{t("rewind.tooltip")}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

function RewindMenuPopover({
  capabilities,
  rewoundText,
  onRewind,
  isPending = false,
  isOpen,
  pendingMode,
  setPendingMode,
  setIsOpen,
  onOpenChange,
  triggerRef,
  testID,
}: {
  capabilities: AgentCapabilityFlags;
  rewoundText: string;
  onRewind: (input: { mode: RewindMode; rewoundText: string }) => Promise<void> | void;
  isPending?: boolean;
  isOpen: boolean;
  pendingMode: RewindMode | null;
  setPendingMode: (mode: RewindMode | null) => void;
  setIsOpen: (open: boolean) => void;
  onOpenChange: (next: boolean) => void;
  triggerRef: RefObject<View | null>;
  testID: string;
}) {
  const { t } = useTranslation();
  const items = useRewindMenuItems(capabilities);
  const isLocked = isPending || pendingMode !== null;

  const handleSelect = useCallback(
    (mode: RewindMode) => async () => {
      if (isLocked) return;
      setPendingMode(mode);
      try {
        await onRewind({ mode, rewoundText });
      } catch {
        // useRewindAgentMutation owns the toast; the menu only owns flow state.
      } finally {
        setPendingMode(null);
        setIsOpen(false);
      }
    },
    [isLocked, onRewind, rewoundText, setIsOpen, setPendingMode],
  );

  return (
    <DropdownMenu open={isOpen} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <DropdownMenuContent align="end" minWidth={220} side="bottom" testID={`${testID}-content`}>
        <View style={styles.warningHeader}>
          <Text style={styles.warningText}>{t("rewind.warning")}</Text>
        </View>
        <DropdownMenuSeparator />
        {items.map((item) => (
          <DropdownMenuItem
            key={item.mode}
            closeOnSelect={false}
            disabled={isLocked && pendingMode !== item.mode}
            leading={getIcon(item.mode)}
            onSelect={handleSelect(item.mode)}
            status={pendingMode === item.mode ? "pending" : undefined}
            testID={item.testID}
          >
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function useRewindMenuController(isPendingProp = false) {
  const triggerRef = useRef<View>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [pendingMode, setPendingMode] = useState<RewindMode | null>(null);
  const isLocked = isPendingProp || pendingMode !== null;

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next && pendingMode !== null) return;
      setIsOpen(next);
    },
    [pendingMode],
  );

  const handleTriggerPress = useCallback(() => {
    if (isLocked) return;
    setIsOpen((open) => !open);
  }, [isLocked]);

  return {
    triggerRef,
    isOpen,
    setIsOpen,
    pendingMode,
    setPendingMode,
    isLocked,
    handleOpenChange,
    handleTriggerPress,
  };
}

export const RewindMenu = memo(function RewindMenu({
  capabilities,
  rewoundText,
  onRewind,
  isPending = false,
  testID = "rewind-menu",
}: RewindMenuProps) {
  const controller = useRewindMenuController(isPending);

  if (!hasRewindCapabilities(capabilities)) {
    return null;
  }

  return (
    <>
      <RewindMenuTrigger
        triggerRef={controller.triggerRef}
        isOpen={controller.isOpen}
        isLocked={controller.isLocked}
        onPress={controller.handleTriggerPress}
        testID={testID}
      />
      {controller.isOpen ? (
        <RewindMenuPopover
          capabilities={capabilities}
          rewoundText={rewoundText}
          onRewind={onRewind}
          isPending={isPending}
          isOpen={controller.isOpen}
          pendingMode={controller.pendingMode}
          setPendingMode={controller.setPendingMode}
          setIsOpen={controller.setIsOpen}
          onOpenChange={controller.handleOpenChange}
          triggerRef={controller.triggerRef}
          testID={testID}
        />
      ) : null}
    </>
  );
});

function UserMessageRewindPopover({
  serverId,
  agentId,
  messageId,
  client,
  images,
  attachments,
  capabilities,
  rewoundText,
  isOpen,
  pendingMode,
  setPendingMode,
  setIsOpen,
  onOpenChange,
  triggerRef,
  testID,
}: UserMessageRewindMenuProps & {
  isOpen: boolean;
  pendingMode: RewindMode | null;
  setPendingMode: (mode: RewindMode | null) => void;
  setIsOpen: (open: boolean) => void;
  onOpenChange: (next: boolean) => void;
  triggerRef: RefObject<View | null>;
  testID: string;
}) {
  const rewindMutation = useRewindAgentMutation({
    serverId,
    agentId,
    client,
    messageId,
    images,
    attachments,
  });

  return (
    <RewindMenuPopover
      capabilities={capabilities}
      rewoundText={rewoundText}
      onRewind={rewindMutation.rewindAgent}
      isPending={rewindMutation.isPending}
      isOpen={isOpen}
      pendingMode={pendingMode}
      setPendingMode={setPendingMode}
      setIsOpen={setIsOpen}
      onOpenChange={onOpenChange}
      triggerRef={triggerRef}
      testID={testID}
    />
  );
}

/**
 * Rewind trigger for a chat row. Keeps `useRewindAgentMutation`, menu items, and `DropdownMenu`
 * unmounted until the user opens the menu.
 */
export const UserMessageRewindMenu = memo(function UserMessageRewindMenu({
  serverId,
  agentId,
  messageId,
  client,
  images,
  attachments,
  capabilities,
  rewoundText,
  testID = "rewind-menu",
}: UserMessageRewindMenuProps) {
  const controller = useRewindMenuController();

  if (!hasRewindCapabilities(capabilities)) {
    return null;
  }

  return (
    <>
      <RewindMenuTrigger
        triggerRef={controller.triggerRef}
        isOpen={controller.isOpen}
        isLocked={controller.isLocked}
        onPress={controller.handleTriggerPress}
        testID={testID}
      />
      {controller.isOpen ? (
        <UserMessageRewindPopover
          serverId={serverId}
          agentId={agentId}
          messageId={messageId}
          client={client}
          images={images}
          attachments={attachments}
          capabilities={capabilities}
          rewoundText={rewoundText}
          isOpen={controller.isOpen}
          pendingMode={controller.pendingMode}
          setPendingMode={controller.setPendingMode}
          setIsOpen={controller.setIsOpen}
          onOpenChange={controller.handleOpenChange}
          triggerRef={controller.triggerRef}
          testID={testID}
        />
      ) : null}
    </>
  );
});

const styles = StyleSheet.create((theme) => ({
  trigger: {
    padding: theme.spacing[1],
    paddingTop: theme.spacing[1],
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "transparent",
  },
  triggerDisabled: {
    opacity: theme.opacity[50],
  },
  triggerSlot: {
    alignSelf: "center",
  },
  tooltipText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  warningHeader: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[2],
  },
  warningText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
