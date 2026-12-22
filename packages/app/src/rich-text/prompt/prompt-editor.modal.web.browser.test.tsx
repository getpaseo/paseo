import { afterEach, describe, expect, it } from "vitest";
import type { PromptModalEditing, PromptSelection } from "@/rich-text";
import {
  cleanUpMountedEditors,
  focusEditor,
  mountEditor,
  pasteInto,
  shownText,
  waitForFrames,
} from "./prompt-editor.browser-support";

// What a modal editor, such as vim mode, adds over the plain one: its block cursor takes no text
// that reaches the editor outside the key path, a paste still goes in, and a Visual selection
// shows the cell of an empty line.

const BLOCK: PromptModalEditing = { cursor: "block" };
/** The empty second line of the draft, as the editor's offsets name it. */
const EMPTY_LINE = 3;

afterEach(cleanUpMountedEditors);

/**
 * Text the browser inserts by itself, as it does for an AltGr character on Windows, which arrives
 * as Ctrl+Alt and reaches the editor when the vim layer has no command for it.
 */
function insertTextAsBrowserWould(text: string): void {
  document.execCommand("insertText", false, text);
}

async function visualBands(mounted: ReturnType<typeof mountEditor>): Promise<DOMRect[]> {
  await waitForFrames(2);
  const layer = mounted.editor().parentElement?.querySelector(".paseo-prompt-visual-layer");
  return [...(layer?.querySelectorAll(".paseo-prompt-visual") ?? [])].map((band) =>
    band.getBoundingClientRect(),
  );
}

describe("PromptEditor with a block cursor", () => {
  /** Mounts the editor in Insert mode, then shows the block cursor as the composer does in Normal mode. */
  async function mountInNormalMode(): Promise<ReturnType<typeof mountEditor>> {
    const mounted = mountEditor();
    await focusEditor(mounted);
    mounted.render({ modalEditing: BLOCK });
    return mounted;
  }

  it("takes no text the browser inserts itself, and types again once the caret is back", async () => {
    const mounted = await mountInNormalMode();
    insertTextAsBrowserWould("@");
    await waitForFrames(2);
    expect(mounted.handle().getText()).toBe("");
    expect(shownText(mounted.editor())).toBe("");

    mounted.render({ modalEditing: undefined });
    insertTextAsBrowserWould("@");
    await waitForFrames(2);
    expect(mounted.handle().getText()).toBe("@");
  });

  it("still takes a paste", async () => {
    const mounted = await mountInNormalMode();
    pasteInto(mounted.editor(), { text: "pasted" });
    expect(mounted.handle().getText()).toBe("pasted");
  });
});

describe("PromptEditor Visual selection", () => {
  it("paints the one cell of an empty line selected linewise", async () => {
    const mounted = mountEditor({ initialText: "ab\n\ncd" });
    await focusEditor(mounted);
    const empty: PromptSelection = { start: EMPTY_LINE, end: EMPTY_LINE };
    mounted.render({
      modalEditing: { cursor: "block", selection: { ...empty, head: EMPTY_LINE, linewise: true } },
    });

    const bands = await visualBands(mounted);
    expect(bands).toHaveLength(1);
    const cell = parseFloat(getComputedStyle(mounted.editor()).fontSize) * 0.6;
    const line = mounted.editor().children[1]?.getBoundingClientRect();
    expect(line).toBeDefined();
    expect(Math.abs(bands[0].left - (line?.left ?? -1))).toBeLessThan(2);
    expect(Math.abs(bands[0].width - cell)).toBeLessThan(2);
    // The cell is the width of a space on an otherwise empty line, far short of the editor's edge.
    expect(bands[0].right).toBeLessThan(mounted.editor().getBoundingClientRect().right - 100);
  });
});
