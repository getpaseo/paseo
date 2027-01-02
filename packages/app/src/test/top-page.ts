/**
 * Converts a point in the test page to the top page, where CDP input lands. Vitest runs the test in
 * a frame that the top page draws scaled to fit.
 */
export function toTopPage(x: number, y: number): { x: number; y: number } {
  const frame = window.frameElement?.getBoundingClientRect();
  if (!frame) return { x, y };
  const scale = frame.width / window.innerWidth;
  return { x: frame.left + x * scale, y: frame.top + y * scale };
}
