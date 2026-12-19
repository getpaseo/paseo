import { useEffect, useState, useSyncExternalStore } from "react";

export interface BotOperationModel<T> {
  getState: () => T;
  subscribe: (listener: () => void) => () => void;
  close: () => void;
}

export function useBotOperationModel<T, M extends BotOperationModel<T>>(
  open: () => M,
): { model: M; state: T } {
  const [model] = useState(open);
  const state = useSyncExternalStore(model.subscribe, model.getState, model.getState);
  useEffect(() => () => model.close(), [model]);
  return { model, state };
}
