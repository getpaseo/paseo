import type { ElementHandle, Locator } from "@playwright/test";

/** Find the nearest scroll viewport, never a different scrolling ancestor. */
export async function scrollOwner(content: Locator): Promise<ElementHandle<HTMLElement>> {
  return content.evaluateHandle((element) => {
    let owner: HTMLElement | null =
      element instanceof HTMLElement ? element : element.parentElement;
    while (owner) {
      if (/^(auto|scroll)$/.test(getComputedStyle(owner).overflowY)) return owner;
      owner = owner.parentElement;
    }
    throw new Error("Content has no vertical scroll owner");
  });
}
