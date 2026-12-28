import { expect, type Page } from "@playwright/test";
import {
  connectDirectHost,
  fillDirectHostUri,
  openAddHostFlow,
  selectDirectConnectionMode,
  selectHostConnectionType,
} from "./settings";

export async function joinHostWithInviteLink(page: Page, link: string): Promise<void> {
  await openAddHostFlow(page);
  await selectHostConnectionType(page, "direct");
  await selectDirectConnectionMode(page, "URI");
  await fillDirectHostUri(page, link);
  await connectDirectHost(page);
}

/** The refusal sheet is up, says why, and offers to remove the host. */
export async function expectRefusedAs(page: Page, title: string): Promise<void> {
  const sheet = page.getByTestId("host-refusal-sheet");
  await expect(sheet.getByTestId("host-refusal-sheet-title")).toHaveText(title, {
    timeout: 30_000,
  });
  await expect(sheet.getByTestId("host-refusal-sheet-remove-host")).toBeVisible();
}

/** Only a new invite gets back in, so neither the sheet nor the banner behind it offers a retry. */
export async function expectNoRetryOffered(page: Page): Promise<void> {
  for (const testId of ["host-refusal-sheet", "host-connection-error"]) {
    const refusal = page.getByTestId(testId);
    // The open sheet hides the banner behind it from the accessibility tree.
    const invite = refusal.getByRole("button", { name: "Paste invite link", includeHidden: true });
    await expect(invite).toBeVisible();
    const retry = refusal.getByRole("button", { name: /^(Retry|Try again)$/, includeHidden: true });
    await expect(retry).toHaveCount(0);
  }
}

export async function askToRemoveRefusedHost(page: Page): Promise<void> {
  await page.getByTestId("host-refusal-sheet-remove-host").click();
  await expect(page.getByTestId("host-refusal-remove-confirm-sheet")).toBeVisible();
}

export async function cancelRemovingRefusedHost(page: Page): Promise<void> {
  await askToRemoveRefusedHost(page);
  await page.getByTestId("host-refusal-remove-cancel").click();
  await expect(page.getByTestId("host-refusal-remove-confirm-sheet")).toHaveCount(0);
}

export async function removeRefusedHost(page: Page): Promise<void> {
  await askToRemoveRefusedHost(page);
  await page.getByTestId("host-refusal-remove-confirm").click();
  await expect(page.getByTestId("host-refusal-remove-confirm-sheet")).toHaveCount(0);
}
