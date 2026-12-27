import type { Locator } from "@playwright/test";

export async function textDragBounds(target: Locator, text: string) {
  return target.evaluate((element, selectedText) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const offset = node.textContent?.indexOf(selectedText) ?? -1;
      if (offset >= 0) {
        const range = document.createRange();
        range.setStart(node, offset);
        range.setEnd(node, offset + selectedText.length);
        const box = range.getBoundingClientRect();
        return { right: box.right, y: box.top + box.height / 2, left: box.left };
      }
    }
    throw new Error(`Could not find ${selectedText}`);
  }, text);
}
