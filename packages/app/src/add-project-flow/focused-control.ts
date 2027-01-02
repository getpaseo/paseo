/** Native moves no focus to buttons from a hardware keyboard, so Enter always reaches the sheet. */
export const submitEditingOwnsEnter = true;

export function focusedControlOwnsEnter(): boolean {
  return false;
}
