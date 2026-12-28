import type { ReactElement } from "react";
import type { MarkdownPhase } from "@/hooks/use-revealed-text";

/** Whether a fence is still being written or has its whole code. */
export type CodeFencePhase = "streaming" | "complete";

export interface CodeFence {
  /** The text between the fence lines, without the final line ending. */
  code: string;
  /** The first word of the fence's info string, lowercase. */
  language: string;
  phase: CodeFencePhase;
  /** Whether the line that closes the fence is in the source. */
  closed: boolean;
  /** The phase of the message around the fence, which outlasts the fence's own. */
  messagePhase: MarkdownPhase;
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

/** A fixed set of renderers. A different set is a different registry, so callers can memoize on it. */
export interface CodeFenceRegistry {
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

/** How a language is compared, once its label is decoded. */
export function normalizeLanguage(language: string): string {
  return language.trim().toLowerCase();
}

export function createCodeFenceRegistry(
  renderers: readonly CodeFenceRenderer[],
): CodeFenceRegistry {
  // The order they are asked in: by priority, then as listed.
  const ordered = renderers
    .map((renderer) => ({
      ...renderer,
      languages: renderer.languages.map(normalizeLanguage),
    }))
    .sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]);
  const languages = [...new Set(ordered.flatMap((renderer) => renderer.languages))];
  return {
    languages: () => languages,
    render(fence) {
      const language = normalizeLanguage(fence.language);
      for (const renderer of ordered) {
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
