import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { openInstanceForm, type InstanceFormSeed } from "./instance-form-model";

/**
 * A new form for each opening of a sheet that stays mounted while closed, for its exit animation.
 * `opening` keys the fields that hold their own text.
 */
export function useInstanceForm(seed: InstanceFormSeed) {
  const { bases, creating, initialBaseId } = seed;
  const [current, setCurrent] = useState(() => ({ opening: 0, form: openInstanceForm(seed) }));
  const { opening, form } = current;
  useEffect(() => {
    form.applyHost({ bases, creating });
  }, [form, bases, creating]);
  const state = useSyncExternalStore(form.subscribe, form.getState, form.getState);
  /** Ends this opening and starts the next one. */
  const reopen = useCallback(() => {
    form.close();
    const next = openInstanceForm({ bases, creating, initialBaseId });
    setCurrent({ opening: opening + 1, form: next });
  }, [bases, creating, form, initialBaseId, opening]);
  return { opening, form, state, reopen };
}
