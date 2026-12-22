import { writeFile } from "node:fs/promises";
import type { Browser, CDPSession, Page } from "@playwright/test";
import { test, expect } from "../support/fixtures";
import { openAgentRoute } from "../support/helpers/mock-agent";
import {
  readReactCommits,
  readReactRenders,
  recordReactRenders,
  resetReactRenders,
} from "../support/helpers/react-renders";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { decodeWsTextFrame } from "../support/helpers/ws-frames";

/*
 * What the app costs per agent update while agents the user is not looking at work.
 *
 * One workspace is open on one idle agent. Other workspaces hold idle agents. During the load
 * window some of those agents run mock turns back to back. Like a working agent, they send
 * `agent_update` messages that mostly change only `lastUsage` and `updatedAt`. The spec samples renderer CPU,
 * main-thread task time, React commits and component renders over the window and divides by
 * the `agent_update` messages the page received.
 *
 *   PASEO_AGENT_UPDATE_PERF_E2E=1          run the spec
 *   PASEO_AGENT_UPDATE_WORKSPACES=20       background workspaces
 *   PASEO_AGENT_UPDATE_AGENTS=20           idle agents per background workspace
 *   PASEO_AGENT_UPDATE_RUNNING=10          agents running a turn during the load window
 *   PASEO_AGENT_UPDATE_WINDOW_MS=20000     length of the idle and load windows
 *   PASEO_AGENT_UPDATE_RUNS=3              load windows to sample
 *   PASEO_AGENT_UPDATE_OUT=<file>          write the samples as JSON
 *   PASEO_AGENT_UPDATE_CPU_PROFILE=<file>  write a CPU profile of the first load window
 */

const RUN = process.env.PASEO_AGENT_UPDATE_PERF_E2E === "1";
const WORKSPACES = Number(process.env.PASEO_AGENT_UPDATE_WORKSPACES ?? 20);
const AGENTS_PER_WORKSPACE = Number(process.env.PASEO_AGENT_UPDATE_AGENTS ?? 20);
const RUNNING = Number(process.env.PASEO_AGENT_UPDATE_RUNNING ?? 10);
const WINDOW_MS = Number(process.env.PASEO_AGENT_UPDATE_WINDOW_MS ?? 20_000);
const RUNS = Number(process.env.PASEO_AGENT_UPDATE_RUNS ?? 3);
const OUT = process.env.PASEO_AGENT_UPDATE_OUT;
const CPU_PROFILE = process.env.PASEO_AGENT_UPDATE_CPU_PROFILE;
// Emits a usage update about every 1.5 s, like a working Claude agent.
const RUNNING_MODEL = "ten-second-stream";

interface WindowSample {
  agentUpdates: number;
  rendererCpuMs: number;
  taskMs: number;
  scriptMs: number;
  reactCommits: number;
  taskMsPerUpdate: number;
  rendererCpuMsPerUpdate: number;
  commitsPerUpdate: number;
  changeSets: Record<string, number>;
  topRenders: Array<[string, number]>;
}

const describe = RUN ? test.describe : test.describe.skip;

describe("Agent update cost", () => {
  const background: Array<{ workspace: SeededWorkspace; agentIds: string[] }> = [];
  let open: SeededWorkspace;
  let openAgentId: string;

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    open = await seedWorkspace({ repoPrefix: "update-cost-open-", title: "Open" });
    openAgentId = await createIdleAgent(open, "Open agent");
    for (let index = 0; index < WORKSPACES; index += 1) {
      const workspace = await seedWorkspace({
        repoPrefix: `update-cost-${index}-`,
        title: `Background ${index + 1}`,
      });
      const agentIds = await Promise.all(
        Array.from({ length: AGENTS_PER_WORKSPACE }, (_, agentIndex) =>
          createIdleAgent(workspace, `Agent ${index + 1}.${agentIndex + 1}`),
        ),
      );
      background.push({ workspace, agentIds });
    }
  });

  test.afterAll(async () => {
    for (const { workspace } of background) await workspace.cleanup();
    await open?.cleanup();
  });

  test("renderer work per agent update", async ({ page, browser }) => {
    test.setTimeout(WINDOW_MS * (RUNS + 1) * 4 + 300_000);
    await recordReactRenders(page);
    const traffic = countAgentUpdates(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await openAgentRoute(page, { workspaceId: open.workspaceId, agentId: openAgentId });
    await expect(
      page.getByTestId(`workspace-tab-agent_${openAgentId}`).filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(`Background ${WORKSPACES}`, { exact: true }).first()).toBeVisible({
      timeout: 60_000,
    });
    await page.waitForTimeout(5_000);

    const meter = await openMeter(page, browser);
    try {
      const idle = await meter.sample(traffic, () => page.waitForTimeout(WINDOW_MS));
      const loads: WindowSample[] = [];
      for (let run = 0; run < RUNS; run += 1) {
        const running = pickRunning(background, run);
        const work = keepWorking(running);
        // Let the turns start so the window measures steady work, not the start burst.
        await page.waitForTimeout(3_000);
        const profile = CPU_PROFILE && run === 0 ? CPU_PROFILE : null;
        loads.push(await meter.sample(traffic, () => page.waitForTimeout(WINDOW_MS), profile));
        await work.stop();
        await page.waitForTimeout(3_000);
      }
      const result = {
        config: {
          workspaces: WORKSPACES,
          agentsPerWorkspace: AGENTS_PER_WORKSPACE,
          running: RUNNING,
          windowMs: WINDOW_MS,
        },
        idle,
        loads,
        median: {
          taskMsPerUpdate: median(loads.map((load) => load.taskMsPerUpdate)),
          rendererCpuMsPerUpdate: median(loads.map((load) => load.rendererCpuMsPerUpdate)),
          commitsPerUpdate: median(loads.map((load) => load.commitsPerUpdate)),
          agentUpdatesPerSecond: median(
            loads.map((load) => load.agentUpdates / (WINDOW_MS / 1000)),
          ),
        },
      };
      console.log(`[agent-update-cost] ${JSON.stringify(result, null, 2)}`);
      if (OUT) await writeFile(OUT, JSON.stringify(result, null, 2));
      expect(loads.every((load) => load.agentUpdates > 0)).toBe(true);
    } finally {
      await meter.close();
    }
  });
});

async function createIdleAgent(workspace: SeededWorkspace, title: string): Promise<string> {
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title,
    modeId: "load-test",
    model: RUNNING_MODEL,
  });
  return agent.id;
}

/** Spreads the running agents over the workspaces, a different agent each run. */
function pickRunning(
  background: ReadonlyArray<{ workspace: SeededWorkspace; agentIds: string[] }>,
  run: number,
): Array<{ workspace: SeededWorkspace; agentId: string }> {
  return Array.from({ length: RUNNING }, (_, index) => {
    const entry = background[index % background.length];
    const agentId =
      entry.agentIds[(run + Math.floor(index / background.length)) % entry.agentIds.length];
    return { workspace: entry.workspace, agentId };
  });
}

/** Starts a turn on each agent and another one whenever it finishes, until stopped. */
function keepWorking(running: ReadonlyArray<{ workspace: SeededWorkspace; agentId: string }>) {
  const state = { stopped: false };
  const loops = running.map(async ({ workspace, agentId }) => {
    while (!state.stopped) {
      await workspace.client.sendAgentMessage(agentId, "work");
      await workspace.client.waitForFinish(agentId, 60_000);
    }
  });
  return {
    async stop() {
      state.stopped = true;
      await Promise.all(
        running.map(({ workspace, agentId }) => workspace.client.cancelAgent(agentId)),
      );
      await Promise.allSettled(loops);
    },
  };
}

interface AgentUpdateTraffic {
  read(): number;
  /** How often each set of changed agent fields arrived, since the last call. */
  takeChangeSets(): Record<string, number>;
}

/** Counts the `agent_update` messages the page receives and which agent fields each changed. */
function countAgentUpdates(page: Page): AgentUpdateTraffic {
  let count = 0;
  let changeSets: Record<string, number> = {};
  const previous = new Map<string, Record<string, unknown>>();
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      const text = decodeWsTextFrame(payload);
      if (text === null || !text.includes('"type":"agent_update"')) return;
      const frame = JSON.parse(text) as {
        message?: { type?: string; payload?: { kind?: string; agent?: Record<string, unknown> } };
      };
      if (frame.message?.type !== "agent_update") return;
      count += 1;
      const agent = frame.message.payload?.agent;
      if (frame.message.payload?.kind !== "upsert" || !agent) return;
      const id = String(agent.id);
      const prior = previous.get(id);
      previous.set(id, agent);
      const changed = prior
        ? Object.keys({ ...prior, ...agent })
            .filter((key) => JSON.stringify(prior[key]) !== JSON.stringify(agent[key]))
            .sort()
            .join(",") || "<nothing>"
        : "<first>";
      changeSets[changed] = (changeSets[changed] ?? 0) + 1;
    });
  });
  return {
    read: () => count,
    takeChangeSets: () => {
      const taken = changeSets;
      changeSets = {};
      return taken;
    },
  };
}

async function openMeter(page: Page, browser: Browser) {
  const pageSession: CDPSession = await page.context().newCDPSession(page);
  const browserSession: CDPSession = await browser.newBrowserCDPSession();
  await pageSession.send("Performance.enable");

  const readMetrics = async () => {
    const { metrics } = await pageSession.send("Performance.getMetrics");
    const value = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0;
    const { processInfo } = await browserSession.send("SystemInfo.getProcessInfo");
    const rendererCpu = processInfo
      .filter((process) => process.type === "renderer")
      .reduce((total, process) => total + process.cpuTime, 0);
    return { task: value("TaskDuration"), script: value("ScriptDuration"), rendererCpu };
  };

  return {
    async sample(
      traffic: AgentUpdateTraffic,
      during: () => Promise<void>,
      profilePath: string | null = null,
    ) {
      await resetReactRenders(page);
      traffic.takeChangeSets();
      const updatesBefore = traffic.read();
      if (profilePath) {
        await pageSession.send("Profiler.enable");
        await pageSession.send("Profiler.start");
      }
      const before = await readMetrics();
      await during();
      const after = await readMetrics();
      if (profilePath) {
        const { profile } = await pageSession.send("Profiler.stop");
        await writeFile(profilePath, JSON.stringify(profile));
      }
      const renders = await readReactRenders(page);
      const agentUpdates = traffic.read() - updatesBefore;
      const reactCommits = await readReactCommits(page);
      const taskMs = (after.task - before.task) * 1000;
      const rendererCpuMs = (after.rendererCpu - before.rendererCpu) * 1000;
      const perUpdate = (value: number) => (agentUpdates > 0 ? value / agentUpdates : 0);
      return {
        agentUpdates,
        rendererCpuMs: Math.round(rendererCpuMs),
        taskMs: Math.round(taskMs),
        scriptMs: Math.round((after.script - before.script) * 1000),
        reactCommits,
        taskMsPerUpdate: round(perUpdate(taskMs)),
        rendererCpuMsPerUpdate: round(perUpdate(rendererCpuMs)),
        commitsPerUpdate: round(perUpdate(reactCommits)),
        changeSets: traffic.takeChangeSets(),
        topRenders: Object.entries(renders)
          .sort((left, right) => right[1] - left[1])
          .slice(0, 40),
      } satisfies WindowSample;
    },
    async close() {
      await pageSession.detach().catch(() => undefined);
      await browserSession.detach().catch(() => undefined);
    },
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
