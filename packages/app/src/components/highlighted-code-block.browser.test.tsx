import React, { Profiler, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n as testI18n } from "@/i18n/i18next";
import { HighlightedCodeBlock } from "./highlighted-code-block";

void testI18n;

let root: Root;
let host: HTMLDivElement;

function toCssColor(color: string): string {
  const probe = document.createElement("span");
  probe.style.color = color;
  host.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  return resolved;
}

function findLeafToken(container: Element | null | undefined, text: string): Element | null {
  if (!container) return null;
  for (const el of container.querySelectorAll("*")) {
    if (el.childElementCount === 0 && el.textContent === text) return el;
  }
  return null;
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  // Prevent a lingering cursor from preceding browser tests in the same tab from triggering
  // pointer-enter/leave hover state updates on HighlightedCodeBlock.
  host.style.pointerEvents = "none";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const INHERITED_STYLE = { color: "#111111", fontFamily: "monospace", fontSize: 12 };
const TEXT_STYLE = { backgroundColor: "#f4f4f5", padding: 12, borderRadius: 8 };

describe("HighlightedCodeBlock lazy engine", () => {
  it("renders plain code before the real engine resolves, re-renders only highlighted blocks once, and highlights subsequent blocks synchronously", async () => {
    const counts = {
      timeline: 0,
      message: 0,
      prose: 0,
      plainFence: 0,
      firstBlock: 0,
      secondBlock: 0,
    };

    const track =
      (
        key: "prose" | "plainFence" | "firstBlock" | "secondBlock",
      ): React.ProfilerOnRenderCallback =>
      () => {
        counts[key] += 1;
      };

    const ProseBlock = React.memo(function ProseBlock({ text }: { text: string }) {
      return <p data-testid="prose-block">{text}</p>;
    });

    const ChatMessage = React.memo(function ChatMessage() {
      counts.message += 1;
      return (
        <div data-testid="chat-message">
          <Profiler id="prose" onRender={track("prose")}>
            <ProseBlock text="Here is a snippet:" />
          </Profiler>
          <Profiler id="plainFence" onRender={track("plainFence")}>
            <HighlightedCodeBlock
              code="plain text block"
              language={null}
              inheritedStyles={INHERITED_STYLE}
              textStyle={TEXT_STYLE}
            />
          </Profiler>
          <div data-testid="first-block">
            <Profiler id="firstBlock" onRender={track("firstBlock")}>
              <HighlightedCodeBlock
                code="const first = 1;"
                language="ts"
                inheritedStyles={INHERITED_STYLE}
                textStyle={TEXT_STYLE}
              />
            </Profiler>
          </div>
        </div>
      );
    });

    function ChatTimeline({ showSecond }: { showSecond: boolean }) {
      counts.timeline += 1;
      return (
        <div data-testid="chat-timeline">
          <ChatMessage />
          {showSecond ? (
            <div data-testid="second-block">
              <Profiler id="secondBlock" onRender={track("secondBlock")}>
                <HighlightedCodeBlock
                  code="const second = 2;"
                  language="ts"
                  inheritedStyles={INHERITED_STYLE}
                  textStyle={TEXT_STYLE}
                />
              </Profiler>
            </div>
          ) : null}
        </div>
      );
    }

    act(() =>
      root.render(
        <ToastProvider>
          <ChatTimeline showSecond={false} />
        </ToastProvider>,
      ),
    );

    const plainColor = toCssColor(INHERITED_STYLE.color);
    const keywordColor = toCssColor(UnistylesRuntime.getTheme().colors.syntax.keyword);
    expect(keywordColor).not.toBe(plainColor);

    const firstCodeEl = () =>
      host.querySelector('[data-testid="first-block"] [data-paseo-markdown-tag="code"]');
    expect(firstCodeEl()?.textContent).toBe("const first = 1;");
    expect(firstCodeEl()?.childElementCount).toBe(0);
    expect(getComputedStyle(firstCodeEl() as Element).color).toBe(plainColor);
    expect(counts).toEqual({
      timeline: 1,
      message: 1,
      prose: 1,
      plainFence: 1,
      firstBlock: 1,
      secondBlock: 0,
    });

    // Wait outside `act` so React can commit the async engine resolution immediately, then flush
    // pending test updates before asserting post-load render counts.
    await vi.waitFor(
      () => {
        const token = findLeafToken(firstCodeEl(), "const");
        expect(token).not.toBeNull();
        expect(getComputedStyle(token as Element).color).toBe(keywordColor);
      },
      { timeout: 10_000 },
    );
    await act(async () => {});
    expect(firstCodeEl()?.textContent).toBe("const first = 1;");

    // Only the waiting highlighted block re-rendered; timeline, message, prose, and plain fence stayed at 1.
    expect(counts).toEqual({
      timeline: 1,
      message: 1,
      prose: 1,
      plainFence: 1,
      firstBlock: 2,
      secondBlock: 0,
    });

    // Subsequent code block mounts with the engine already cached: highlighted in 1 synchronous commit.
    act(() =>
      root.render(
        <ToastProvider>
          <ChatTimeline showSecond={true} />
        </ToastProvider>,
      ),
    );

    const secondCodeEl = host.querySelector(
      '[data-testid="second-block"] [data-paseo-markdown-tag="code"]',
    );
    const secondKeywordToken = findLeafToken(secondCodeEl, "const");
    expect(secondKeywordToken).not.toBeNull();
    expect(getComputedStyle(secondKeywordToken as Element).color).toBe(keywordColor);
    expect(secondCodeEl?.textContent).toBe("const second = 2;");
    expect(counts).toEqual({
      timeline: 2,
      message: 1,
      prose: 1,
      plainFence: 1,
      firstBlock: 2,
      secondBlock: 1,
    });
  });
});
