import { memo, useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import Split from "lucide-react-native/icons/split";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTriggerButton,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { ICON_SIZE, type Theme } from "@/styles/theme";

export type AssistantForkTarget = "tab" | "workspace";

interface AssistantForkMenuProps {
  onFork: (target: AssistantForkTarget) => Promise<void> | void;
  testID?: string;
}

const ThemedSplit = withUnistyles(Split);

const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function AssistantForkMenuPopover({
  isOpen,
  onOpenChange,
  triggerRef,
  isLocked,
  pendingTarget,
  onSelect,
  testID,
}: {
  isOpen: boolean;
  onOpenChange: (next: boolean) => void;
  triggerRef: RefObject<View | null>;
  isLocked: boolean;
  pendingTarget: AssistantForkTarget | null;
  onSelect: (target: AssistantForkTarget) => () => Promise<void>;
  testID: string;
}) {
  const { t } = useTranslation();
  const forkIcon = useMemo(
    () => <ThemedSplit size={ICON_SIZE.sm} uniProps={foregroundColorMapping} />,
    [],
  );

  return (
    <DropdownMenu open={isOpen} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <DropdownMenuContent align="start" minWidth={220} side="bottom" testID={`${testID}-content`}>
        <DropdownMenuItem
          closeOnSelect={false}
          disabled={isLocked && pendingTarget !== "tab"}
          leading={forkIcon}
          onSelect={onSelect("tab")}
          status={pendingTarget === "tab" ? "pending" : undefined}
          testID={`${testID}-new-tab`}
        >
          {t("message.actions.forkInNewTab")}
        </DropdownMenuItem>
        <DropdownMenuItem
          closeOnSelect={false}
          disabled={isLocked && pendingTarget !== "workspace"}
          leading={forkIcon}
          onSelect={onSelect("workspace")}
          status={pendingTarget === "workspace" ? "pending" : undefined}
          testID={`${testID}-new-workspace`}
        >
          {t("message.actions.forkInNewWorkspace")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const AssistantForkMenu = memo(function AssistantForkMenu({
  onFork,
  testID = "assistant-fork-menu",
}: AssistantForkMenuProps) {
  const { t } = useTranslation();
  const { finePointer } = usePointerCapabilities();
  // Latch once enabled so fine -> coarse pointer switches keep trigger identity stable, while
  // touch-first mobile rows never mount Tooltip/TooltipTrigger/TooltipContent.
  const [mountTooltip, setMountTooltip] = useState(finePointer);
  if (finePointer && !mountTooltip) {
    setMountTooltip(true);
  }
  const triggerRef = useRef<View>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<AssistantForkTarget | null>(null);
  const isLocked = pendingTarget !== null;

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next && pendingTarget !== null) return;
      setIsOpen(next);
    },
    [pendingTarget],
  );

  const handleTriggerPress = useCallback(() => {
    if (isLocked) return;
    setIsOpen((open) => !open);
  }, [isLocked]);

  const handleSelect = useCallback(
    (target: AssistantForkTarget) => async () => {
      if (isLocked) return;
      setPendingTarget(target);
      try {
        await onFork(target);
      } finally {
        setPendingTarget(null);
        setIsOpen(false);
      }
    },
    [isLocked, onFork],
  );

  const triggerStyle = useMemo(
    () => [styles.trigger, isLocked ? styles.triggerDisabled : null],
    [isLocked],
  );

  const triggerButton = (
    <View style={styles.triggerSlot} collapsable={false}>
      <DropdownMenuTriggerButton
        ref={triggerRef}
        accessibilityLabel={t("message.actions.forkMenu")}
        accessibilityRole="button"
        disabled={isLocked}
        onPress={handleTriggerPress}
        open={isOpen}
        style={triggerStyle}
        testID={`${testID}-trigger`}
      >
        {({ hovered, open }) => (
          <ThemedSplit
            size={ICON_SIZE.sm}
            uniProps={hovered || open ? foregroundColorMapping : foregroundMutedColorMapping}
          />
        )}
      </DropdownMenuTriggerButton>
    </View>
  );

  return (
    <>
      {mountTooltip ? (
        <Tooltip delayDuration={250} enabledOnDesktop enabledOnMobile={false}>
          <TooltipTrigger asChild>{triggerButton}</TooltipTrigger>
          <TooltipContent side="top" align="center" offset={8}>
            <Text style={styles.tooltipText}>{t("message.actions.forkMenu")}</Text>
          </TooltipContent>
        </Tooltip>
      ) : (
        triggerButton
      )}
      {isOpen ? (
        <AssistantForkMenuPopover
          isOpen={isOpen}
          onOpenChange={handleOpenChange}
          triggerRef={triggerRef}
          isLocked={isLocked}
          pendingTarget={pendingTarget}
          onSelect={handleSelect}
          testID={testID}
        />
      ) : null}
    </>
  );
});

const styles = StyleSheet.create((theme) => ({
  trigger: {
    padding: theme.spacing[1],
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
}));
