// The one reader of the composer's text, shared by the app and desktop end-to-end helpers and the
// typing profiler. The editor lays out one paragraph per line.

/**
 * Installs `window.__readComposerText(element)`: the composer's whole text, or a textarea's value,
 * or null for any other element. Pass it to `page.evaluate`: it runs in the page and uses nothing
 * outside its own body.
 */
export function installComposerTextReader() {
  window.__readComposerText = (element) => {
    if (element instanceof HTMLTextAreaElement) return element.value;
    if (!(element instanceof HTMLElement) || !element.matches("[data-prompt-editor]")) return null;
    return Array.from(element.children, (line) => line.textContent ?? "").join("\n");
  };
}
