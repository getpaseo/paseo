import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import pino from "pino";

import {
  canRunRealProvider,
  createRealProviderClient,
  getRealProviderConfig,
} from "../../daemon-e2e/real-provider-test-config.js";
import { collectSessionTurnEvents } from "./test-utils/session-stream-adapter.js";

describe("opencode agent whose native session is gone (real)", () => {
  let canRun = false;

  beforeAll(async () => {
    canRun = await canRunRealProvider("opencode");
  });

  beforeEach((context) => {
    if (!canRun) context.skip();
  });

  test("a resumed agent whose OpenCode session no longer exists continues in a new session", async () => {
    const client = createRealProviderClient("opencode", pino({ level: "silent" }));
    const config = { ...getRealProviderConfig("opencode"), cwd: process.cwd() };

    // A non-persistent session deletes its native OpenCode session on close, which
    // leaves the handle naming a session OpenCode no longer has.
    const lost = await client.createSession(config, undefined, { persistSession: false });
    const handle = lost.describePersistence();
    await lost.close();
    expect(handle).not.toBeNull();

    const resumed = await client.resumeSession(handle!, config);
    try {
      const events = await collectSessionTurnEvents(resumed, "Reply with exactly: OK");

      expect(events.at(-1)).toMatchObject({ type: "turn_completed" });
      const replacementId = resumed.describePersistence()?.sessionId;
      expect(replacementId).toEqual(expect.stringMatching(/\S/));
      expect(replacementId).not.toBe(handle!.sessionId);
    } finally {
      await resumed.close().catch(() => undefined);
    }
  }, 120_000);
});
