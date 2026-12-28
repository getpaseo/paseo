import { useCallback, useEffect, useState } from "react";

/** A form model that follows what the host holds. */
interface SheetForm<Host> {
  applyHost(host: Host): void;
}

/**
 * The form of one creation step. It is made when the sheet opens and kept while the sheet closes;
 * `restart` replaces it when Back leaves the step. `visit` keys the fields that hold their own text.
 */
export function useSheetForm<Host, Form extends SheetForm<Host>>(
  open: (host: Host) => Form,
  host: Host,
) {
  const [current, setCurrent] = useState(() => ({ visit: 0, form: open(host) }));
  const { visit, form } = current;
  useEffect(() => {
    form.applyHost(host);
  }, [form, host]);
  const restart = useCallback(
    () => setCurrent({ visit: visit + 1, form: open(host) }),
    [host, open, visit],
  );
  return { visit, form, restart };
}
