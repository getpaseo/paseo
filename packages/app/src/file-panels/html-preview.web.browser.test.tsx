import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FileHtmlPreview } from "./html-preview.web";

// Mirrors issue #12884: an unguarded storage read at the top of the page script.
const REPORT = `<button id="tab" type="button">Switch tab</button><p id="status">Tab A</p>
<script>
  const saved = localStorage.getItem("theme");
  sessionStorage.setItem("seen", "1");
  localStorage.tab = "B";
  document.getElementById("tab").addEventListener("click", () => {
    document.getElementById("status").textContent =
      "Tab " + localStorage.getItem("tab") + " " + String(saved) + " " + sessionStorage.seen;
  });
</script>
<script>
  // Test bridge, in its own block so it runs even when the script above aborts.
  addEventListener("message", () => {
    document.getElementById("tab").click();
    parent.postMessage(document.getElementById("status").textContent, "*");
  });
</script>`;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("React", React);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps page buttons working when the page script reads storage", async () => {
  await act(async () => root.render(<FileHtmlPreview html={REPORT} testID="preview" />));
  const frame = container.querySelector("iframe");
  if (!frame) throw new Error("preview frame missing");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  const frameWindow = frame.contentWindow;

  // The opaque-origin frame can't be read from here, so ask it over postMessage.
  const status = await vi.waitFor(
    () =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          window.removeEventListener("message", onMessage);
          reject(new Error("no reply"));
        }, 500);
        function onMessage(event: MessageEvent) {
          if (event.source !== frameWindow) return;
          window.removeEventListener("message", onMessage);
          clearTimeout(timer);
          resolve(String(event.data));
        }
        window.addEventListener("message", onMessage);
        frameWindow?.postMessage("click", "*");
      }),
    { timeout: 5000 },
  );
  expect(status).toBe("Tab B null 1");
});
