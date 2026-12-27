import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Keyboard, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderSubtitle,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { SheetReveal } from "@/components/ui/sheet-reveal";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { SheetOutcome } from "./change-lock";

const SNAP_POINTS: string[] = ["72%", "92%"];

export interface ConfirmChangeSheetProps<Effects> {
  title: string;
  hostName: string;
  effects: Effects;
  confirmLabel: string;
  /** Replaces the confirm label, beside a spinner, while the change is made. */
  savingLabel: string;
  /** Prefixes a failed response from the host, e.g. "Unable to sign out". */
  errorPrefix: string;
  confirmVariant?: "default" | "destructive";
  /** There is nothing to confirm yet, such as a form that is unchanged or invalid. */
  confirmDisabled?: boolean;
  /** Splits the footer in half on a phone too, for a confirm label as short as Cancel. */
  evenActions?: boolean;
  desktopAnchor?: "center" | "top";
  snapPoints?: string[];
  testID: string;
  /** Anything but `done` keeps the sheet open and shows why. */
  onConfirm: () => Promise<SheetOutcome>;
  onClose: () => void;
  /** Says what the change does on this host. */
  children: (effects: Effects, form: SheetForm) => ReactNode;
}

/** For a sheet whose content is a form. */
export interface SheetForm {
  /** The change is being made. */
  busy: boolean;
  /** Does what the confirm button does, for Enter in a field. */
  submit: () => void;
  /**
   * For what the user has to see before the change is made. While it is scrolled out of view,
   * confirming brings it into view instead.
   */
  consequenceRef: RefObject<View | null>;
}

/**
 * Makes a change to who may connect after saying what it does on this host. It
 * cannot be dismissed while the change is in flight, because its answer is what the sheet shows.
 */
export function ConfirmChangeSheet<Effects>({
  title,
  hostName,
  effects: currentEffects,
  confirmLabel,
  savingLabel,
  errorPrefix,
  confirmVariant = "default",
  confirmDisabled = false,
  evenActions = false,
  desktopAnchor,
  snapPoints = SNAP_POINTS,
  testID,
  onConfirm,
  onClose,
  children,
}: ConfirmChangeSheetProps<Effects>) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  // What was confirmed stays on screen until the host answers: its answer can arrive after news of
  // the change itself, which would have the sheet describe making it a second time.
  const [submitted, setSubmitted] = useState<{ effects: Effects } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { effects } = submitted ?? { effects: currentEffects };
  const busy = submitted !== null;
  const bodyRef = useRef<SheetReveal>(null);
  const consequenceRef = useRef<View>(null);
  // Looking for the consequence takes a moment, in which a second press must not count.
  const looking = useRef(false);
  const [showsConsequence, setShowsConsequence] = useState(false);

  const seesConsequence = useCallback(async () => {
    if (!consequenceRef.current || !bodyRef.current) return true;
    const inView = await bodyRef.current.reveal(consequenceRef.current);
    if (!inView) Keyboard.dismiss();
    return inView;
  }, []);

  // The host asked for a second confirm, so the reason comes into view once it is on the sheet.
  useEffect(() => {
    if (!showsConsequence || !consequenceRef.current) return;
    setShowsConsequence(false);
    void seesConsequence();
  }, [currentEffects, seesConsequence, showsConsequence]);

  const handleConfirm = useCallback(async () => {
    if (looking.current) return;
    looking.current = true;
    const inView = await seesConsequence();
    looking.current = false;
    if (!inView) return;
    setSubmitted({ effects: currentEffects });
    setError(null);
    const outcome = await onConfirm();
    if (outcome.status === "done") {
      onClose();
      return;
    }
    // The sheet stays open on what the change now does, for a second confirm.
    if (outcome.status === "confirmation_required") {
      setSubmitted(null);
      setShowsConsequence(true);
      return;
    }
    if (outcome.status === "busy") {
      setError(t("devices.access.changeBusy"));
    } else if (outcome.status === "connection_lost") {
      setError(t("devices.access.changeConnectionLost"));
    } else {
      setError(outcome.message ? `${errorPrefix}: ${outcome.message}` : errorPrefix);
    }
    setSubmitted(null);
  }, [currentEffects, errorPrefix, onClose, onConfirm, seesConsequence, t]);

  const submit = useCallback(() => {
    if (!busy && !confirmDisabled) void handleConfirm();
  }, [busy, confirmDisabled, handleConfirm]);

  const header = useMemo<SheetHeader>(
    () => ({
      title,
      subtitle: hostName ? <SheetHeaderSubtitle text={hostName} /> : undefined,
    }),
    [hostName, title],
  );

  // The footer never scrolls, so an error here is seen however long the content above it is.
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        {error ? (
          <Alert size="sm" variant="error" description={error} testID={`${testID}-error`} />
        ) : null}
        <View style={styles.actions}>
          <Button
            variant="secondary"
            style={styles.action}
            onPress={onClose}
            disabled={busy}
            testID={`${testID}-cancel`}
          >
            {t("common.actions.cancel")}
          </Button>
          <Button
            variant={confirmVariant}
            style={isCompact && !evenActions ? styles.confirmActionCompact : styles.action}
            onPress={handleConfirm}
            disabled={busy || confirmDisabled}
            loading={busy}
            testID={`${testID}-confirm`}
          >
            {busy ? savingLabel : confirmLabel}
          </Button>
        </View>
      </View>
    ),
    [
      busy,
      confirmDisabled,
      confirmLabel,
      confirmVariant,
      error,
      evenActions,
      handleConfirm,
      isCompact,
      onClose,
      savingLabel,
      t,
      testID,
    ],
  );

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      dismissible={!busy}
      footer={footer}
      snapPoints={snapPoints}
      desktopMaxWidth={440}
      desktopAnchor={desktopAnchor}
      bodyRef={bodyRef}
      testID={`${testID}-sheet`}
    >
      {children(effects, { busy, submit, consequenceRef })}
    </AdaptiveModalSheet>
  );
}

export function SheetIntro({ children, testID }: { children: string; testID: string }) {
  return (
    <Text style={styles.intro} testID={testID}>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    gap: theme.spacing[3],
  },
  actions: {
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  action: {
    flex: 1,
  },
  // On a phone, half the row is too narrow for the label. The split is fixed, not sized to the
  // label, so Cancel and Confirm hold still when the label changes while saving.
  confirmActionCompact: {
    flex: 1.6,
  },
  intro: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
  },
}));
