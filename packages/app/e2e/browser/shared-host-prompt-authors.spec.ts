import { test } from "../support/fixtures";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  expectPromptAuthors,
  holdAccountList,
  joinSharedChat,
  reloadSharedChat,
  startSharedHost,
  waitForSavedPrompt,
} from "../support/helpers/shared-host-chat";

// Only Ana writes in these chats. Her name is drawn because the host has a second person on it, so
// it depends on the host's account list and not on the prompts.
test.describe("Prompt authors on a shared host", () => {
  test.describe.configure({ timeout: 120_000 });

  test("stay on screen while a reconnected host has not sent its accounts", async ({ page }) => {
    const host = await startSharedHost("authors-reconnect", "Ana");
    try {
      const gate = await installDaemonWebSocketGate(page, { port: host.daemon.port });
      await host.owner.prompt(host.agent.agentId, "First from Ana");

      await test.step("a teammate sees who wrote the prompt", async () => {
        await joinSharedChat(page, host, "Ben");
        await expectPromptAuthors(page, [{ text: "First from Ana", author: "Ana" }]);
      });

      await test.step("the connection drops while Ana keeps working", async () => {
        await gate.drop();
        await gate.waitForBlockedConnection();
        await host.owner.prompt(host.agent.agentId, "Second from Ana");
        await host.owner.setOwnName("Ana Reed");
        await expectPromptAuthors(page, [{ text: "First from Ana", author: "Ana" }]);
      });

      await test.step("the chat catches up before the account list arrives", async () => {
        const accountList = holdAccountList(gate);
        gate.restore();
        await accountList.waitForHeldRequest();
        await expectPromptAuthors(page, [
          { text: "First from Ana", author: "Ana" },
          { text: "Second from Ana", author: "Ana" },
        ]);
        accountList.remove();
        accountList.release();
      });

      await test.step("the list arrives with the name she took meanwhile", async () => {
        await expectPromptAuthors(page, [
          { text: "First from Ana", author: "Ana Reed" },
          { text: "Second from Ana", author: "Ana Reed" },
        ]);
      });
    } finally {
      await host.close();
    }
  });

  test("come back with the chat after a page reload", async ({ page }) => {
    const host = await startSharedHost("authors-reload", "Ana");
    try {
      const gate = await installDaemonWebSocketGate(page, { port: host.daemon.port });
      const prompts = [
        { text: "First from Ana", author: "Ana" },
        { text: "Second from Ana", author: "Ana" },
      ];
      await host.owner.prompt(host.agent.agentId, prompts[0].text);

      await test.step("a teammate watches Ana write", async () => {
        await joinSharedChat(page, host, "Ben");
        await expectPromptAuthors(page, prompts.slice(0, 1));
        await host.owner.prompt(host.agent.agentId, prompts[1].text);
        await expectPromptAuthors(page, prompts);
        await waitForSavedPrompt(page, host, prompts[1].text);
      });

      await test.step("the saved chat names her before the host answers", async () => {
        const accountList = holdAccountList(gate);
        await reloadSharedChat(page);
        await accountList.waitForHeldRequest();
        await expectPromptAuthors(page, prompts);
      });
    } finally {
      await host.close();
    }
  });
});
