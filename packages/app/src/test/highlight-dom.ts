/** Browser test helpers for resolving CSS colors and locating leaf syntax-token DOM nodes. */
export function toCssColor(host: HTMLElement, color: string): string {
  const probe = document.createElement("span");
  probe.style.color = color;
  host.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  return resolved;
}

export function findLeafTokenElements(
  container: Element | null | undefined,
  text: string,
): Element[] {
  if (!container) return [];
  const matches: Element[] = [];
  for (const el of container.querySelectorAll("*")) {
    if (el.childElementCount === 0 && el.textContent === text) {
      matches.push(el);
    }
  }
  return matches;
}
