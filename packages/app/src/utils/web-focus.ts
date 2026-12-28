export interface FocusWithRetriesOptions {
  focus: () => void;
  isFocused: () => boolean;
  deferInitialAttempt?: boolean;
  timeoutMs?: number;
  shouldAbort?: () => boolean;
  onSuccess?: () => void;
  onTimeout?: () => void;
}

export function focusWithRetries({
  focus,
  isFocused,
  deferInitialAttempt = false,
  timeoutMs = 1500,
  shouldAbort,
  onSuccess,
  onTimeout,
}: FocusWithRetriesOptions): () => void {
  if (shouldAbort?.()) {
    return () => {};
  }

  let cancelled = false;
  const deadlineMs = Date.now() + timeoutMs;

  const tick = () => {
    if (cancelled || shouldAbort?.()) return;

    try {
      focus();
    } catch {
      // ignore
    }

    if (isFocused()) {
      onSuccess?.();
      return;
    }

    if (Date.now() >= deadlineMs) {
      onTimeout?.();
      return;
    }

    requestAnimationFrame(() => {
      requestAnimationFrame(tick);
    });
  };

  if (deferInitialAttempt) {
    requestAnimationFrame(tick);
  } else {
    tick();
  }

  return () => {
    cancelled = true;
  };
}
