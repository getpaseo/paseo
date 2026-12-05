import type { KeyboardInputEvent } from "electron";
import type { ActionablePoint } from "./actionability.js";
import type { CdpCommandSender } from "./cdp-session-queue.js";

export type MouseButton = "left" | "right" | "middle";
export type InputModifier = "Alt" | "Control" | "Meta" | "Shift";

export interface ClickInputOptions {
  button?: MouseButton;
  doubleClick?: boolean;
  modifiers?: InputModifier[];
}

const MODIFIER_MASKS: Record<InputModifier, number> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

export interface IsolatedKeyboardInputEvent extends KeyboardInputEvent {
  type: "char" | "keyDown" | "keyUp";
  // Electron accepts this NativeWebKeyboardEvent flag even though its public
  // TypeScript declarations omit it. It stops an unhandled webview key from
  // being redispatched to the embedder's active DOM element or application menu.
  skipIfUnhandled: true;
}

type KeyboardInputSender = (event: IsolatedKeyboardInputEvent) => void;

const ELECTRON_KEY_CODE_ALIASES: Record<string, string> = {
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
};

export async function dispatchTrustedClick(
  send: CdpCommandSender,
  point: ActionablePoint,
  options: ClickInputOptions = {},
): Promise<void> {
  const button = options.button ?? "left";
  const modifiers = modifierMask(options.modifiers);
  await send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
    modifiers,
  });
  if (options.doubleClick) {
    await dispatchTrustedMouseClick(send, point, button, modifiers, 1);
    await dispatchTrustedMouseClick(send, point, button, modifiers, 2);
    return;
  }
  await dispatchTrustedMouseClick(send, point, button, modifiers, 1);
}

async function dispatchTrustedMouseClick(
  send: CdpCommandSender,
  point: ActionablePoint,
  button: MouseButton,
  modifiers: number,
  clickCount: number,
): Promise<void> {
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button,
    buttons: mouseButtonMask(button),
    clickCount,
    modifiers,
  });
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button,
    buttons: 0,
    clickCount,
    modifiers,
  });
}

export async function dispatchTrustedHover(
  send: CdpCommandSender,
  point: ActionablePoint,
): Promise<void> {
  await send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
  });
}

// A drag in three steps, so the drop target can be resolved (and scrolled to) while the source is
// held: press on the source, move to the drop point, release there.
export async function pressTrustedPointer(
  send: CdpCommandSender,
  point: ActionablePoint,
): Promise<void> {
  await send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
  });
  await send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
}

export async function moveTrustedPointerPressed(
  send: CdpCommandSender,
  from: ActionablePoint,
  to: ActionablePoint,
): Promise<void> {
  await send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: (from.x + to.x) / 2,
    y: (from.y + to.y) / 2,
    button: "left",
    buttons: 1,
  });
  await send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: to.x,
    y: to.y,
    button: "left",
    buttons: 1,
  });
}

export async function releaseTrustedPointer(
  send: CdpCommandSender,
  point: ActionablePoint,
): Promise<void> {
  await send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
}

export async function dispatchTrustedScroll(
  send: CdpCommandSender,
  point: ActionablePoint,
  deltaX: number,
  deltaY: number,
): Promise<void> {
  await send("Input.dispatchMouseEvent", {
    type: "mouseWheel",
    x: point.x,
    y: point.y,
    deltaX,
    deltaY,
  });
}

export function dispatchTrustedKey(send: KeyboardInputSender, key: string): void {
  const keyCode = ELECTRON_KEY_CODE_ALIASES[key] ?? key;
  let character: string | null = null;
  if (key === "Space") {
    character = " ";
  } else if (key.length === 1) {
    character = key;
  }
  send({
    type: "keyDown",
    keyCode,
    skipIfUnhandled: true,
  });
  if (character !== null) {
    send({
      type: "char",
      keyCode: character,
      skipIfUnhandled: true,
    });
  }
  send({
    type: "keyUp",
    keyCode,
    skipIfUnhandled: true,
  });
}

export interface CdpKeyDefinition {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

// US layout: the character, its physical key, that key's Windows virtual key code, and the
// character the key types with Shift.
const PRINTABLE_KEYS: ReadonlyArray<readonly [string, string, number, string]> = [
  ["`", "Backquote", 192, "~"],
  ["1", "Digit1", 49, "!"],
  ["2", "Digit2", 50, "@"],
  ["3", "Digit3", 51, "#"],
  ["4", "Digit4", 52, "$"],
  ["5", "Digit5", 53, "%"],
  ["6", "Digit6", 54, "^"],
  ["7", "Digit7", 55, "&"],
  ["8", "Digit8", 56, "*"],
  ["9", "Digit9", 57, "("],
  ["0", "Digit0", 48, ")"],
  ["-", "Minus", 189, "_"],
  ["=", "Equal", 187, "+"],
  ["[", "BracketLeft", 219, "{"],
  ["]", "BracketRight", 221, "}"],
  ["\\", "Backslash", 220, "|"],
  [";", "Semicolon", 186, ":"],
  ["'", "Quote", 222, '"'],
  [",", "Comma", 188, "<"],
  [".", "Period", 190, ">"],
  ["/", "Slash", 191, "?"],
  ...Array.from({ length: 26 }, (_, index) => {
    const upper = String.fromCharCode(65 + index);
    return [upper.toLowerCase(), `Key${upper}`, 65 + index, upper] as const;
  }),
];

const NAMED_KEYS: Record<string, CdpKeyDefinition> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  Insert: { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `F${index + 1}`,
      { key: `F${index + 1}`, code: `F${index + 1}`, windowsVirtualKeyCode: 112 + index },
    ]),
  ),
};

// The names Electron's sendInputEvent accepts for the same keys.
const KEY_ALIASES: Record<string, string> = {
  Return: "Enter",
  Esc: "Escape",
  Up: "ArrowUp",
  Down: "ArrowDown",
  Left: "ArrowLeft",
  Right: "ArrowRight",
  " ": "Space",
};

const CDP_KEYS: ReadonlyMap<string, CdpKeyDefinition> = new Map([
  ...Object.entries(NAMED_KEYS),
  ...Object.entries(KEY_ALIASES).map(([alias, name]) => [alias, NAMED_KEYS[name]] as const),
  ...PRINTABLE_KEYS.flatMap(([character, code, windowsVirtualKeyCode, shifted]) => [
    [character, { key: character, code, windowsVirtualKeyCode, text: character }] as const,
    [shifted, { key: shifted, code, windowsVirtualKeyCode, text: shifted }] as const,
  ]),
]);

// The DOM identity a key gets in a frame that takes CDP key events, or null for keys this map does
// not cover; Electron's sendInputEvent reaches only the page's widget, never an out-of-process
// frame, so such frames need the key spelled out.
export function cdpKeyDefinition(key: string): CdpKeyDefinition | null {
  return CDP_KEYS.get(key) ?? null;
}

export async function dispatchTrustedCdpKey(
  send: CdpCommandSender,
  definition: CdpKeyDefinition,
): Promise<void> {
  const { text, ...identity } = definition;
  await send("Input.dispatchKeyEvent", {
    type: text === undefined ? "rawKeyDown" : "keyDown",
    ...identity,
    ...(text === undefined ? {} : { text, unmodifiedText: text }),
  });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...identity });
}

function modifierMask(modifiers: InputModifier[] | undefined): number {
  return (modifiers ?? []).reduce((mask, modifier) => mask | MODIFIER_MASKS[modifier], 0);
}

function mouseButtonMask(button: MouseButton): number {
  if (button === "right") {
    return 2;
  }
  if (button === "middle") {
    return 4;
  }
  return 1;
}
