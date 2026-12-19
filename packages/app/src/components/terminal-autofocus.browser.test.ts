import { expect, it } from "vitest";
import { getOverlayRoot } from "@/lib/overlay-root";
import { requestTerminalAutofocus } from "./terminal-autofocus";

it("allows a pane shortcut from Attach but protects the composer editor", () => {
  const composer = document.createElement("div");
  composer.dataset.testid = "message-input-root";
  const attach = document.createElement("button");
  const editor = document.createElement("textarea");
  composer.append(attach, editor);
  document.body.append(composer);
  let requests = 0;
  const focus = () => requests++;
  let cancel: (() => void) | undefined;
  try {
    attach.focus();
    requestTerminalAutofocus(focus)?.();
    expect(requests).toBe(1);
    editor.focus();
    cancel = requestTerminalAutofocus(focus);
    expect(requests).toBe(1);
  } finally {
    cancel?.();
    composer.remove();
  }
});

it("resumes autofocus after moving between hover card controls and closing the card", async () => {
  const card = document.createElement("div");
  const copy = document.createElement("button");
  const next = document.createElement("button");
  card.append(copy, next);
  getOverlayRoot().append(card);
  copy.focus();
  let requests = 0;
  const cancel = requestTerminalAutofocus(() => requests++);
  try {
    next.focus();
    await nextFrame();
    expect(requests).toBe(0);
    next.blur();
    card.remove();
    await nextFrame();
    expect(requests).toBe(1);
  } finally {
    cancel?.();
    card.remove();
  }
});

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

it("cancels the retry when focus moves from a hover card to a toast", async () => {
  const card = document.createElement("div");
  const toast = document.createElement("div");
  const copy = document.createElement("button");
  const undo = document.createElement("button");
  card.append(copy);
  toast.append(undo);
  getOverlayRoot().append(card, toast);
  copy.focus();
  let requests = 0;
  const cancel = requestTerminalAutofocus(() => requests++);
  try {
    undo.focus();
    await nextFrame();
    expect(undo).toBe(document.activeElement);
    undo.blur();
    await nextFrame();
    expect(requests).toBe(0);
  } finally {
    cancel?.();
    card.remove();
    toast.remove();
  }
});
