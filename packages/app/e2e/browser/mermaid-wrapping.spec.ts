import { expect, test } from "@playwright/test";
import { mermaidRuntimeHtml } from "../../src/components/markdown/fence/mermaid/runtime/html.gen";

// Context emulation alone does not reproduce Chromium's fractional layout rounding.
test.use({ launchOptions: { args: ["--force-device-scale-factor=1.75"] } });

test("wraps long flowchart labels inside their nodes at 175% display scaling", async ({ page }) => {
  await page.setContent("<iframe></iframe>");
  await page.locator("iframe").evaluate(async (frame, html) => {
    if (!(frame instanceof HTMLIFrameElement)) throw new Error("Missing runtime frame");
    const loaded = new Promise<void>((resolve) => {
      frame.addEventListener("load", () => resolve(), { once: true });
    });
    frame.srcdoc = html;
    await loaded;
    frame.contentWindow!.postMessage(
      {
        type: "render",
        revision: 1,
        source:
          "flowchart TD\n A[This is a very long node label that should wrap onto multiple lines instead of being clipped] --> B[short]",
        colorScheme: "dark",
        interactive: false,
      },
      "*",
    );
  }, mermaidRuntimeHtml);

  const diagram = page.frameLocator("iframe");
  await expect(diagram.locator("#diagram .node")).toHaveCount(2);
  for (const node of await diagram.locator("#diagram .node").all()) {
    const overflow = await node.evaluate((element) => {
      const box = element.querySelector("rect.label-container")!.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(element.querySelector(".nodeLabel")!);
      return text.getBoundingClientRect().right - box.right;
    });
    expect(overflow).toBeLessThanOrEqual(0);
  }
});
