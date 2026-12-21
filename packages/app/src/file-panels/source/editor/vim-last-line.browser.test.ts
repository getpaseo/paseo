import { EditorView } from "@codemirror/view";
import { vim } from "@replit/codemirror-vim";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view = null;
});

async function openEditor(doc: string): Promise<EditorView> {
  view = new EditorView({ parent: document.body, doc, extensions: [vim()] });
  await userEvent.click(view.contentDOM);
  return view;
}

/** Presses the keys in order; the editor handles each on its keydown. */
async function press(keys: string): Promise<void> {
  for (const key of keys.split(" ")) await userEvent.keyboard(key);
}

const docOf = (editor: EditorView) => editor.state.doc.toString();

describe("file editor vim deletes at the end of the file", () => {
  it("puts back the last line without an empty line above it", async () => {
    const editor = await openEditor("one\ntwo\nthree\nfour");
    await press("{Escape} g g j j j d d");
    expect(docOf(editor)).toBe("one\ntwo\nthree");
    await press("k p");
    expect(docOf(editor)).toBe("one\ntwo\nfour\nthree");
  });

  it("leaves no empty last line when a line-wise delete reaches the end", async () => {
    const editor = await openEditor("one\ntwo\nthree\nfour");
    await press("{Escape} g g j j d j");
    expect(docOf(editor)).toBe("one\ntwo");
    await press("p");
    expect(docOf(editor)).toBe("one\ntwo\nthree\nfour");
  });

  it("keeps the file's last line break", async () => {
    // Most files end with a line break, which is the empty last line to the editor.
    const editor = await openEditor("one\ntwo\nthree\n");
    await press("{Escape} G k d d");
    expect(docOf(editor)).toBe("one\ntwo\n");
    await press("k p");
    expect(docOf(editor)).toBe("one\ntwo\nthree\n");
  });

  it("keeps the file's last line break when the delete runs through it", async () => {
    const editor = await openEditor("one\ntwo\nthree\n");
    await press("{Escape} g g j d G");
    expect(docOf(editor)).toBe("one\n");
  });
});
