import type { ClaimedShortcut } from "./hardware";

export interface IosHardwareClaimTarget {
  setOverlayKeys(keys: readonly string[]): void;
  setClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void;
}

function isPlainEnterClaim(shortcut: ClaimedShortcut): boolean {
  return shortcut.code === "Enter" && !shortcut.shift && !shortcut.alt;
}

function serializeOverlayKeys(keys: readonly string[]): string {
  return keys.join("|");
}

function serializeClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): string {
  return shortcuts.map((s) => `${s.code}:${s.shift}:${s.alt}`).join("|");
}

function mergeOverlayKeys(baseKeys: readonly string[], claimsPlainEnter: boolean): string[] {
  const deduped: string[] = [];
  for (const key of baseKeys) {
    if (!deduped.includes(key)) {
      deduped.push(key);
    }
  }
  if (claimsPlainEnter && !deduped.includes("Enter")) {
    deduped.push("Enter");
  }
  return deduped;
}

/**
 * Routes unmodified `Enter` claims into iOS `setOverlayKeys` so
 * `PaseoHardwareKeyboardModule.swift`'s `isPlainReturnClaimed` suppresses
 * composer Return submission without registering duplicate UIKeyCommands.
 */
export function createIosHardwareClaimBridge(target: IosHardwareClaimTarget) {
  let overlayKeys: readonly string[] = [];
  let claimsPlainEnter = false;
  let lastOverlayKey: string | null = null;
  let lastClaimedKey: string | null = null;

  function flushOverlayKeys(): void {
    const merged = mergeOverlayKeys(overlayKeys, claimsPlainEnter);
    const nextKey = serializeOverlayKeys(merged);
    if (lastOverlayKey === nextKey) {
      return;
    }
    lastOverlayKey = nextKey;
    target.setOverlayKeys(merged);
  }

  return {
    setOverlayKeys(keys: readonly string[]): void {
      overlayKeys = [...keys];
      flushOverlayKeys();
    },

    setClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void {
      const nextClaimsPlainEnter = shortcuts.some(isPlainEnterClaim);
      const filtered = nextClaimsPlainEnter
        ? shortcuts.filter((shortcut) => !isPlainEnterClaim(shortcut))
        : [...shortcuts];

      if (claimsPlainEnter !== nextClaimsPlainEnter) {
        claimsPlainEnter = nextClaimsPlainEnter;
        flushOverlayKeys();
      }

      const nextKey = serializeClaimedShortcuts(filtered);
      if (lastClaimedKey === nextKey) {
        return;
      }
      lastClaimedKey = nextKey;
      target.setClaimedShortcuts(filtered);
    },
  };
}
