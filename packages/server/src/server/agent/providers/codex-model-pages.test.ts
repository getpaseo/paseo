import { expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { CodexAppServerAgentClient } from "./codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./codex/test-utils/fake-app-server.js";

function catalog(list: (params: unknown) => unknown) {
  const server = createFakeCodexAppServer({
    "model/list": list,
    getUserSavedConfig: () => ({ config: {} }),
  });
  const client = new CodexAppServerAgentClient(createTestLogger(), undefined, {
    appServerProcess: {
      readVersion: async () => "codex-cli 0.114.0",
      resolvePrefix: async () => ({ command: "codex", args: [] }),
      spawn: () => server.child,
    },
  });
  Object.assign(client, { autoReviewEnabledPromise: Promise.resolve(false) });
  return client.fetchCatalog({ scope: "global", force: true });
}

test("the Codex catalog follows model/list cursors and includes each model once", async () => {
  const { models } = await catalog((params) =>
    typeof params === "object" &&
    params !== null &&
    "cursor" in params &&
    params.cursor === "page-two"
      ? { data: [{ id: "first" }, { id: "second" }], nextCursor: null }
      : { data: [{ id: "first" }], nextCursor: "page-two" },
  );
  expect(models.map((model) => model.id)).toEqual(["first", "second"]);
});

test("a repeating model/list cursor fails instead of looping", async () => {
  await expect(catalog(() => ({ data: [{ id: "first" }], nextCursor: "again" }))).rejects.toThrow(
    /repeated.*cursor/,
  );
});
