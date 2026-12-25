import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { openInstanceForm, type InstanceFormSeed } from "./instance-form-model";

/**
 * The Duplicate form for one opening of its sheet, kept while the sheet closes. `restart` replaces
 * it when Back leaves the step. `visit` keys the fields that hold their own text.
 */
export function useInstanceForm(seed: InstanceFormSeed) {
  const { bases, creating, initialBaseId } = seed;
  const [current, setCurrent] = useState(() => ({ visit: 0, form: openInstanceForm(seed) }));
  const { visit, form } = current;
  useEffect(() => {
    form.applyHost({ bases, creating });
  }, [form, bases, creating]);
  const state = useSyncExternalStore(form.subscribe, form.getState, form.getState);
  const restart = useCallback(
    () =>
      setCurrent({ visit: visit + 1, form: openInstanceForm({ bases, creating, initialBaseId }) }),
    [bases, creating, initialBaseId, visit],
  );
  return { visit, form, state, restart };
}
