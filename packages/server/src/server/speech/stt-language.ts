/**
 * Reduces a configured STT language to the ISO-639-1 code providers expect
 * (`ja-JP` -> `ja`). Blank or `auto` means "detect the spoken language" and
 * resolves to `undefined`, which providers must treat as "send no language".
 */
export function normalizeSttLanguage(value: string | null | undefined): string | undefined {
  const primary = value?.trim().split(/[-_]/)[0]?.toLowerCase();
  if (!primary || primary === "auto") {
    return undefined;
  }
  return primary;
}
