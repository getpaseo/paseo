import { Fragment, useCallback, useState, type ReactNode } from "react";

export interface SheetOpening<Subject> {
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  /** What the latest opening is about. */
  subject: Subject;
}

/** Whether a form sheet shows, and what about. It stays set while the closed sheet fades out. */
export function useSheetOpening<Subject>(initial: Subject) {
  const [sheet, setSheet] = useState<SheetOpening<Subject>>({
    visible: false,
    opening: 0,
    subject: initial,
  });
  const open = useCallback(
    (subject: Subject) =>
      setSheet(({ opening }) => ({ visible: true, opening: opening + 1, subject })),
    [],
  );
  const close = useCallback(() => setSheet((shown) => ({ ...shown, visible: false })), []);
  return { sheet, open, close };
}

/**
 * A new form for each opening, so a dismissed edit never comes back, and a closed one stays mounted
 * to fade out.
 */
export function FormPerOpening({ opening, children }: { opening: number; children: ReactNode }) {
  if (opening === 0) return null;
  return <Fragment key={opening}>{children}</Fragment>;
}
