import { expect, it } from "vitest";
import { getOverlayRoot } from "@/lib/overlay-root";
import { shouldDeferTerminalFocus } from "./terminal-autofocus";

it("allows a pane shortcut from Attach but protects the composer editor", () => {
  const composer = document.createElement("div");
  composer.dataset.testid = "message-input-root";
  const attach = document.createElement("button");
  const editor = document.createElement("textarea");
  composer.append(attach, editor);
  document.body.append(composer);
  try {
    attach.focus();
    expect(shouldDeferTerminalFocus()).toBe(false);
    editor.focus();
    expect(shouldDeferTerminalFocus()).toBe(true);
  } finally {
    composer.remove();
  }
});

it("preserves focus on a hover card button without a modal focus trap", () => {
  const copy = document.createElement("button");
  getOverlayRoot().append(copy);
  try {
    copy.focus();
    expect(shouldDeferTerminalFocus()).toBe(true);
  } finally {
    copy.remove();
  }
});
