import { userEvent } from "vitest/browser";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// An iPad's browser lets the keyboard apply Enter itself, and the editor engine replays that edit
// as an Enter of its own. The engine reads the platform once when it loads, so this file reads as
// an iPad before it loads the editor.

const IPAD_PLATFORM = { vendor: "Apple Computer, Inc.", maxTouchPoints: 5 } as const;
const realPlatform = Object.fromEntries(
  Object.keys(IPAD_PLATFORM).map((name) => [
    name,
    Object.getOwnPropertyDescriptor(navigator, name),
  ]),
);
for (const [name, value] of Object.entries(IPAD_PLATFORM)) {
  Object.defineProperty(navigator, name, { value, configurable: true });
}

afterAll(() => {
  for (const name of Object.keys(IPAD_PLATFORM)) {
    const original = realPlatform[name];
    if (original) Object.defineProperty(navigator, name, original);
    else Reflect.deleteProperty(navigator, name);
  }
});

const { cleanUpMountedEditors, focusEditor, mountEditor } =
  await import("./prompt-editor.browser-support");

afterEach(cleanUpMountedEditors);

// The engine replays an Enter the keyboard did not apply 200 ms later. A fake clock lets each test
// move past that window exactly instead of waiting for it.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

async function outlastEnterReplay(): Promise<void> {
  // The replay is waiting on the fake clock; without it these tests would prove nothing.
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(250);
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
