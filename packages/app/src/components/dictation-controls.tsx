import { useCallback, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import X from "lucide-react-native/icons/x";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import RefreshCcw from "lucide-react-native/icons/refresh-ccw";
import Download from "lucide-react-native/icons/download";
import Pencil from "lucide-react-native/icons/pencil";
import Smartphone from "lucide-react-native/icons/smartphone";
import Laptop from "lucide-react-native/icons/laptop";
import Headset from "lucide-react-native/icons/headset";
import Usb from "lucide-react-native/icons/usb";
import Route from "lucide-react-native/icons/route";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { DictationAudioInputDevice, DictationAudioInputKind } from "@/audio";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { FOOTER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { isNative } from "@/constants/platform";
import { awaitsDictationDecision, type DictationStatus } from "@/dictation";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import {
  DICTATION_BUTTON_SIZE,
  DictationButton,
  DictationReadout,
  DictationSpinner,
} from "./dictation-accent";

export interface DictationInputChooserProps {
  devices: readonly DictationAudioInputDevice[];
  activeDevice: DictationAudioInputDevice | null;
  preferredDeviceId: string | null;
  disconnectedPreferredDevice: DictationAudioInputDevice | null;
  switching: boolean;
  pendingDeviceId: string | null;
  onOpen: () => void;
  onSelectDevice: (deviceId: string | null) => void;
}

interface DictationOverlayProps {
  volume: number;
  duration: number;
  status: DictationStatus;
  onCancel: () => void;
  onAccept: () => void;
  onAcceptAndSend: () => void;
  onRetry: () => void;
  onSaveRecording?: () => void;
  onDiscard: () => void;
  inputChooser?: DictationInputChooserProps;
}

function inferKindFromDeviceId(deviceId: string): DictationAudioInputKind {
  if (deviceId.startsWith("android:bt:")) return "bluetooth";
  if (deviceId === "android:wired") return "wired";
  if (deviceId.startsWith("android:usb")) return "usb";
  return "builtin";
}

function formatDeviceLabel(t: TFunction, device: DictationAudioInputDevice): string {
  switch (device.kind) {
    case "builtin":
      return t("message.dictation.input.phoneMicrophone");
    case "wired":
      return t("message.dictation.input.wiredHeadset");
    case "usb":
      return device.name.trim() && device.name !== "USB microphone"
        ? device.name
        : t("message.dictation.input.usbMicrophone");
    case "bluetooth":
      return device.name.trim() || t("message.dictation.input.bluetoothHeadset");
  }
}

function formatDisconnectedLabel(
  t: TFunction,
  deviceId: string,
  remembered: DictationAudioInputDevice | null,
): string {
  if (remembered) {
    return formatDeviceLabel(t, remembered);
  }
  switch (inferKindFromDeviceId(deviceId)) {
    case "bluetooth":
      return t("message.dictation.input.bluetoothHeadset");
    case "wired":
      return t("message.dictation.input.wiredHeadset");
    case "usb":
      return t("message.dictation.input.usbMicrophone");
    case "builtin":
      return t("message.dictation.input.phoneMicrophone");
  }
}

function renderActiveButtonGlyph(
  kind: DictationAudioInputKind,
  switching: boolean,
  useMobileBuiltInIcon: boolean,
) {
  if (switching) {
    return <ThemedLoadingSpinner uniProps={onAccentColorMapping} size="small" />;
  }
  switch (kind) {
    case "bluetooth":
    case "wired":
      return <ThemedHeadset uniProps={onAccentIconMapping} strokeWidth={2} />;
    case "usb":
      return <ThemedUsb uniProps={onAccentIconMapping} strokeWidth={2} />;
    case "builtin":
      return useMobileBuiltInIcon ? (
        <ThemedSmartphone uniProps={onAccentIconMapping} strokeWidth={2} />
      ) : (
        <ThemedLaptop uniProps={onAccentIconMapping} strokeWidth={2} />
      );
  }
}

function renderMenuDeviceIcon(kind: DictationAudioInputKind, useMobileBuiltInIcon: boolean) {
  switch (kind) {
    case "bluetooth":
    case "wired":
      return <ThemedHeadset size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
    case "usb":
      return <ThemedUsb size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
    case "builtin":
      return useMobileBuiltInIcon ? (
        <ThemedSmartphone size={ICON_SIZE.sm} uniProps={mutedIconMapping} />
      ) : (
        <ThemedLaptop size={ICON_SIZE.sm} uniProps={mutedIconMapping} />
      );
  }
}

/**
 * Fills the composer while a recording is captured, transcribed or waiting on a decision. It holds
 * controls only, at one size. `DictationToasts` says what went wrong.
 */
export function DictationOverlay({
  volume,
  duration,
  status,
  onCancel,
  onAccept,
  onAcceptAndSend,
  onRetry,
  onSaveRecording,
  onDiscard,
  inputChooser,
}: DictationOverlayProps) {
  const { t } = useTranslation();
  const awaitsDecision = awaitsDictationDecision(status);
  const canChooseInput =
    inputChooser !== undefined && (status.kind === "recording" || status.kind === "paused");

  if (status.kind === "idle") {
    return null;
  }

  const cancelButton = (
    <DictationButton
      tone="dim"
      size="regular"
      onPress={awaitsDecision ? onDiscard : onCancel}
      accessibilityLabel={t(
        awaitsDecision ? "message.dictation.discard" : "message.dictation.cancel",
      )}
    >
      <ThemedX uniProps={onAccentIconMapping} strokeWidth={2.5} />
    </DictationButton>
  );

  return (
    <View testID="dictation-bar" style={styles.container}>
      {inputChooser ? (
        <View style={styles.leading}>
          {cancelButton}
          {canChooseInput ? <DictationInputChooserButton {...inputChooser} /> : null}
        </View>
      ) : (
        cancelButton
      )}

      <View style={styles.center}>
        <DictationReadout status={status} volume={volume} duration={duration} size="regular" />
      </View>

      <View style={styles.actions}>
        <DictationActions
          status={status}
          onAccept={onAccept}
          onAcceptAndSend={onAcceptAndSend}
          onRetry={onRetry}
          onSaveRecording={onSaveRecording}
        />
      </View>
    </View>
  );
}

function DictationInputDeviceMenuItem({
  device,
  selected,
  isPending,
  showInUse,
  useMobileBuiltInIcon,
  onSelectDevice,
}: {
  device: DictationAudioInputDevice;
  selected: boolean;
  isPending: boolean;
  showInUse: boolean;
  useMobileBuiltInIcon: boolean;
  onSelectDevice: (deviceId: string | null) => void;
}) {
  const { t } = useTranslation();
  const leading = useMemo(
    () => renderMenuDeviceIcon(device.kind, useMobileBuiltInIcon),
    [device.kind, useMobileBuiltInIcon],
  );
  const handleSelect = useCallback(() => onSelectDevice(device.id), [device.id, onSelectDevice]);
  return (
    <DropdownMenuItem
      leading={leading}
      description={showInUse ? t("message.dictation.input.inUse") : undefined}
      selected={selected}
      status={isPending ? "pending" : "idle"}
      onSelect={handleSelect}
      testID={`dictation-input-option-${device.id}`}
    >
      {formatDeviceLabel(t, device)}
    </DropdownMenuItem>
  );
}

function DictationInputChooserButton({
  devices,
  activeDevice,
  preferredDeviceId,
  disconnectedPreferredDevice,
  switching,
  pendingDeviceId,
  onOpen,
  onSelectDevice,
}: DictationInputChooserProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const useMobileBuiltInIcon = isNative || isCompact;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (next) {
        onOpen();
      }
      setOpen(next);
    },
    [onOpen],
  );
  const handleToggleOpen = useCallback(() => handleOpenChange(!open), [handleOpenChange, open]);
  const handleSelectDefault = useCallback(() => onSelectDevice(null), [onSelectDevice]);

  const defaultDevice = devices.find((device) => device.isDefault) ?? devices[0] ?? null;
  const effectiveActive = activeDevice ?? defaultDevice;
  const activeKind: DictationAudioInputKind = effectiveActive?.kind ?? "builtin";
  const activeLabel = effectiveActive
    ? formatDeviceLabel(t, effectiveActive)
    : t("message.dictation.input.phoneMicrophone");
  const defaultDescription = defaultDevice
    ? formatDeviceLabel(t, defaultDevice)
    : t("message.dictation.input.phoneMicrophone");

  const isPreferredDisconnected =
    preferredDeviceId !== null && !devices.some((device) => device.id === preferredDeviceId);
  const disconnectedKind =
    disconnectedPreferredDevice?.kind ??
    (preferredDeviceId ? inferKindFromDeviceId(preferredDeviceId) : "bluetooth");

  const routeIcon = useMemo(
    () => <ThemedRoute size={ICON_SIZE.sm} uniProps={mutedIconMapping} />,
    [],
  );
  const disconnectedIcon = useMemo(
    () => renderMenuDeviceIcon(disconnectedKind, useMobileBuiltInIcon),
    [disconnectedKind, useMobileBuiltInIcon],
  );

  return (
    <View ref={triggerRef} collapsable={false}>
      <DictationButton
        tone="soft"
        size="regular"
        onPress={handleToggleOpen}
        accessibilityLabel={t("message.dictation.input.selectMicrophone", {
          device: activeLabel,
        })}
      >
        {renderActiveButtonGlyph(activeKind, switching, useMobileBuiltInIcon)}
      </DictationButton>

      <DropdownMenu
        open={open}
        onOpenChange={handleOpenChange}
        triggerRef={triggerRef}
        compactMode="sheet"
      >
        <DropdownMenuContent
          sheetTitle={t("message.dictation.input.title")}
          side="top"
          align="start"
          minWidth={220}
          testID="dictation-input-menu"
        >
          <DropdownMenuItem
            leading={routeIcon}
            description={defaultDescription}
            selected={preferredDeviceId === null}
            onSelect={handleSelectDefault}
            testID="dictation-input-option-default"
          >
            {t("message.dictation.input.systemDefault")}
          </DropdownMenuItem>

          {devices.map((device) => (
            <DictationInputDeviceMenuItem
              key={device.id}
              device={device}
              selected={preferredDeviceId === device.id}
              isPending={switching && pendingDeviceId === device.id}
              showInUse={isPreferredDisconnected && effectiveActive?.id === device.id}
              useMobileBuiltInIcon={useMobileBuiltInIcon}
              onSelectDevice={onSelectDevice}
            />
          ))}

          {isPreferredDisconnected && preferredDeviceId ? (
            <DropdownMenuItem
              leading={disconnectedIcon}
              description={t("message.dictation.input.disconnected")}
              disabled
              selected
              testID={`dictation-input-option-${preferredDeviceId}`}
            >
              {formatDisconnectedLabel(t, preferredDeviceId, disconnectedPreferredDevice)}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

function DictationActions({
  status,
  onAccept,
  onAcceptAndSend,
  onRetry,
  onSaveRecording,
}: Pick<
  DictationOverlayProps,
  "status" | "onAccept" | "onAcceptAndSend" | "onRetry" | "onSaveRecording"
>) {
  const { t } = useTranslation();

  if (status.kind === "uploading" || awaitsDictationDecision(status)) {
    return (
      <>
        {onSaveRecording ? (
          <DictationButton
            tone="soft"
            size="regular"
            onPress={onSaveRecording}
            accessibilityLabel={t("message.dictation.saveRecording")}
          >
            <ThemedDownload uniProps={onAccentIconMapping} strokeWidth={2.5} />
          </DictationButton>
        ) : null}
        {status.kind === "uploading" ? (
          <DictationSpinner size="regular" />
        ) : (
          <DictationButton
            tone="solid"
            size="regular"
            onPress={onRetry}
            accessibilityLabel={t("message.dictation.retry")}
          >
            <ThemedRefreshCcw uniProps={accentIconMapping} strokeWidth={2.5} />
          </DictationButton>
        )}
      </>
    );
  }
  return (
    <>
      <DictationButton
        tone="soft"
        size="regular"
        onPress={onAccept}
        accessibilityLabel={t("message.dictation.insert")}
      >
        <ThemedPencil uniProps={onAccentIconMapping} strokeWidth={2.5} />
      </DictationButton>
      <DictationButton
        tone="solid"
        size="regular"
        onPress={onAcceptAndSend}
        accessibilityLabel={t("message.dictation.insertAndSend")}
      >
        <ThemedArrowUp uniProps={accentIconMapping} strokeWidth={2.5} />
      </DictationButton>
    </>
  );
}

const ThemedX = withUnistyles(X);
const ThemedArrowUp = withUnistyles(ArrowUp);
const ThemedDownload = withUnistyles(Download);
const ThemedPencil = withUnistyles(Pencil);
const ThemedRefreshCcw = withUnistyles(RefreshCcw);
const ThemedSmartphone = withUnistyles(Smartphone);
const ThemedLaptop = withUnistyles(Laptop);
const ThemedHeadset = withUnistyles(Headset);
const ThemedUsb = withUnistyles(Usb);
const ThemedRoute = withUnistyles(Route);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const onAccentColorMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
});
const onAccentIconMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
  size: theme.iconSize.lg,
});
const accentIconMapping = (theme: Theme) => ({
  color: theme.colors.accent,
  size: theme.iconSize.lg,
});
const mutedIconMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

const styles = StyleSheet.create((theme) => ({
  container: {
    flexDirection: "row",
    alignItems: "center",
    width: "100%",
    height: FOOTER_HEIGHT,
    borderRadius: theme.borderRadius["2xl"],
    paddingHorizontal: theme.spacing[4],
    backgroundColor: theme.colors.accent,
  },
  // Mirrors `actions` (96pt) when input selection is supported so meter and timer stay centered
  // across every state without shifting when the chooser hides during upload or retry.
  leading: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: theme.spacing[2],
    width: DICTATION_BUTTON_SIZE.regular * 2 + theme.spacing[2],
  },
  center: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
  },
  // Room for both buttons in every state, so the timer stays centered on the same point.
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    width: DICTATION_BUTTON_SIZE.regular * 2 + theme.spacing[2],
  },
}));
