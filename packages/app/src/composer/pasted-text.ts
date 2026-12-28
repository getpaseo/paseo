/** Native clipboards hand over no HTML to convert. */
export function convertLinkedPasteToMarkdown(
  _html: string | null,
  _plainText: string,
): string | null {
  return null;
}
