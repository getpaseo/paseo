import { expect, type Page } from "../fixtures";
import { openFileExplorer, openFileFromExplorer } from "./file-explorer";

export function fileSource(page: Page) {
  return page.getByTestId("file-source-editor").filter({ visible: true }).locator(".cm-content");
}

export function findQuery(page: Page) {
  return page.getByRole("textbox", { name: "Find in pane", exact: true });
}

export async function openFileSource(page: Page, filename: string) {
  await openFileExplorer(page);
  await openFileFromExplorer(page, filename);
  await expect(fileSource(page)).toBeVisible();
}

/** Opens find with the shortcut, which must move focus to the query, and types into it. */
export async function findInFile(page: Page, text: string) {
  await fileSource(page).focus();
  await fileSource(page).press("ControlOrMeta+f");
  await expect(findQuery(page)).toBeFocused();
  await findQuery(page).fill(text);
}
