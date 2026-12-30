import { forwardRef, useMemo } from "react";
import { View, type LayoutChangeEvent, type View as ViewInstance } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { PaneFind, type PaneFindHandle } from "@/pane-find";

/** Which corner of the editor the floating Find widget occupies. */
export type FindPlacement = "top" | "bottom";

export interface FileFindOverlayState {
  open: boolean;
  placement: FindPlacement;
  query: string;
  replacement: string;
  current: number;
  total: number;
  limited: boolean;
  readOnly: boolean;
}

export interface FileFindOverlayProps {
  state: FileFindOverlayState;
  widgetRef?: (node: ViewInstance | null) => void;
  onWidgetLayout?: (event: LayoutChangeEvent) => void;
  onQueryChange(query: string): void;
  onNext(): void;
  onPrevious(): void;
  onClose(): void;
  onReplacementChange(value: string): void;
  onReplace(): void;
  onReplaceAll(): void;
}

export const FileFindOverlay = forwardRef<PaneFindHandle, FileFindOverlayProps>(
  function FileFindOverlay(
    {
      state,
      widgetRef,
      onWidgetLayout,
      onQueryChange,
      onNext,
      onPrevious,
      onClose,
      onReplacementChange,
      onReplace,
      onReplaceAll,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const replace = useMemo(
      () =>
        state.readOnly
          ? undefined
          : {
              value: state.replacement,
              onChange: onReplacementChange,
              onReplace,
              onReplaceAll,
            },
      [onReplace, onReplaceAll, onReplacementChange, state.readOnly, state.replacement],
    );
    if (!state.open) return null;
    const total = `${state.total}${state.limited ? "+" : ""}`;
    let status = "";
    if (state.query) {
      if (state.total === 0) status = t("paneFind.noMatches");
      else if (state.current) status = t("paneFind.position", { current: state.current, total });
      else status = t("paneFind.total", { total });
    }
    return (
      <View
        style={[
          styles.overlay,
          state.placement === "top" ? styles.overlayTop : styles.overlayBottom,
        ]}
        pointerEvents="box-none"
      >
        <View ref={widgetRef} onLayout={onWidgetLayout} style={styles.widget}>
          <PaneFind
            ref={ref}
            query={state.query}
            status={status}
            canNavigate={state.total > 0}
            onQueryChange={onQueryChange}
            onNext={onNext}
            onPrevious={onPrevious}
            onClose={onClose}
            replace={replace}
          />
        </View>
      </View>
    );
  },
);

const styles = StyleSheet.create((theme) => ({
  // The widget floats over the content; the backend flips the corner when it would
  // otherwise sit on top of the active match.
  overlay: {
    position: "absolute",
    left: theme.spacing[2],
    right: theme.spacing[2],
    alignItems: "flex-end",
    zIndex: 1,
  },
  // Bounds the widget to the pane; PaneFind's own maxWidth resolves against this.
  widget: { maxWidth: "100%" },
  overlayTop: { top: theme.spacing[2] },
  overlayBottom: { bottom: theme.spacing[2] },
}));
