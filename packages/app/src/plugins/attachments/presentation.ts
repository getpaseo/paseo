import type { TFunction } from "i18next";

/** "Attach Linear issue": the attachment menu row that opens a plugin source's picker. */
export function attachmentSourceMenuLabel(t: TFunction, sourceTitle: string): string {
  return t("composer.attachments.attachPluginSource", { source: sourceTitle });
}

/** What a plugin source's picker shows while it has no rows to list. */
export function attachmentSearchEmptyText(
  t: TFunction,
  search: { error: unknown; isFetching: boolean },
): string {
  if (search.error instanceof Error) return search.error.message;
  if (search.error) return String(search.error);
  return search.isFetching ? t("pluginCombobox.searching") : t("pluginCombobox.empty");
}
