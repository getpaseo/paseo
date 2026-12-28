import { useCallback, useMemo, type RefObject } from "react";
import type { View } from "react-native";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Combobox, type ComboboxDesktopPlacement } from "@/components/ui/combobox";
import { useIsCompactFormFactor } from "@/constants/layout";
import { AttachmentList } from "./list";
import type { AttachmentEntry } from "./types";

const SHEET_CONTENT = { padding: 0, gap: 0 };
const NO_OPTIONS: never[] = [];
const noop = () => {};

/**
 * The full attachment list, where the surface keeps the user's place: a sheet on a phone, a
 * popover anchored to the summary on a wide screen.
 */
export function AttachmentListHost({
  visible,
  onClose,
  title,
  entries,
  disabled,
  onOpen,
  anchorRef,
  placement,
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  entries: readonly AttachmentEntry[];
  disabled: boolean;
  onOpen: (entry: AttachmentEntry) => void;
  anchorRef: RefObject<View | null>;
  placement: ComboboxDesktopPlacement;
}) {
  const isCompact = useIsCompactFormFactor();
  const header = useMemo(() => ({ title }), [title]);
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) onClose();
    },
    [onClose],
  );
  const list = <AttachmentList entries={entries} disabled={disabled} onOpen={onOpen} />;
  if (isCompact) {
    return (
      <AdaptiveModalSheet
        visible={visible}
        onClose={onClose}
        header={header}
        contentStyle={SHEET_CONTENT}
        testID="attachment-sheet"
      >
        {list}
      </AdaptiveModalSheet>
    );
  }
  return (
    <Combobox
      options={NO_OPTIONS}
      value=""
      onSelect={noop}
      header={header}
      open={visible}
      onOpenChange={handleOpenChange}
      desktopPlacement={placement}
      anchorRef={anchorRef}
    >
      {list}
    </Combobox>
  );
}
