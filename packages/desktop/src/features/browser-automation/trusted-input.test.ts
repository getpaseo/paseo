import { describe, expect, test } from "vitest";
import type { IsolatedKeyboardInputEvent } from "./trusted-input.js";
import { cdpKeyDefinition, dispatchTrustedCdpKey, dispatchTrustedKey } from "./trusted-input.js";

describe("trusted browser input", () => {
  test.each([
    ["a", "a", ["keyDown", "char", "keyUp"]],
    ["Z", "Z", ["keyDown", "char", "keyUp"]],
    ["ArrowDown", "Down", ["keyDown", "keyUp"]],
  ])(
    "sends %s as Electron key code %s with unhandled redispatch disabled",
    (key, keyCode, types) => {
      const events: IsolatedKeyboardInputEvent[] = [];

      dispatchTrustedKey((event) => {
        events.push(event);
      }, key);

      expect(events).toEqual(
        types.map((type) => ({
          type,
          keyCode,
          skipIfUnhandled: true,
        })),
      );
    },
  );

  test("inserts a named Space keypress", () => {
    const events: IsolatedKeyboardInputEvent[] = [];

    dispatchTrustedKey((event) => {
      events.push(event);
    }, "Space");

    expect(events).toEqual([
      { type: "keyDown", keyCode: "Space", skipIfUnhandled: true },
      { type: "char", keyCode: " ", skipIfUnhandled: true },
      { type: "keyUp", keyCode: "Space", skipIfUnhandled: true },
    ]);
  });

  // What a US keyboard reports for each key, as KeyboardEvent key, code, and keyCode.
  test.each([
    ["a", "a", "KeyA", 65, "a"],
    ["Z", "Z", "KeyZ", 90, "Z"],
    ["7", "7", "Digit7", 55, "7"],
    ["&", "&", "Digit7", 55, "&"],
    ["/", "/", "Slash", 191, "/"],
    ["?", "?", "Slash", 191, "?"],
    ["\\", "\\", "Backslash", 220, "\\"],
    ["'", "'", "Quote", 222, "'"],
    ["`", "`", "Backquote", 192, "`"],
    ["-", "-", "Minus", 189, "-"],
    [" ", " ", "Space", 32, " "],
    ["Space", " ", "Space", 32, " "],
    ["Enter", "Enter", "Enter", 13, "\r"],
    ["Return", "Enter", "Enter", 13, "\r"],
    ["Tab", "Tab", "Tab", 9, undefined],
    ["Escape", "Escape", "Escape", 27, undefined],
    ["Esc", "Escape", "Escape", 27, undefined],
    ["Down", "ArrowDown", "ArrowDown", 40, undefined],
    ["F5", "F5", "F5", 116, undefined],
  ])("defines %j for CDP as key %j, code %s, keyCode %i", (name, key, code, keyCode, text) => {
    expect(cdpKeyDefinition(name)).toEqual({
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      ...(text === undefined ? {} : { text }),
    });
  });

  test.each(["é", "MediaPlayPause", "Ctrl+A", ""])("leaves %j undefined for CDP", (key) => {
    expect(cdpKeyDefinition(key)).toBeNull();
  });

  test("sends a printable CDP key as keyDown with text, then keyUp", async () => {
    const commands: Array<[string, Record<string, unknown> | undefined]> = [];
    const definition = cdpKeyDefinition("/");
    if (!definition) throw new Error("missing / definition");

    await dispatchTrustedCdpKey(async (command, params) => {
      commands.push([command, params]);
    }, definition);

    expect(commands).toEqual([
      [
        "Input.dispatchKeyEvent",
        {
          type: "keyDown",
          key: "/",
          code: "Slash",
          windowsVirtualKeyCode: 191,
          text: "/",
          unmodifiedText: "/",
        },
      ],
      [
        "Input.dispatchKeyEvent",
        { type: "keyUp", key: "/", code: "Slash", windowsVirtualKeyCode: 191 },
      ],
    ]);
  });

  test("sends a non-printing CDP key as rawKeyDown without text", async () => {
    const types: unknown[] = [];
    const definition = cdpKeyDefinition("Escape");
    if (!definition) throw new Error("missing Escape definition");

    await dispatchTrustedCdpKey(async (_command, params) => {
      types.push(params?.type);
    }, definition);

    expect(types).toEqual(["rawKeyDown", "keyUp"]);
  });
});
