import type { ReactElement } from "react";

/** Whether a fence is still being written or has its whole code. */
export type CodeFencePhase = "streaming" | "complete";

export interface CodeFence {
  /** The text between the fence lines, without the final line ending. */
  code: string;
  /** The first word of the fence's info string, lowercase. */
  language: string;
  phase: CodeFencePhase;
}

export interface CodeFenceRenderer {
  languages: readonly string[];
  /** Every `"plugin"` renderer of a language is asked before any `"builtin"` one. */
  priority: "plugin" | "builtin";
  /**
   * Returns the element that replaces the code block, or nothing to leave the fence to the next
   * renderer. A plain function, not a component: it must not call hooks.
   */
  render: (fence: CodeFence) => ReactElement | null | undefined;
}

export interface CodeFenceRegistry {
  /** Returns the function that removes the renderer again. */
  register: (renderer: CodeFenceRenderer) => () => void;
  /** Every language a renderer is registered for, lowercase. */
  languages: () => readonly string[];
  /** The first element a renderer of the fence's language returns, or `null` for a code block. */
  render: (fence: CodeFence) => ReactElement | null;
}

/** Only the block at the end of a document that stops inside a fence is still being written. */
export function codeFencePhase({
  inOpenFence,
  endsDocument,
}: {
  inOpenFence: boolean;
  endsDocument: boolean;
}): CodeFencePhase {
  return inOpenFence && endsDocument ? "streaming" : "complete";
}

const PRIORITY_ORDER: Record<CodeFenceRenderer["priority"], number> = { plugin: 0, builtin: 1 };

function normalizeLanguage(language: string): string {
  return language.trim().toLowerCase();
}

export function createCodeFenceRegistry(): CodeFenceRegistry {
  // Kept in the order renderers are asked: by priority, then by registration.
  let renderers: CodeFenceRenderer[] = [];
  return {
    register(renderer) {
      const entry = { ...renderer, languages: renderer.languages.map(normalizeLanguage) };
      renderers = [...renderers, entry].sort(
        (a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority],
      );
      return () => {
        renderers = renderers.filter((candidate) => candidate !== entry);
      };
    },
    languages: () => [...new Set(renderers.flatMap((renderer) => renderer.languages))],
    render(fence) {
      const language = normalizeLanguage(fence.language);
      for (const renderer of renderers) {
        if (!renderer.languages.includes(language)) continue;
        try {
          const element = renderer.render({ ...fence, language });
          if (element) return element;
        } catch (error) {
          console.warn(`[CodeFenceRegistry] A "${language}" renderer threw`, error);
        }
      }
      return null;
    },
  };
}
