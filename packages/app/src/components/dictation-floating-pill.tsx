import { useCallback } from "react";
import { View, type PressableStateCallbackType } from "react-native";
import Pencil from "lucide-react-native/icons/pencil";
import X from "lucide-react-native/icons/x";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useStore } from "zustand";
import {
  DICTATION_BUTTON_SIZE,
  DictationButton,
  DictationReadout,
  DictationSpinner,
} from "@/components/dictation-accent";
import { AppShellTopSlot } from "@/components/toast-host";
import { PressHighlight } from "@/components/ui/press-highlight";
import {
  dictationStore,
  selectOffScreenDictationKey,
  type DictationStore,
  type TargetDictationSession,
} from "@/dictation";
import type { Theme } from "@/styles/theme";

type BodyPressableState = PressableStateCallbackType & { hovered?: boolean };

/**
 * Stands in for the composer's dictation bar while that composer is off screen. A recording that
 * waits on a decision has no pill: it waits in its own chat.
 */
export function DictationFloatingPill({ store = dictationStore }: { store?: DictationStore }) {
  const targetKey = useStore(store, selectOffScreenDictationKey);
  const session = useStore(store, (state) =>
    targetKey === null ? null : (state.sessionsByTargetKey[targetKey] ?? null),
  );
  if (targetKey === null || !session) {
    return null;
  }
  return <Pill key={targetKey} store={store} targetKey={targetKey} session={session} />;
}

function Pill({
  store,
  targetKey,
  session,
}: {
  store: DictationStore;
  targetKey: string;
  session: TargetDictationSession;
}) {
  const { t } = useTranslation();
  const { status, volume, duration, target } = session;
  const cancel = useCallback(() => void store.cancel(targetKey), [store, targetKey]);
  const insert = useCallback(
    () => void store.confirm(targetKey, { autoSend: false }),
    [store, targetKey],
  );
  const readout = (
    <View style={styles.readout}>
      <DictationReadout status={status} volume={volume} duration={duration} size="compact" />
    </View>
  );

  return (
    <AppShellTopSlot height={PILL_HEIGHT}>
      <View testID="dictation-pill" style={styles.pill}>
        {target.open ? (
          <PressHighlight
            onPress={target.open}
            accessibilityRole="button"
            accessibilityLabel={t("message.dictation.returnToChat")}
            style={styles.body}
          >
            {({ hovered, pressed }: BodyPressableState) => (
              <>
                <View
                  style={[
                    styles.bodyFill,
                    hovered && styles.bodyFillHovered,
                    pressed && styles.bodyFillPressed,
                  ]}
                />
                {readout}
              </>
            )}
          </PressHighlight>
        ) : (
          <View style={styles.body}>{readout}</View>
        )}
        <DictationButton
          tone="dim"
          size="compact"
          onPress={cancel}
          accessibilityLabel={t("message.dictation.cancel")}
        >
          <ThemedX uniProps={onAccentIconMapping} strokeWidth={2.5} />
        </DictationButton>
        {status.kind === "uploading" ? (
          <DictationSpinner size="compact" />
        ) : (
          <DictationButton
            tone="soft"
            size="compact"
            onPress={insert}
            accessibilityLabel={t("message.dictation.insert")}
          >
            <ThemedPencil uniProps={onAccentIconMapping} strokeWidth={2.5} />
          </DictationButton>
        )}
      </View>
    </AppShellTopSlot>
  );
}

const PILL_INSET = 4;
const PILL_HEIGHT = DICTATION_BUTTON_SIZE.compact + PILL_INSET * 2;

const ThemedX = withUnistyles(X);
const ThemedPencil = withUnistyles(Pencil);

const onAccentIconMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
  size: theme.iconSize.md,
});

const styles = StyleSheet.create((theme) => ({
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    height: PILL_HEIGHT,
    padding: PILL_INSET,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
    ...theme.shadow.md,
  },
  body: {
    alignSelf: "stretch",
    justifyContent: "center",
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[3],
  },
  readout: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  bodyFill: {
    position: "absolute",
    inset: 0,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentForeground,
    opacity: 0,
  },
  bodyFillHovered: {
    opacity: 0.12,
  },
  bodyFillPressed: {
    opacity: 0.2,
  },
}));
