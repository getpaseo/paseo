import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import type { Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { expectComposerVisible } from "../support/helpers/composer";
import { scrollChatAwayFromBottom } from "../support/helpers/agent-bottom-anchor";
import { openAgentChat, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test.use({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      providers: Object.fromEntries(
        [
          "claude",
          "codex",
          "copilot",
          "opencode",
          "pi",
          "omp",
          "antigravity",
          "hoplite",
          "muse",
        ].map((id) => [id, { enabled: false }]),
      ),
    },
  },
});

interface ClosingFenceFrameSample {
  text: string;
  codeBlockHeights: number[];
  codeBlockTexts: string[];
  messageHeights: number[];
  partialFenceLines: string[];
}

interface ClosingFenceFrameReport {
  finished: boolean;
  samples: ClosingFenceFrameSample[];
}

async function sampleClosingFenceFrames(page: Page): Promise<ClosingFenceFrameReport> {
  return await page.evaluate(async () => {
    const samples: ClosingFenceFrameSample[] = [];
    let finished = false;

    await new Promise<void>((resolve) => {
      const tick = () => {
        const messages = Array.from(
          document.querySelectorAll<HTMLElement>('[data-testid="assistant-message"]'),
        );
        const text = messages.map((message) => message.textContent ?? "").join("");
        const sample: ClosingFenceFrameSample = {
          text,
          codeBlockHeights: [],
          codeBlockTexts: [],
          messageHeights: messages.map((message) =>
            Math.round(message.getBoundingClientRect().height),
          ),
          partialFenceLines: [],
        };

        for (const message of messages) {
          for (const block of message.querySelectorAll<HTMLElement>(
            'pre, [data-paseo-markdown-tag="pre"]',
          )) {
            const code = block.querySelector<HTMLElement>('code, [data-paseo-markdown-tag="code"]');
            const codeText = code?.textContent ?? block.textContent ?? "";
            sample.codeBlockTexts.push(codeText.trimEnd());
            // Opening fence prefixes render as prose; closing artifacts live inside code blocks.
            for (const line of codeText.split(/\r?\n/)) {
              if (/^\s*`{1,2}\s*$/.test(line)) sample.partialFenceLines.push(line);
            }
            sample.codeBlockHeights.push(Math.round(block.getBoundingClientRect().height));
          }
        }

        samples.push(sample);

        finished = text.includes("Both blocks are closed.");
        if (finished) {
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    return { finished, samples };
  });
}

const FIRST_PAUSE_TEXT = "Here is the first snippet:const answer = 42;\nconsole.log(answer);";
const SECOND_PAUSE_TEXT = `${FIRST_PAUSE_TEXT}And a second one:echo done`;

function closingFencePauseSamples(
  samples: readonly ClosingFenceFrameSample[],
  pauseText: string,
): ClosingFenceFrameSample[] {
  return samples.filter((sample) => sample.text === pauseText);
}

function expectStableGeometry(
  samples: readonly ClosingFenceFrameSample[],
  expectedCodeBlockTexts: readonly string[],
): void {
  expect(samples.length, "the paused text state should be sampled").toBeGreaterThan(0);
  expect(
    samples.every(
      (sample) => JSON.stringify(sample.codeBlockTexts) === JSON.stringify(expectedCodeBlockTexts),
    ),
    "the sampled code should contain only the authored lines",
  ).toBe(true);
  const geometries = new Set(
    samples.map((sample) => JSON.stringify([sample.messageHeights, sample.codeBlockHeights])),
  );
  expect(
    geometries.size,
    "message and code block geometry should stay fixed during the pause",
  ).toBe(1);
}

/**
 * A closing fence that is still being typed must not be painted as code.
 *
 * The mock reply closes each code block in two arrivals: one backtick, a pause,
 * then the other two. Painted, that first backtick is a line of code that
 * vanishes when the fence completes, so the block grows and shrinks and every
 * row below it moves twice. Each pause is sampled and its text geometry checked.
 */
test("does not paint a closing fence while it is still being typed", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "closing-fence-",
    title: "Closing fence",
    model: "e2e-fast-stream",
  });
  try {
    await openAgentChat(page, agent);
    await expectComposerVisible(page);
    const reportPromise = sampleClosingFenceFrames(page);
    await agent.client.sendAgentMessage(
      agent.agentId,
      "Stream a code block with a split closing fence.",
    );
    const report = await reportPromise;

    await testInfo.attach("closing-fence-frames", {
      body: JSON.stringify(report, null, 2),
      contentType: "application/json",
    });
    expect(report.finished, "the reply should finish streaming").toBe(true);
    expect(
      report.samples.flatMap((sample) => sample.partialFenceLines),
      "no frame, including transitions outside the pause windows, may show a partial fence inside code",
    ).toEqual([]);
    const firstPauseSamples = closingFencePauseSamples(report.samples, FIRST_PAUSE_TEXT);
    const secondPauseSamples = closingFencePauseSamples(report.samples, SECOND_PAUSE_TEXT);
    expectStableGeometry(firstPauseSamples, ["const answer = 42;\nconsole.log(answer);"]);
    expectStableGeometry(secondPauseSamples, [
      "const answer = 42;\nconsole.log(answer);",
      "echo done",
    ]);
    expect(secondPauseSamples[0]?.codeBlockHeights[0]).toBe(
      firstPauseSamples[0]?.codeBlockHeights[0],
    );
  } finally {
    await agent.cleanup();
  }
});

test("shows the complete reasoning after a streamed turn finishes", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ toolCallDetailLevel: "detailed", autoExpandReasoning: true }),
    );
  });
  const reasoning =
    "Need to find the scroll container, the layout effect that watches for new messages, and any gesture handler that might fight with programmatic scrolling. Probably a ref on the FlatList plus a near-bottom threshold.";
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "finished-reasoning-",
    title: "Finished reasoning",
    model: "ten-second-stream",
  });
  const historyClient = await connectDaemonClient<
    Pick<DaemonClient, "connect" | "close" | "fetchAgentTimeline">
  >({ clientIdPrefix: "finished-reasoning-history" });
  try {
    await openAgentChat(page, agent);
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(
      agent.agentId,
      "Stream briefly to check finished reasoning.",
    );
    await agent.client.waitForFinish(agent.agentId, 30_000);
    const history = await historyClient.fetchAgentTimeline(agent.agentId, { limit: 500 });
    const thoughts = history.entries
      .map((entry) => entry.item)
      .filter((item) => item.type === "reasoning");
    await testInfo.attach("canonical-reasoning", {
      body: JSON.stringify(thoughts, null, 2),
      contentType: "application/json",
    });
    expect(thoughts[0]?.text).toBe(reasoning);
    const expectedCounts = new Map<string, number>();
    for (const thought of thoughts)
      expectedCounts.set(thought.text, (expectedCounts.get(thought.text) ?? 0) + 1);
    const rendered = page.getByText(reasoning, { exact: true });
    for (const [text, count] of expectedCounts)
      await expect(page.getByText(text, { exact: true })).toHaveCount(count);
    await expect(rendered.first()).toBeVisible();
    await testInfo.attach("finished-reasoning", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    await page.reload();
    for (const [text, count] of expectedCounts)
      await expect(page.getByText(text, { exact: true })).toHaveCount(count);
    await expect(rendered.first()).toBeVisible();
  } catch (error) {
    await testInfo.attach("reasoning-before-cleanup", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    throw error;
  } finally {
    await historyClient.close();
    await agent.cleanup();
  }
});

test("manually expands complete reasoning after leaving output following", async ({
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ chatDisplay: "full", autoExpandReasoning: false }),
    );
  });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "manual-finished-reasoning-",
    title: "Manual finished reasoning",
    model: "ten-second-stream",
  });
  const historyClient = await connectDaemonClient<
    Pick<DaemonClient, "connect" | "close" | "fetchAgentTimeline">
  >({ clientIdPrefix: "manual-finished-reasoning-history" });
  try {
    await openAgentChat(page, agent);
    await expectComposerVisible(page);
    await agent.client.sendAgentMessage(
      agent.agentId,
      "Stream briefly to check finished reasoning.",
    );
    const finished = await agent.client.waitForFinish(agent.agentId, 30_000);
    expect(finished.status).toBe("idle");
    await testInfo.attach("manual-completed-turn", {
      body: JSON.stringify(finished),
      contentType: "application/json",
    });
    const history = await historyClient.fetchAgentTimeline(agent.agentId, { limit: 500 });
    const thoughts = history.entries
      .map((entry) => entry.item)
      .filter((item) => item.type === "reasoning");
    expect(thoughts.length).toBeGreaterThan(0);
    expect(thoughts.every((thought) => thought.text.length > 0)).toBe(true);
    const expectedCounts = new Map<string, number>();
    for (const thought of thoughts)
      expectedCounts.set(thought.text, (expectedCounts.get(thought.text) ?? 0) + 1);
    await testInfo.attach("manual-canonical-reasoning", {
      body: JSON.stringify(thoughts, null, 2),
      contentType: "application/json",
    });
    const pointerCapture = await page.evaluateHandle(() => {
      const events: {
        type: string;
        timestamp: number;
        tag: string;
        label: string;
        scrollTop: number | null;
      }[] = [];
      const observe = (event: Event) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) return;
        const scroll = document.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]');
        events.push({
          type: event.type,
          timestamp: event.timeStamp,
          tag: target.tagName,
          label: target.textContent?.slice(0, 80) ?? "",
          scrollTop: scroll?.scrollTop ?? null,
        });
      };
      for (const type of ["pointerdown", "pointerup", "wheel"])
        document.addEventListener(type, observe, true);
      return {
        events,
        stop: () => {
          for (const type of ["pointerdown", "pointerup", "wheel"])
            document.removeEventListener(type, observe, true);
        },
      };
    });
    const badges = page.getByTestId("tool-call-badge").filter({ hasText: "Thinking" });
    await expect(badges).toHaveCount(thoughts.length);
    // Locator scrolling alone leaves output-following armed, so pointer-down can
    // snap the feed to its tail before pointer-up reaches the Thinking control.
    await scrollChatAwayFromBottom(page, { deltaY: -600, minDistanceFromBottom: 100 });
    for (let index = 0; index < thoughts.length; index++) {
      await badges
        .nth(index)
        .getByRole("button", { name: "Thinking", exact: true })
        .first()
        .click();
      await expect(
        badges.nth(index).getByText(thoughts[index].text, { exact: true }),
      ).toBeVisible();
    }
    for (const [text, count] of expectedCounts)
      await expect(page.getByText(text, { exact: true })).toHaveCount(count);
    const first = badges.first();
    await first.getByRole("button", { name: "Thinking", exact: true }).first().click();
    await expect(first.getByText(thoughts[0].text, { exact: true })).not.toBeVisible();
    await first.getByRole("button", { name: "Thinking", exact: true }).first().click();
    await expect(first.getByText(thoughts[0].text, { exact: true })).toBeVisible();
    for (const [text, count] of expectedCounts)
      await expect(page.getByText(text, { exact: true })).toHaveCount(count);
    await testInfo.attach("manual-expanded-reasoning", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    const pointerEvents = await pointerCapture.evaluate(({ events, stop }) => {
      stop();
      return events;
    });
    await pointerCapture.dispose();
    await testInfo.attach("manual-pointer-events", {
      body: JSON.stringify(pointerEvents, null, 2),
      contentType: "application/json",
    });
    await page.reload();
    await expect(badges).toHaveCount(thoughts.length);
    await scrollChatAwayFromBottom(page, { deltaY: -600, minDistanceFromBottom: 100 });
    for (let index = 0; index < thoughts.length; index++) {
      await badges
        .nth(index)
        .getByRole("button", { name: "Thinking", exact: true })
        .first()
        .click();
      await expect(
        badges.nth(index).getByText(thoughts[index].text, { exact: true }),
      ).toBeVisible();
    }
    for (const [text, count] of expectedCounts)
      await expect(page.getByText(text, { exact: true })).toHaveCount(count);
  } catch (error) {
    await testInfo.attach("manual-before-cleanup", {
      body: await page.screenshot(),
      contentType: "image/png",
    });
    throw error;
  } finally {
    await historyClient.close();
    await agent.cleanup();
  }
});
