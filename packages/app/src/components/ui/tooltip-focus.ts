/**
 * Touch-only native runtimes do not expose focus origin, so focus opens a tooltip only where
 * a press does.
 */
export function shouldOpenTooltipOnFocus(_event: unknown, openOnPress: boolean): boolean {
  return openOnPress;
}
