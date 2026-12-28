import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { toErrorMessage } from "@/utils/error-messages";
import { FormFooter } from "./form-footer";
import { useProviderEntryWrite } from "./provider-entry-write";

/** One opening of a sheet that edits part of a provider: what was typed and its save. */
export interface ProviderEdit<Draft, Change> {
  /** What the fields started with. */
  opened: Draft;
  draft: Draft;
  /** Takes what a field now holds. The reason a save failed stops applying. */
  type: (fields: Partial<Draft>) => void;
  save: (change: Change) => void;
  /** From Save until the sheet is gone: a write that landed is closing it. */
  saving: boolean;
  /** The host's reason for refusing the last save. */
  error: string | null;
  close: () => void;
}

/**
 * The rules every such sheet follows: one write at a time, closing once it lands, no dismissing
 * while it runs, and a failed write keeps what was typed. `open` is read once, so the fields do not
 * move under the user, and a closed sheet keeps them while it fades out.
 */
export function useProviderEdit<Draft extends object, Change>({
  open,
  write,
  onClose,
}: {
  open: () => Draft;
  write: (change: Change) => Promise<void>;
  onClose: () => void;
}): ProviderEdit<Draft, Change> {
  const [opened] = useState(open);
  const [draft, setDraft] = useState(opened);
  const { mutate, reset, isPending, isSuccess, isError, error } = useProviderEntryWrite(
    write,
    onClose,
  );
  const type = useCallback(
    (fields: Partial<Draft>) => {
      setDraft((current) => ({ ...current, ...fields }));
      // Only a failed write is forgotten: forgetting a running one would leave the sheet open.
      if (isError) reset();
    },
    [isError, reset],
  );
  const saving = isPending || isSuccess;
  const save = useCallback(
    (change: Change) => {
      if (!saving) mutate(change);
    },
    [mutate, saving],
  );
  const close = useCallback(() => {
    if (!saving) onClose();
  }, [onClose, saving]);
  return {
    opened,
    draft,
    type,
    save,
    saving,
    error: error ? toErrorMessage(error) : null,
    close,
  };
}

/** Cancel and Save around the fields of one edit. */
export function ProviderEditSheet<Draft, Change>({
  edit,
  title,
  testID,
  visible,
  canSave,
  onSave,
  children,
}: {
  edit: ProviderEdit<Draft, Change>;
  title: string;
  /** Prefixes the test IDs of the sheet and its buttons. */
  testID: string;
  visible: boolean;
  /** The fields hold something to save. */
  canSave: boolean;
  onSave: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { saving, close } = edit;
  const header = useMemo<SheetHeader>(() => ({ title }), [title]);
  const footer = useMemo(
    () => (
      <FormFooter
        submitLabel={t("common.actions.save")}
        onCancel={close}
        onSubmit={onSave}
        canSubmit={canSave && !saving}
        submitting={saving}
        cancelDisabled={saving}
        cancelTestID={`${testID}-cancel`}
        submitTestID={`${testID}-save`}
      />
    ),
    [canSave, close, onSave, saving, t, testID],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      footer={footer}
      visible={visible}
      onClose={close}
      dismissible={!saving}
      testID={`${testID}-sheet`}
    >
      {children}
    </AdaptiveModalSheet>
  );
}
