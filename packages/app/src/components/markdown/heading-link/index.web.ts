import { parseHeadingFragment } from "./internal/fragment";

export { parseHeadingFragment };

const HEADING_SELECTOR = "h1, h2, h3, h4, h5, h6";
const MARKDOWN_DOCUMENT_ATTRIBUTE = "data-paseo-markdown-document";
const MARKDOWN_DOCUMENT_SELECTOR = `[${MARKDOWN_DOCUMENT_ATTRIBUTE}]`;

// Matches GitHub's html-pipeline / github-slugger punctuation rule (`[^\p{Word}\- ]`),
// where Ruby's `\p{Word}` is Alphabetic + Marks + Decimal_Number + Connector_Punctuation.
const STRIPPED_HEADING_CHARS = /[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc} -]/gu;

/**
 * Stable dataSet object marking the root element of one rendered Markdown
 * document so react-native-web renders `data-paseo-markdown-document` without
 * allocating a new object on each render.
 */
export const MARKDOWN_DOCUMENT_DATASET: Record<string, string> | undefined = {
  paseoMarkdownDocument: "",
};

function headingSlug(text: string): string {
  return text
    .trim()
    .normalize("NFC")
    .toLowerCase()
    .replace(STRIPPED_HEADING_CHARS, "")
    .replace(/ /g, "-");
}

function findHeading(documentRoot: Element, fragment: string): Element | null {
  const headings = documentRoot.querySelectorAll(HEADING_SELECTOR);
  const occurrences = new Map<string, number>();

  for (const heading of headings) {
    // Ignore headings that belong to a nested MarkdownRenderer document.
    if (heading.closest(MARKDOWN_DOCUMENT_SELECTOR) !== documentRoot) {
      continue;
    }
    const base = headingSlug(heading.textContent ?? "");
    if (!base) continue;

    let id = base;
    let count = occurrences.get(base) ?? 0;
    while (occurrences.has(id)) {
      count += 1;
      id = `${base}-${count}`;
    }
    occurrences.set(base, count);
    occurrences.set(id, 0);

    if (id === fragment) {
      return heading;
    }
  }

  return null;
}

function focusHeading(heading: Element): void {
  if (!(heading instanceof HTMLElement)) return;
  if (!heading.hasAttribute("tabindex")) {
    heading.setAttribute("tabindex", "-1");
    heading.addEventListener(
      "blur",
      () => {
        heading.removeAttribute("tabindex");
      },
      { once: true },
    );
  }
  heading.focus({ preventScroll: true });
}

function revealHeading(heading: Element, documentRoot: Element): void {
  let parent = heading.parentElement;
  while (parent && parent !== documentRoot) {
    if (parent instanceof HTMLDetailsElement) {
      parent.open = true;
    }
    parent = parent.parentElement;
  }
  heading.scrollIntoView({ block: "start", inline: "nearest" });
  focusHeading(heading);
}

/**
 * Scrolls to the GitHub-style heading matching the parsed `fragment` inside `documentRoot`.
 * Returns `true` when a matching heading was found and scrolled into view.
 */
export function scrollToMarkdownHeading(documentRoot: unknown, fragment: string): boolean {
  if (!fragment) return false;
  if (!(documentRoot instanceof Element)) return false;

  const heading = findHeading(documentRoot, fragment);
  if (!heading) return false;

  revealHeading(heading, documentRoot);
  return true;
}
