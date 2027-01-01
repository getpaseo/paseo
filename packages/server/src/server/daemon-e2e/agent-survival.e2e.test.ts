import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { CrashableHost, type HostedAgent } from "../test-utils/crashable-host.js";

/** What a scripted CLI does with a prompt; see `test-utils/scripted-cli/steps.mjs`. */
type Step =
  | ["say", string]
  | ["wait", string]
  | ["ask", string]
  | ["tool", string, string]
  | ["terminal", string]
  | ["background", string, string];

/** One agent's part in the crash that all of them go through together. */
interface Scenario {
  title: string;
  begin(agent: HostedAgent): Promise<void>;
  /** Happens while no daemon runs. */
  meanwhile?(agent: HostedAgent): Promise<void>;
  verify(agent: HostedAgent): Promise<void>;
}

const eventually = (check: () => Promise<void>) =>
  vi.waitFor(check, { timeout: 60_000, interval: 50 });
const script = (...steps: Step[]) => JSON.stringify(steps);

const BEFORE_RELEASE = [
  "prompt",
  "earlier turn",
  "prompt",
  "before the crash",
  "tool completed",
  "without a daemon",
];

const SCENARIOS: Scenario[] = [
  {
    title: "goes on with its turn, and the next daemon shows all of it once",
    async begin(agent) {
      await agent.prompt(script(["say", "earlier turn"]));
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      await agent.prompt(
        script(
          ["say", "before the crash"],
          ["tool", "build", "built"],
          ["say", "without a daemon"],
          ["wait", "restarted"],
          ["say", "after the crash"],
        ),
      );
      await eventually(async () => expect(await agent.timeline()).toContain("tool running"));
    },
    meanwhile: (agent) => agent.release("built"),
    async verify(agent) {
      await eventually(async () => expect(await agent.timeline()).toEqual(BEFORE_RELEASE));
      expect(await agent.status()).toBe("running");
      await agent.release("restarted");
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      expect(await agent.timeline()).toEqual([...BEFORE_RELEASE, "after the crash"]);

      await agent.prompt(script(["say", "next turn"]));
      await eventually(async () => expect(await agent.timeline()).toContain("next turn"));
      const processes = await agent.promptedProcesses();
      expect(processes).toHaveLength(3);
      expect(new Set(processes).size).toBe(1);
    },
  },
  {
    title: "still waits for the permission it asked for",
    async begin(agent) {
      await agent.prompt(script(["ask", "deploy"]));
      await eventually(async () => expect(await agent.pendingPermissions()).toHaveLength(1));
    },
    async verify(agent) {
      await eventually(async () => expect(await agent.pendingPermissions()).toHaveLength(1));
      const [request] = await agent.pendingPermissions();
      await agent.allow(request!);
      await eventually(async () => expect(await agent.timeline()).toContain("allowed"));
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      expect(await agent.promptedProcesses()).toHaveLength(1);
    },
  },
  {
    title: "can be told to stop",
    async begin(agent) {
      await agent.prompt(script(["say", "working"], ["wait", "never"]));
      await eventually(async () => expect(await agent.timeline()).toContain("working"));
    },
    async verify(agent) {
      await eventually(async () => expect(await agent.status()).toBe("running"));
      await agent.cancel();
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      await agent.prompt(script(["say", "next turn"]));
      await eventually(async () => expect(await agent.timeline()).toContain("next turn"));
      expect(await agent.promptedProcesses()).toHaveLength(2);
    },
  },
];

/** ACP agents can have Paseo run their commands. */
const PASEO_COMMAND: Scenario = {
  title: "gets the whole output of a command that Paseo ran for it",
  async begin(agent) {
    const command = "echo began; touch began; until [ -e built ]; do sleep 0.05; done; echo built";
    await agent.prompt(script(["terminal", command]));
    await eventually(async () => expect(await agent.files()).toContain("began"));
  },
  meanwhile: (agent) => agent.release("built"),
  async verify(agent) {
    await eventually(async () => expect(await agent.status()).toBe("idle"));
    expect(await agent.timeline()).toEqual(["prompt", "began", "built", "exit 0"]);
  },
};

/** Plugin providers can keep a turn open for tools that outlast the prompt. */
const BACKGROUND_TOOL: Scenario = {
  title: "finishes the turn whose prompts were already answered",
  async begin(agent) {
    await agent.prompt(script(["say", "earlier turn"]));
    await eventually(async () => expect(await agent.status()).toBe("idle"));
    await agent.prompt(script(["say", "starting"], ["background", "build", "built"]));
    await eventually(async () => expect(await agent.timeline()).toContain("tool running"));
    await agent.steer(script(["say", "steered"]));
    await eventually(async () => expect(await agent.timeline()).toContain("steered"));
    expect(await agent.status()).toBe("running");
  },
  async verify(agent) {
    await eventually(async () => expect(await agent.status()).toBe("running"));
    const before = ["prompt", "earlier turn", "prompt", "starting"];
    expect(await agent.timeline()).toEqual([...before, "tool running", "prompt", "steered"]);
    await agent.release("built");
    await eventually(async () => expect(await agent.status()).toBe("idle"));
    expect(await agent.timeline()).toEqual([
      ...before,
      "tool completed",
      "prompt",
      "steered",
      "background done",
    ]);
    expect(new Set(await agent.promptedProcesses()).size).toBe(1);
  },
};

const PROVIDERS = [
  { provider: "claude", modeId: "default", scenarios: SCENARIOS },
  { provider: "codex", modeId: "auto", scenarios: SCENARIOS },
  {
    provider: "scripted-acp",
    modeId: undefined,
    scenarios: [...SCENARIOS, PASEO_COMMAND],
  },
  {
    provider: "scripted-plugin",
    modeId: undefined,
    scenarios: [...SCENARIOS, BACKGROUND_TOOL],
  },
];

const CASES = PROVIDERS.flatMap(({ provider, modeId, scenarios }) =>
  scenarios.map((scenario) => ({
    provider,
    modeId,
    scenario,
    name: `a ${provider} agent ${scenario.title}`,
  })),
);

describe.runIf(process.platform !== "win32")("after a daemon crash", () => {
  let host: CrashableHost;
  const agents = new Map<string, HostedAgent>();

  beforeAll(async () => {
    host = await CrashableHost.start();
    await Promise.all(
      CASES.map(async ({ provider, modeId, scenario, name }) => {
        const agent = await host.createAgent({ provider, modeId });
        agents.set(name, agent);
        await scenario.begin(agent);
      }),
    );
    await host.crash();
    await Promise.all(CASES.map(({ scenario, name }) => scenario.meanwhile?.(agents.get(name)!)));
    await host.startDaemon();
  }, 240_000);

  afterAll(async () => {
    await host?.stop();
  }, 60_000);

  test.for(CASES)("$name", { timeout: 120_000 }, async ({ scenario, name }) => {
    await scenario.verify(agents.get(name)!);
  });
});

test.runIf(process.platform !== "win32")(
  "keeps the acknowledged agent update when killed before the next update commits",
  { timeout: 120_000 },
  async () => {
    const pendingTitle = "Uncommitted title";
    const host = await CrashableHost.start({ crashBeforeTitleCommit: pendingTitle });
    try {
      const agent = await host.createAgent({ provider: "scripted-acp" });
      await agent.prompt(script(["say", "finished"]));
      await eventually(async () => {
        expect(await agent.status()).toBe("idle");
        expect(await agent.timeline()).toEqual(["prompt", "finished"]);
      });
      await host.client.updateAgent(agent.id, { name: "Acknowledged title" });

      const exited = host.waitForExit();
      const update = host.client.updateAgent(agent.id, { name: pendingTitle });
      const [signal, outcome] = await Promise.all([
        exited,
        update.then(
          () => "acknowledged",
          () => "disconnected",
        ),
      ]);
      expect(signal).toBe("SIGKILL");
      expect(outcome).toBe("disconnected");

      await host.startDaemon();
      const { entries } = await host.client.fetchAgents();
      expect(entries.map(({ agent: listed }) => listed.id)).toEqual([agent.id]);
      const recovered = (await host.client.fetchAgent(agent.id))?.agent;
      expect(recovered).toMatchObject({
        id: agent.id,
        title: "Acknowledged title",
        status: "idle",
      });
      expect(await agent.timeline()).toEqual(["prompt", "finished"]);
      expect(await agent.promptedProcesses()).toHaveLength(1);
    } finally {
      await host.stop();
    }
  },
);
