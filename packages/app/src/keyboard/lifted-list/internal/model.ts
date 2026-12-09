/**
 * The largest scroll offset at which an inverted list's far-end rows still reach the top of the
 * part of the list on screen. Offsets beyond it show the far-end reservation as a blank band.
 *
 * The keyboard lifts the list by `lift` and the frame clips that much off its top, so the far end
 * needs `lift` of extra scroll range. The list reserves the keyboard's full height (`reserved`) at
 * its far end for as long as the keyboard is up; `contentHeight` includes that reservation.
 */
export function farEndOffsetLimit(input: {
  contentHeight: number;
  reserved: number;
  viewportHeight: number;
  lift: number;
}): number {
  "worklet";
  return Math.max(0, input.contentHeight - input.reserved + input.lift - input.viewportHeight);
}
