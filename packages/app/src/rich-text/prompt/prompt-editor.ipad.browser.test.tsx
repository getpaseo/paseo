import { userEvent } from "vitest/browser";
import { afterEach, expect, it } from "vitest";

// An iPad's browser lets the keyboard apply Enter itself, and the editor engine replays that edit
// as an Enter of its own. The engine reads the platform once when it loads, so this file reads as
// an iPad before it loads the editor.

Object.defineProperty(navigator, "vendor", { value: "Apple Computer, Inc." });
Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });

const { cleanUpMountedEditors, focusEditor, mountEditor } =
  await import("./prompt-editor.browser-support");

afterEach(cleanUpMountedEditors);

/** The engine replays an Enter the keyboard did not apply after 200 ms; wait past that replay. */
function outlastEnterReplay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 300));
}

it("keeps Shift on an Enter the keyboard applies itself", async () => {
  const mounted = mountEditor({ initialText: "line", reserveEnter: true });
  await focusEditor(mounted);

  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");

  await expect.poll(() => mounted.handle().getText()).toBe("line\n");
  await outlastEnterReplay();
  expect(mounted.handle().getText()).toBe("line\n");
  const enterPresses = mounted.recorded.keys.filter((key) => key.key === "Enter");
  expect(enterPresses.map((key) => key.shiftKey)).toEqual([true]);
});

it("keeps typing on the new line right after Shift+Enter", async () => {
  const mounted = mountEditor({ initialText: "line", reserveEnter: true });
  await focusEditor(mounted);

  await userEvent.keyboard("{Shift>}{Enter}{/Shift}x");

  await expect.poll(() => mounted.handle().getText()).toBe("line\nx");
  await outlastEnterReplay();
  expect(mounted.handle().getText()).toBe("line\nx");
  const enterPresses = mounted.recorded.keys.filter((key) => key.key === "Enter");
  expect(enterPresses.map((key) => key.shiftKey)).toEqual([true]);
});

it("offers a plain Enter to the caller once", async () => {
  const mounted = mountEditor({ initialText: "line", reserveEnter: true });
  await focusEditor(mounted);

  await userEvent.keyboard("{Enter}");

  await expect.poll(() => mounted.recorded.keys.length).toBe(1);
  expect(mounted.recorded.keys[0]?.shiftKey).toBe(false);
  expect(mounted.handle().getText()).toBe("line");
});
