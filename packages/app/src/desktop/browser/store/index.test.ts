import { expect, test } from "vitest";
import { createWorkspaceBrowser, getBrowserRecord, useBrowserStore } from ".";

test("the first browser tab can switch profiles when opened during storage hydration", async () => {
  const restoring = useBrowserStore.persist.rehydrate();
  const { browserId } = createWorkspaceBrowser();
  await restoring;

  useBrowserStore.getState().updateBrowser(browserId, { profileSlug: "work" });
  expect(getBrowserRecord(browserId)?.profileSlug).toBe("work");
});
