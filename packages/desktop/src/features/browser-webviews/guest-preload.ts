import { contextBridge, ipcRenderer } from "electron";
import type { BrowserKeyboardPolicy, BrowserShortcutPrefix } from "../browser-keyboard/policy.js";

const POLICY_CHANNEL = "paseo:browser-keyboard-policy";
const POLICY_REQUEST_CHANNEL = "paseo:browser-keyboard-policy-request";
const SHORTCUT_INPUT_CHANNEL = "paseo:browser-shortcut-input";

let browserId: string | null = null;
let policy: BrowserShortcutPrefix[] = [];
let awaitingKeyUp = false;

interface BrowserKeyboardPolicyPayload extends BrowserKeyboardPolicy {
  browserId: string;
}

function matchPolicyPrefix(event: KeyboardEvent): BrowserShortcutPrefix | undefined {
  const editable = isEditableTarget(event.target);
  return policy.find((prefix) => {
    if (
      prefix.alt !== event.altKey ||
      prefix.control !== event.ctrlKey ||
      prefix.meta !== event.metaKey ||
      prefix.shift !== event.shiftKey ||
      (prefix.editable === false && editable) ||
      (prefix.repeat === false && event.repeat)
    ) {
      return false;
    }
    if (prefix.key === undefined) {
      return matchesCode(prefix.code, event.code);
    }
    const eventKey = event.key.toLowerCase();
    if (eventKey === prefix.key) {
      return true;
    }
    if (prefix.shift && prefix.shiftedKey !== undefined && eventKey === prefix.shiftedKey) {
      return true;
    }
    return (prefix.alt || prefix.codeFallback === true) && matchesCode(prefix.code, event.code);
  });
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  const element = target as HTMLElement;
  if (element.isContentEditable) {
    return true;
  }
  const tag = element.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function matchesCode(prefixCode: string, eventCode: string): boolean {
  if (prefixCode !== "Digit") {
    return prefixCode === eventCode;
  }
  return /^(?:Digit|Numpad)[1-9]$/.test(eventCode);
}

function stageShortcutForward(event: KeyboardEvent): void {
  if (!event.isTrusted || event.defaultPrevented || !browserId) {
    return;
  }

  if (awaitingKeyUp && (event.code === "Escape" || event.key === "Escape")) {
    event.preventDefault();
    event.stopPropagation();
    awaitingKeyUp = false;
    ipcRenderer.send(SHORTCUT_INPUT_CHANNEL, {
      alt: event.altKey,
      browserId,
      code: "Escape",
      control: event.ctrlKey,
      key: "Escape",
      meta: event.metaKey,
      repeat: event.repeat,
      shift: event.shiftKey,
    });
    return;
  }

  const matchedPrefix = matchPolicyPrefix(event);
  if (!matchedPrefix) {
    return;
  }

  const shortcutBrowserId = browserId;
  const tracksHoldRelease = matchedPrefix.holdRelease === true;
  window.addEventListener(
    "keydown",
    (completedEvent) => {
      if (completedEvent !== event || completedEvent.defaultPrevented) {
        return;
      }
      completedEvent.preventDefault();
      if (
        tracksHoldRelease &&
        (completedEvent.ctrlKey || completedEvent.altKey || completedEvent.metaKey)
      ) {
        awaitingKeyUp = true;
      }
      ipcRenderer.send(SHORTCUT_INPUT_CHANNEL, {
        alt: completedEvent.altKey,
        browserId: shortcutBrowserId,
        code: completedEvent.code,
        control: completedEvent.ctrlKey,
        key: completedEvent.key,
        meta: completedEvent.metaKey,
        repeat: completedEvent.repeat,
        shift: completedEvent.shiftKey,
      });
    },
    { once: true },
  );
}

function forwardPendingKeyUp(event: KeyboardEvent): void {
  if (!event.isTrusted || !browserId || !awaitingKeyUp) {
    return;
  }
  if (!event.ctrlKey && !event.altKey && !event.metaKey) {
    awaitingKeyUp = false;
  }
  ipcRenderer.send(SHORTCUT_INPUT_CHANNEL, {
    alt: event.altKey,
    browserId,
    code: event.code,
    control: event.ctrlKey,
    key: event.key,
    meta: event.metaKey,
    phase: "up",
    repeat: event.repeat,
    shift: event.shiftKey,
  });
}

window.addEventListener("keydown", stageShortcutForward, { capture: true });
window.addEventListener("keyup", forwardPendingKeyUp, { capture: true });
window.addEventListener("blur", () => {
  awaitingKeyUp = false;
});

ipcRenderer.on(POLICY_CHANNEL, (_event, value: BrowserKeyboardPolicyPayload) => {
  if (!value || typeof value.browserId !== "string" || !Array.isArray(value.prefixes)) {
    return;
  }
  browserId = value.browserId;
  policy = value.prefixes;
});

ipcRenderer.send(POLICY_REQUEST_CHANNEL);

// Register before scripts on the page can add their own window capture listeners.
if (process.isMainFrame) {
  contextBridge.executeInMainWorld({
    func: () => {
      const guest = window as Window & {
        __paseoSelector?: { select: (event: Event) => void };
      };
      const interceptPickerInput = (event: Event) => {
        const selector = guest.__paseoSelector;
        if (typeof selector?.select !== "function") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.type === "click") selector.select(event);
      };
      for (const event of [
        "click",
        "mousedown",
        "mouseup",
        "pointerdown",
        "pointerup",
        "touchstart",
        "touchend",
        "focus",
        "submit",
      ]) {
        guest.addEventListener(event, interceptPickerInput, { capture: true, passive: false });
      }
    },
  });
}
