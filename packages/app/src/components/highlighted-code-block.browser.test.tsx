import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n as testI18n } from "@/i18n/i18next";
import {
  createHighlightEngineLoader,
  createUseHighlightEngineReady,
  ensureHighlightEngineLoaded,
  type HighlightEngine,
} from "@/utils/highlight-cache";
import { HighlightedCodeBlock } from "./highlighted-code-block";

void testI18n;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function joinTokenLines(lines: Array<Array<{ text: string }>>): string {
  return lines
    .flat()
    .map((token) => token.text)
    .join("");
}

const INHERITED_STYLE = { color: "#111111", fontFamily: "monospace", fontSize: 12 };
const TEXT_STYLE = { backgroundColor: "#f4f4f5", padding: 12, borderRadius: 8 };

describe("HighlightedCodeBlock lazy engine", () => {
  it("renders plain code before the real engine resolves, re-renders only highlighted blocks once, and highlights subsequent blocks synchronously", async () => {
    const counts = { timeline: 0, message: 0, prose: 0, plainFence: 0 };

    const ProseBlock = React.memo(function ProseBlock({ text }: { text: string }) {
      counts.prose += 1;
      return <p data-testid="prose-block">{text}</p>;
    });

    const PlainFenceWrapper = React.memo(function PlainFenceWrapper() {
      counts.plainFence += 1;
      return (
        <HighlightedCodeBlock
          code="plain text block"
          language={null}
          inheritedStyles={INHERITED_STYLE}
          textStyle={TEXT_STYLE}
        />
      );
    });

    const ChatMessage = React.memo(function ChatMessage() {
      counts.message += 1;
      return (
        <div data-testid="chat-message">
          <ProseBlock text="Here is a snippet:" />
          <PlainFenceWrapper />
          <div data-testid="first-block">
            <HighlightedCodeBlock
              code="const first = 1;"
              language="ts"
              inheritedStyles={INHERITED_STYLE}
              textStyle={TEXT_STYLE}
            />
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
              <HighlightedCodeBlock
                code="const second = 2;"
                language="ts"
                inheritedStyles={INHERITED_STYLE}
                textStyle={TEXT_STYLE}
              />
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

    const firstCodeEl = () =>
      host.querySelector('[data-testid="first-block"] [data-paseo-markdown-tag="code"]');
    expect(firstCodeEl()?.textContent).toBe("const first = 1;");
    expect(counts).toEqual({ timeline: 1, message: 1, prose: 1, plainFence: 1 });

    // Wait for the real @getpaseo/highlight chunk to resolve and highlight ONLY the waiting code block.
    await act(async () => {
      await ensureHighlightEngineLoaded();
    });
    expect(firstCodeEl()?.childElementCount ?? 0).toBeGreaterThan(1);
    expect(firstCodeEl()?.textContent).toBe("const first = 1;");

    // Parent timeline, message wrapper, prose block, and language-less block had 0 extra re-renders.
    expect(counts).toEqual({ timeline: 1, message: 1, prose: 1, plainFence: 1 });

    // Subsequent code block mounts with the engine already cached: highlighted on render #1 synchronously.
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
    expect(secondCodeEl?.childElementCount).toBeGreaterThan(1);
    expect(secondCodeEl?.textContent).toBe("const second = 2;");
    // Only ChatTimeline updated for showSecond prop change; memoized message & siblings stayed untouched.
    expect(counts).toEqual({ timeline: 2, message: 1, prose: 1, plainFence: 1 });
  });

  it("isolates re-renders to waiting code blocks with a controlled async loader and keeps subsequent mounts synchronous in 1 render", async () => {
    let resolveLoad: ((engine: HighlightEngine) => void) | undefined;
    let loadCalls = 0;

    const loader = createHighlightEngineLoader(() => {
      loadCalls += 1;
      return new Promise<HighlightEngine>((resolve) => {
        resolveLoad = resolve;
      });
    });
    const useReady = createUseHighlightEngineReady(loader);

    const renderCounts = {
      timeline: 0,
      prose: 0,
      noLangBlock: 0,
      waitingA: 0,
      waitingB: 0,
      laterC: 0,
    };

    const Prose = React.memo(function Prose() {
      renderCounts.prose += 1;
      return <p>prose</p>;
    });

    const CodeBlock = React.memo(function CodeBlock({
      id,
      code,
      language,
      counterKey,
    }: {
      id: string;
      code: string;
      language: string | null;
      counterKey: "noLangBlock" | "waitingA" | "waitingB" | "laterC";
    }) {
      renderCounts[counterKey] += 1;
      const ready = useReady(language !== null);
      const lines = ready ? loader.tokenizeToLines(code, language) : null;
      return (
        <pre data-testid={id} data-highlighted={lines ? "true" : "false"}>
          {lines ? joinTokenLines(lines) : code}
        </pre>
      );
    });

    function Timeline({ mountThird }: { mountThird: boolean }) {
      renderCounts.timeline += 1;
      return (
        <div>
          <Prose />
          <CodeBlock id="no-lang" code="raw" language={null} counterKey="noLangBlock" />
          <CodeBlock id="block-a" code="let a = 1;" language="ts" counterKey="waitingA" />
          <CodeBlock id="block-b" code="let b = 2;" language="ts" counterKey="waitingB" />
          {mountThird ? (
            <CodeBlock id="block-c" code="let c = 3;" language="ts" counterKey="laterC" />
          ) : null}
        </div>
      );
    }

    act(() => root.render(<Timeline mountThird={false} />));

    expect(loadCalls).toBe(1);
    expect(host.querySelector('[data-testid="block-a"]')?.getAttribute("data-highlighted")).toBe(
      "false",
    );
    expect(host.querySelector('[data-testid="block-b"]')?.getAttribute("data-highlighted")).toBe(
      "false",
    );
    expect(renderCounts).toEqual({
      timeline: 1,
      prose: 1,
      noLangBlock: 1,
      waitingA: 1,
      waitingB: 1,
      laterC: 0,
    });

    await act(async () => {
      resolveLoad?.({
        highlightCode: (code) => [[{ text: code, style: "keyword" }]],
        isLanguageSupported: () => true,
      });
    });

    expect(host.querySelector('[data-testid="block-a"]')?.getAttribute("data-highlighted")).toBe(
      "true",
    );
    expect(host.querySelector('[data-testid="block-b"]')?.getAttribute("data-highlighted")).toBe(
      "true",
    );
    // Only waitingA and waitingB re-rendered; timeline, prose, and noLangBlock stayed at 1.
    expect(renderCounts).toEqual({
      timeline: 1,
      prose: 1,
      noLangBlock: 1,
      waitingA: 2,
      waitingB: 2,
      laterC: 0,
    });

    // Mounting block C synchronously after load: highlighted on render #1 with zero extra renders.
    act(() => root.render(<Timeline mountThird={true} />));
    expect(host.querySelector('[data-testid="block-c"]')?.getAttribute("data-highlighted")).toBe(
      "true",
    );
    expect(renderCounts.laterC).toBe(1);
    expect(loadCalls).toBe(1);
  });
});
