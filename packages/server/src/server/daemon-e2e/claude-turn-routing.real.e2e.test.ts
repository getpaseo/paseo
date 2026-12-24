import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { findExecutable } from "../../executable-resolution/executable-resolution.js";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { ClaudeAgentClient } from "../agent/providers/claude/agent.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { getRealProviderConfig } from "./real-provider-test-config.js";

type TimelineItem = Awaited<
  ReturnType<DaemonClient["fetchAgentTimeline"]>
>["entries"][number]["item"];

interface Turn {
  prompt?: string;
  text: string;
  askedPermission: boolean;
  started: boolean;
  end?: "turn_completed" | "turn_failed" | "turn_canceled";
}

const NOT_DELIVERED = /run was canceled before its turn started; its prompt was not delivered/i;

async function until<T>(label: string, read: () => T | Promise<T>, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function isCompletedCompaction(item: TimelineItem): boolean {
  return item.type === "compaction" && item.status === "completed";
}

/** How a send ended: "delivered", or the reason it was refused. */
async function outcome(send: Promise<void>): Promise<string> {
  return await send.then(
    () => "delivered",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

/** Real Claude Code behind a wrapper that can hold it at the door, as a slow machine does. */
function installClaude(dir: string, claudePath: string) {
  const command = path.join(dir, "claude.sh");
  const hold = path.join(dir, "hold");
  const held = path.join(dir, "held");
  writeFileSync(
    command,
    [
      "#!/bin/sh",
      'case "$*" in *stream-json*)',
      `  if [ -e "${hold}" ]; then touch "${held}"; while [ -e "${hold}" ]; do sleep 0.05; done; fi;;`,
      "esac",
      `exec "${claudePath}" "$@"`,
    ].join("\n"),
  );
  chmodSync(command, 0o755);
  return {
    command,
    holdStartup: () => writeFileSync(hold, ""),
    startupHeld: () => until("Claude to begin starting", () => existsSync(held)),
    releaseStartup: () => rmSync(hold, { force: true }),
  };
}

class Chat {
  private readonly turnsById = new Map<string, Turn>();

  constructor(
    readonly client: DaemonClient,
    readonly daemon: TestPaseoDaemon,
    readonly claude: ReturnType<typeof installClaude>,
    readonly cwd: string,
    readonly agentId: string,
  ) {
    this.manager.subscribe(
      (event) => {
        if (event.type === "agent_stream") this.record(event.event);
      },
      { agentId },
    );
  }

  get manager() {
    return this.daemon.daemon.agentManager;
  }

  get turns(): Turn[] {
    return [...this.turnsById.values()];
  }

  send(text: string, options?: Parameters<DaemonClient["sendAgentMessage"]>[2]): Promise<void> {
    return this.client.sendAgentMessage(this.agentId, text, options);
  }

  /** Sends while an earlier send is still waiting, and resolves once the daemon has this one too. */
  async sendBehind(...message: Parameters<Chat["send"]>): Promise<{ sent: Promise<void> }> {
    const sent = this.send(...message);
    // The daemon handles one client's messages in order.
    await this.items();
    return { sent };
  }

  async promptBeingChecked(): Promise<void> {
    await until("the prompt check", () => existsSync(path.join(this.cwd, "checking")));
  }

  allowEverything(): void {
    this.manager.subscribe((event) => {
      if (event.type !== "agent_stream" || event.event.type !== "permission_requested") return;
      void this.client.respondToPermission(this.agentId, event.event.request.id, {
        behavior: "allow",
      });
    });
  }

  /** Resolves in the same tick as the change, so a caller can race Claude's next frame. */
  async backgroundWork(matches: (items: readonly unknown[]) => boolean): Promise<void> {
    let seen = false;
    const changed = new Promise<void>((resolve) => {
      this.manager.subscribe((event) => {
        if (event.type !== "background_work" || event.agentId !== this.agentId) return;
        seen = seen || matches(event.items);
        if (seen) resolve();
      });
    });
    await Promise.race([changed, until("Claude's background task", () => seen, 60_000)]);
  }

  turnAnswering(prompt: string): Turn | undefined {
    return this.turns.find((turn) => turn.prompt === prompt);
  }

  async items(): Promise<TimelineItem[]> {
    const { entries } = await this.client.fetchAgentTimeline(this.agentId, {
      direction: "tail",
      limit: 200,
    });
    return entries.map((entry) => entry.item);
  }

  async answers(): Promise<string> {
    const items = await this.items();
    return items
      .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []))
      .join("\n");
  }

  async answered(...texts: string[]): Promise<void> {
    await until(`Claude to answer ${texts.join(" and ")}`, async () => {
      const answers = await this.answers();
      return texts.every((text) => answers.includes(text));
    });
  }

  async shows(label: string, matches: (item: TimelineItem) => boolean): Promise<void> {
    await until(label, async () => (await this.items()).some(matches));
  }

  /** The agent is idle, every turn it showed has ended, and nothing went wrong on the way. */
  async settledCleanly(): Promise<void> {
    const finish = await until("Claude to finish", async () => {
      const result = await this.client.waitForFinish(this.agentId, 90_000);
      // allowEverything() is about to answer it.
      return result.status === "permission" ? null : result;
    });
    expect(finish.status, finish.error).toBe("idle");
    expect((await this.items()).filter((item) => item.type === "error")).toEqual([]);
    // A finished background task's row can name a turn Claude never opened. That is no open turn.
    const unfinished = this.turns.filter((turn) => !turn.end && (turn.started || turn.text));
    expect(unfinished).toEqual([]);
    expect(this.turns.filter((turn) => turn.end === "turn_failed")).toEqual([]);
  }

  private record(event: { type: string; turnId?: string; item?: TimelineItem }): void {
    if (!event.turnId) return;
    const turn = this.turnsById.get(event.turnId) ?? {
      text: "",
      askedPermission: false,
      started: false,
    };
    if (event.type === "turn_started") turn.started = true;
    if (event.type === "permission_requested") turn.askedPermission = true;
    if (event.type === "timeline" && event.item?.type === "user_message") {
      turn.prompt = event.item.text;
    }
    if (event.type === "timeline" && event.item?.type === "assistant_message") {
      turn.text += event.item.text;
    }
    if (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    ) {
      turn.end = event.type;
    }
    this.turnsById.set(event.turnId, turn);
  }
}

describe("daemon E2E (real claude) - every message gets its own answer", () => {
  let claudePath: string | null = null;

  beforeAll(async () => {
    claudePath = await findExecutable("claude");
  });

  beforeEach((context) => {
    if (!claudePath) context.skip();
  });

  let cleanups: Array<() => Promise<unknown> | void> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) await cleanup();
    cleanups = [];
  });

  async function openChat(options: { modeId?: string; settings?: object } = {}): Promise<Chat> {
    const cwd = createTempDirSync("daemon-real-claude-turn-routing-", { cleanup: "manual" });
    cleanups.push(() => removeTempDirSync(cwd));
    if (options.settings) {
      mkdirSync(path.join(cwd, ".claude"));
      writeFileSync(path.join(cwd, ".claude/settings.json"), JSON.stringify(options.settings));
    }
    const claude = installClaude(cwd, claudePath!);
    const logger = pino({ level: "silent" });
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        claude: new ClaudeAgentClient({
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [claude.command] } },
        }),
      },
      logger,
    });
    cleanups.push(() => daemon.close());
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    cleanups.push(() => client.close(), claude.releaseStartup);
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const agent = await client.createAgent({
      cwd,
      title: "claude-turn-routing",
      ...getRealProviderConfig("claude"),
      ...(options.modeId ? { modeId: options.modeId } : {}),
    });
    return new Chat(client, daemon, claude, cwd, agent.id);
  }

  /** The next message starts a new Claude process, which stays held until the test releases it. */
  async function openChatWithSlowStartup(): Promise<Chat> {
    const chat = await openChat();
    await chat.send("Reply with exactly: WARM_OK");
    await chat.answered("WARM_OK");
    await chat.settledCleanly();
    await chat.manager.closeAgent(chat.agentId);
    chat.claude.holdStartup();
    return chat;
  }

  describe("while Claude is starting", () => {
    test.each(["queue", "steer"] as const)(
      "a second message sent with %s is answered as well",
      async (activeTurnBehavior) => {
        const chat = await openChatWithSlowStartup();
        const first = chat.send("Reply with exactly: ALPHA");
        await chat.claude.startupHeld();
        const second = await chat.sendBehind("Reply with exactly: BETA", { activeTurnBehavior });
        chat.claude.releaseStartup();
        await Promise.all([first, second.sent]);

        await chat.answered("ALPHA", "BETA");
        await chat.settledCleanly();
      },
      240_000,
    );

    test("another agent's /compact waits its turn", async () => {
      const chat = await openChatWithSlowStartup();
      const sender = await chat.client.createAgent({
        cwd: chat.cwd,
        title: "sender",
        ...getRealProviderConfig("claude"),
      });
      const first = chat.send("Reply with exactly: ALPHA");
      await chat.claude.startupHeld();
      const compact = await chat.sendBehind("/compact", {
        sourceAgentId: sender.id,
        activeTurnBehavior: "steer",
      });
      chat.claude.releaseStartup();
      await Promise.all([first, compact.sent]);

      await chat.answered("ALPHA");
      await chat.shows("a completed compaction", isCompletedCompaction);
      await chat.settledCleanly();
    }, 240_000);

    test("Stop refuses the message at once, and Claude never sees it", async () => {
      const chat = await openChatWithSlowStartup();
      const first = outcome(chat.send("The secret word is ZEBRA. Reply with exactly: ZEBRA"));
      await chat.claude.startupHeld();
      await chat.client.cancelAgent(chat.agentId);
      // Claude is still held, so this did not wait for it.
      expect(await first).toMatch(NOT_DELIVERED);

      chat.claude.releaseStartup();
      await chat.send("Did I tell you a secret word? Reply with exactly YES or NO.");
      await chat.answered("NO");
      await chat.settledCleanly();
      expect(await chat.answers()).not.toContain("ZEBRA");
    }, 240_000);

    test("an interrupting message refuses the first one and is answered", async () => {
      const chat = await openChatWithSlowStartup();
      const first = outcome(chat.send("Reply with exactly: ALPHA"));
      await chat.claude.startupHeld();
      const second = chat.send("Reply with exactly: BETA");
      expect(await first).toMatch(NOT_DELIVERED);

      chat.claude.releaseStartup();
      await second;
      await chat.answered("BETA");
      await chat.settledCleanly();
      expect(await chat.answers()).not.toContain("ALPHA");
    }, 240_000);
  });

  describe("sent just as Claude wakes up on its own", () => {
    const SUM = "What is 1200 + 34? Reply with only the number.";

    async function startBackgroundTask(chat: Chat, whenDone: string): Promise<void> {
      const started = chat.backgroundWork((items) => items.length > 0);
      await chat.send(
        [
          "Call the Bash tool with run_in_background: true and exactly this command:",
          "until [ -e finish ]; do sleep 0.05; done",
          "Then reply with only the output file path the tool gave you and end your turn.",
          `Do not wait for the task. Later, when the task completes, ${whenDone}`,
        ].join("\n"),
      );
      await started;
      await chat.settledCleanly();
    }

    /** Claude starts its own turn within milliseconds of the task ending. */
    async function finishTaskAndSend(chat: Chat, text: string): Promise<void> {
      const taskEnded = chat.backgroundWork((items) => items.length === 0);
      writeFileSync(path.join(chat.cwd, "finish"), "");
      await taskEnded;
      // The app's default would interrupt the wake-up. Queueing lets it finish.
      await chat.send(text, { activeTurnBehavior: "queue" });
    }

    test("a message is answered in its own turn", async () => {
      const chat = await openChat();
      await startBackgroundTask(chat, "reply with exactly: WOKE");
      await finishTaskAndSend(chat, SUM);

      await chat.answered("1234");
      await chat.settledCleanly();
      expect(chat.turnAnswering(SUM)).toMatchObject({ text: "1234", end: "turn_completed" });
      expect(chat.turns).toContainEqual(
        expect.objectContaining({ text: "WOKE", end: "turn_completed" }),
      );
    }, 240_000);

    test("a message is answered when the wake-up needs permission first", async () => {
      const chat = await openChat({ modeId: "default" });
      chat.allowEverything();
      await startBackgroundTask(
        chat,
        "use the Bash tool to run exactly: touch woke. Then reply with exactly: WOKE",
      );
      await finishTaskAndSend(chat, SUM);

      await chat.answered("1234");
      await chat.settledCleanly();
      expect(chat.turnAnswering(SUM)).toMatchObject({
        text: expect.stringContaining("1234"),
        askedPermission: false,
        end: "turn_completed",
      });
      // Claude can read the message right after the tool call, and then answers only that.
      expect(chat.turns).toContainEqual(
        expect.objectContaining({ askedPermission: true, end: "turn_completed" }),
      );
    }, 240_000);
  });

  describe("sent right after Stop", () => {
    // With a slow hook, Stop arrives while Claude is still checking the prompt. Claude then
    // announces the stopped turn late, and reports it as failed.
    const slowPromptCheck = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "touch checking; sleep 2" }] }],
      },
    };

    test.each([
      { when: "as soon as it was sent", settings: undefined },
      { when: "while Claude was checking it", settings: slowPromptCheck },
    ])(
      "a message is answered when the last one was stopped $when",
      async ({ settings }) => {
        const chat = await openChat({ settings });
        await chat.send("Reply with exactly: ALPHA");
        if (settings) await chat.promptBeingChecked();
        await chat.client.cancelAgent(chat.agentId);
        await chat.send("Reply with exactly: BETA");

        await chat.answered("BETA");
        await chat.settledCleanly();
        expect(chat.turns).toEqual([
          expect.objectContaining({ end: "turn_canceled" }),
          expect.objectContaining({ end: "turn_completed" }),
        ]);
        expect(await chat.answers()).not.toContain("ALPHA");
      },
      180_000,
    );
  });

  test("a steer joins the running turn", async () => {
    const chat = await openChat();
    await chat.send(
      "Use the Bash tool in the foreground to run exactly: until [ -e finish ]; do sleep 0.05; done. Then reply with exactly: ALPHA",
    );
    await chat.shows("the command", (item) => item.type === "tool_call");
    await chat.send("Also include the word BETA in your final reply.", {
      activeTurnBehavior: "steer",
    });
    writeFileSync(path.join(chat.cwd, "finish"), "");

    await chat.answered("BETA");
    await chat.settledCleanly();
    expect(chat.turns).toHaveLength(1);
  }, 180_000);
});
