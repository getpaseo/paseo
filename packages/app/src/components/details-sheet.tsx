import { useMemo, type ReactNode } from "react";
import { View, useWindowDimensions } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { BottomSheetScrollView } from "@gorhom/bottom-sheet";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  AdaptiveModalSheet,
  SheetHeaderView,
  SHEET_HORIZONTAL_PADDING_SCALE,
} from "@/components/adaptive-modal-sheet";
import { isIOS } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  IsolatedBottomSheetModal,
  useIsolatedBottomSheetVisibility,
} from "@/components/ui/isolated-bottom-sheet-modal";

// `backgroundStyle` and `handleIndicatorStyle` are style-shaped props the Babel plugin does not
// track, so the sheet is wrapped rather than reading the theme through a hook.
// See docs/unistyles.md.
const ThemedBottomSheetModal = withUnistyles(IsolatedBottomSheetModal, (theme) => ({
  backgroundStyle: {
    backgroundColor: isIOS ? theme.colors.surface1 : theme.colors.surface0,
    borderTopLeftRadius: isIOS ? 32 : theme.borderRadius["2xl"],
    borderTopRightRadius: isIOS ? 32 : theme.borderRadius["2xl"],
  },
  handleIndicatorStyle: { backgroundColor: theme.colors.palette.zinc[600] },
}));

/**
 * What a hover card or tooltip shows on wide screens, shown on compact screens in a sheet as tall
 * as its content. Gorhom mounts the content only while the sheet is presented, so whatever it
 * fetches stops once the sheet closes.
 */
export function DetailsSheet({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const compact = useIsCompactFormFactor();
  const dialog = isIOS && !compact;
  const header = useMemo(() => ({ title }), [title]);
  const scrollContentStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);
  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible: open,
    isEnabled: !dialog,
    onClose,
  });

  if (dialog) {
    return (
      <AdaptiveModalSheet
        visible={open}
        onClose={onClose}
        header={header}
        desktopMaxWidth={430}
        contentStyle={styles.dialog}
      >
        {children}
      </AdaptiveModalSheet>
    );
  }
  return (
    <ThemedBottomSheetModal
      ref={sheetRef}
      contextBridge={null}
      // Content-sized rather than fixed snap points: a few rows of details, or usage cards that
      // stream in one at a time.
      enableDynamicSizing
      maxDynamicContentSize={height * 0.8}
      onChange={handleSheetChange}
      onDismiss={handleSheetDismiss}
      backdropOpacity={0.45}
      enablePanDownToClose
    >
      <BottomSheetScrollView
        contentContainerStyle={scrollContentStyle}
        showsVerticalScrollIndicator={false}
      >
        <View role="dialog" aria-label={header.title}>
          <SheetHeaderView header={header} onClose={onClose} />
          {/* The inset sits on a View: a themed contentContainerStyle resolves to nothing on web. */}
          <View style={styles.body}>{children}</View>
        </View>
      </BottomSheetScrollView>
    </ThemedBottomSheetModal>
  );
}

const styles = StyleSheet.create((theme) => ({
  dialog: { gap: theme.spacing[4] },
  body: {
    padding: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    gap: theme.spacing[4],
  },
}));
