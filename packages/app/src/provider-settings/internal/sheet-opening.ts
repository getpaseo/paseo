import { useCallback, useState } from "react";

export interface SheetOpening {
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  open: () => void;
  close: () => void;
}

/**
 * The openings of one provider sheet. A sheet keys its form by the count, so each opening starts
 * fresh, and a closed sheet keeps what was typed while it fades out.
 */
export function useSheetOpening(): SheetOpening {
  const [{ visible, opening }, setSheet] = useState({ visible: false, opening: 0 });
  const open = useCallback(
    () => setSheet((sheet) => ({ visible: true, opening: sheet.opening + 1 })),
    [],
  );
  const close = useCallback(() => setSheet((sheet) => ({ ...sheet, visible: false })), []);
  return { visible, opening, open, close };
}
