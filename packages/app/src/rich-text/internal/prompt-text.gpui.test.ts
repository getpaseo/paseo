import { describe, expect, it } from "vitest";
import { darkTheme, lightTheme } from "@/styles/theme";
import { MessageFindSurfaces } from "@/agent-stream/chat-find/surface/message-surfaces";
import { searchText } from "@/agent-stream/chat-find/surface/text";
import { createPromptLanguage } from "./grammar";
import {
  promptTextThemeProps,
  resolvePromptTextTypography,
  tokenizePromptSpecs,
} from "./gpui-prompt-adapter";

describe("PromptText GPUI pure logic", () => {
  it("resolves theme colors and typography across light, dark, and appearance updates", () => {
    const lightProps = promptTextThemeProps(lightTheme);
    const darkProps = promptTextThemeProps(darkTheme);

    expect(lightProps.filePillBackgroundColor).toBe(lightTheme.colors.interactionHighlight);
    expect(lightProps.accentPillTextColor).toBe(lightTheme.colors.promptAccent);
    expect(darkProps.filePillBackgroundColor).toBe(darkTheme.colors.interactionHighlight);
    expect(darkProps.accentPillTextColor).toBe(darkTheme.colors.promptAccent);

    const lightType = resolvePromptTextTypography(
      { color: lightTheme.colors.foreground, fontSize: lightTheme.fontSize.content },
      lightProps,
    );
    const darkType = resolvePromptTextTypography(
      { color: darkTheme.colors.foreground, fontSize: darkTheme.fontSize.content },
      darkProps,
    );
    const customFontType = resolvePromptTextTypography(
      { fontFamily: "TestSans", fontSize: 19 },
      darkProps,
    );

    expect(lightType.textColor).toBe(lightTheme.colors.foreground);
    expect(darkType.textColor).toBe(darkTheme.colors.foreground);
    expect(customFontType.fontFamily).toBe("TestSans");
    expect(customFontType.fontSize).toBe(19);
    expect(customFontType.lineHeight).toBe(Math.round(19 * 1.4));
  });

  it("tokenizes sent prompts and matches Chat Find counts, highlights, and row regions cleanly", () => {
    const source = 'Inspect @"src/app.ts"\nand app config';
    const prompt = createPromptLanguage({ atStart: [], inline: [] });
    const tokens = tokenizePromptSpecs(prompt, source, "sent");
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.kind).toBe("file");

    const surfaces = new MessageFindSurfaces();
    surfaces.mountRow("msg-1");
    surfaces.show("msg-1", "app", null);
    const surface = surfaces.createSurface({
      messageId: "msg-1",
      rowId: "row-1",
      offset: () => 0,
    });
    const detach = surface.attach();

    const firstPass = searchText(source, "app", -1, null);
    expect(firstPass.report).toEqual({ query: "app", count: 2 });
    surface.getProps().onFindResult?.(firstPass.report!);
    expect(surfaces.count("msg-1")).toBe(2);

    surfaces.show("msg-1", "app", 1);
    const highlighted = searchText(source, "app", 1, [
      { text: 'Inspect @"src/app.ts"', y: 0, height: 20 },
      { text: "and app config", y: 22, height: 20 },
    ]);
    expect(highlighted.active?.match).toBe("app");
    surface.getProps().onFindResult?.(highlighted.report!);
    expect(surfaces.active()).toEqual({
      region: { rowId: "row-1", top: 22, height: 20 },
    });

    surfaces.clear();
    detach();
    expect(surfaces.active()).toBeNull();
  });
});
