// The one reader of the composer's text, shared by the app and desktop end-to-end helpers and the
// typing profiler. The editor lays out one paragraph per line, and a pill reads as the exact source
// text it stands for, such as `@"src/app.ts"`, not the label it shows.

/**
 * Installs `window.__composerTextOf(node)`, the text of a node inside the composer, and
 * `window.__readComposerText(element)`, the composer's whole text, or a textarea's value. Pass it to
 * `page.evaluate`: it runs in the page and uses nothing outside its own body.
 */
export function installComposerTextReader() {
  const textOf = (node) => {
    if (node instanceof Element) {
      const source = node.getAttribute("data-token-source");
      if (source !== null) return source;
    }
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    return Array.from(node.childNodes, textOf).join("");
  };
  window.__composerTextOf = textOf;
  window.__readComposerText = (element) => {
    if (element instanceof HTMLTextAreaElement) return element.value;
    if (!(element instanceof HTMLElement) || !element.matches("[data-prompt-editor]")) return null;
    if (element.dataset.promptFormat === "markdown") return window.__readMarkdownComposer(element);
    return Array.from(element.children, textOf).join("\n");
  };
}
