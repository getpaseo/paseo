import { afterEach, describe, expect, it } from "vitest";
import { withPreviewCsp } from "./html-preview-csp";
import { PREVIEW_STORAGE_SHIM } from "./html-preview-storage";

const REPLY = `<script>parent.postMessage(window.result, "*");</script>`;

let frame: HTMLIFrameElement | null = null;

afterEach(() => {
  frame?.remove();
  frame = null;
});

// Loads the document in a frame sandboxed the way the preview ships and waits for its `window.result`.
function run(document: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const element = window.document.body.appendChild(
      new DOMParser().parseFromString('<iframe sandbox="allow-scripts"></iframe>', "text/html").body
        .firstChild as HTMLIFrameElement,
    );
    const timer = setTimeout(() => reject(new Error("no reply")), 5000);
    window.addEventListener("message", function onMessage(event) {
      if (event.source !== element.contentWindow) return;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      resolve(String(event.data));
    });
    element.src = `data:text/html;charset=utf-8,${encodeURIComponent(document)}`;
    frame = element;
  });
}

describe("withPreviewCsp storage stand-in", () => {
  // Mirrors issue #12884: an unguarded storage read at the top of the page script.
  it("keeps the page script running when it reads storage", async () => {
    const page = `<script>
      const saved = localStorage.getItem("theme");
      sessionStorage.setItem("seen", "1");
      localStorage.tab = "B";
      window.result = "Tab " + localStorage.getItem("tab") + " " + String(saved) + " " + sessionStorage.seen;
    </script>${REPLY}`;

    expect(await run(withPreviewCsp(page))).toBe("Tab B null 1");
  });

  it("resolves inherited members instead of treating them as items", async () => {
    const page = `<script>
      localStorage.setItem("theme", "dark");
      window.result = [
        localStorage.hasOwnProperty("theme"),
        localStorage.hasOwnProperty("missing"),
        String(localStorage),
      ].join(" ");
    </script>${REPLY}`;

    expect(await run(withPreviewCsp(page))).toBe("true false [object Object]");
  });

  it.each([
    ["is null", "value: null"],
    ["has a throwing getter", 'get() { throw new Error("denied"); }'],
  ])("replaces localStorage that %s", async (_name, descriptor) => {
    // The stand-in runs first inside withPreviewCsp, so the WebView's own storage is set up ahead of it here.
    const page = `<script>Object.defineProperty(window, "localStorage", { ${descriptor}, configurable: true });</script>
      ${PREVIEW_STORAGE_SHIM}
      <script>localStorage.setItem("k", "v"); window.result = localStorage.getItem("k");</script>${REPLY}`;

    expect(await run(page)).toBe("v");
  });
});
