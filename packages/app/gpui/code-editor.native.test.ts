// Exercises PaseoCodeEditorView end-to-end inside the real GPUI binary over
// code-editor-regression.fixture.js: click-to-focus adoption, direct typing,
// Edit menu bar + accelerator dispatch, and appShortcuts reaching KeyboardRoot.
import { afterAll, beforeAll, expect, test } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const codeEditorScene = process.env.PASEO_GPUI_TEST_SCENE === "code-editor";

let driver: GpuiDriver;

interface FocusReadout {
  focusedTag: number | null;
  focusedNode: { tag: number; component: string; testID?: string } | null;
}

beforeAll(async () => {
  if (!endpoint || !codeEditorScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

test.skipIf(!endpoint || !codeEditorScene)(
  "click-to-focus, direct typing, Edit menu, and appShortcuts all work on PaseoCodeEditorView",
  async () => {
    const editor = await driver.nodeWithId("code-editor", true);
    const textNode = await driver.nodeWithId("editor-text", true);
    const focusedNode = await driver.nodeWithId("editor-focused", true);
    const shortcutsNode = await driver.nodeWithId("app-shortcuts", true);

    const readText = async () => JSON.parse(await driver.getText(textNode.tag)) as string;
    const readFocused = () => driver.getText(focusedNode.tag);
    const readShortcuts = () => driver.getText(shortcutsNode.tag);
    const readFocus = () => driver.request<FocusReadout>("focusReadout");

    // 1. Click inside the editor: focus must stay on PaseoCodeEditorView, not root View.
    await driver.click(editor.tag);
    await expect.poll(async () => (await readFocus()).focusedTag).toBe(editor.tag);
    await expect.poll(readFocused).toBe("true");

    // Direct typing, Enter, and Backspace work immediately after clicking.
    await driver.pressKey("end");
    await driver.pressKey("!");
    await driver.pressKey("enter");
    await driver.pressKey("x");
    await driver.pressKey("backspace");
    await expect.poll(readText).toBe("hello world!\n");

    // Repeated click inside the editor must preserve focus on PaseoCodeEditorView.
    await driver.click(editor.tag);
    await expect.poll(async () => (await readFocus()).focusedTag).toBe(editor.tag);

    // 2. Edit menu bar item (Edit -> Select All, Edit -> Copy) + Edit accelerators (Cut, Paste, Undo, Redo).
    await driver.request("setClipboardText", { text: "stale-clipboard" });
    expect(await driver.clipboardText()).toBe("stale-clipboard");
    await driver.request("openMenuBarMenu", { title: "Edit" });
    await driver.chooseMenuItem("role:selectAll");
    await driver.request("openMenuBarMenu", { title: "Edit" });
    await driver.chooseMenuItem("role:copy");
    await expect.poll(() => driver.clipboardText()).toBe("hello world!\n");

    await driver.request("setClipboardText", { text: "before-cut" });
    expect(await driver.clipboardText()).toBe("before-cut");
    await driver.pressKey("secondary-x");
    await expect.poll(readText).toBe("");
    await expect.poll(() => driver.clipboardText()).toBe("hello world!\n");

    await driver.pressKey("secondary-v");
    await expect.poll(readText).toBe("hello world!\n");

    await driver.pressKey("secondary-z");
    await expect.poll(readText).toBe("");

    await driver.pressKey("secondary-shift-z");
    await expect.poll(readText).toBe("hello world!\n");

    // 3. Configured appShortcuts (Cmd/Ctrl+S, F, K) bubble cleanly to KeyboardRoot
    // while focus remains on the editor and buffer text stays untouched.
    await driver.pressKey("secondary-s");
    await driver.pressKey("secondary-f");
    await driver.pressKey("secondary-k");
    await expect.poll(readShortcuts).toBe("KeyS,KeyF,KeyK");
    expect(await readText()).toBe("hello world!\n");
    expect((await readFocus()).focusedTag).toBe(editor.tag);

    // 4. Unconfigured bracket chords (Cmd/Ctrl+] and [) claim over desktop
    // navigation so the editor indents and outdents line 1.
    await driver.pressKey("up");
    await driver.pressKey("secondary-]");
    await expect.poll(readText).toMatch(/^[\t ]+hello world!\n$/);
    await driver.pressKey("secondary-[");
    await expect.poll(readText).toBe("hello world!\n");
  },
  60_000,
);
