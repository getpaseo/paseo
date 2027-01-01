import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  OPENCODE_V2_COMMAND,
  SCRIPTED_MODEL,
  ScriptedOpenCodeService,
  scriptedCall,
} from "../agent/providers/opencode/test-utils/v2-scripted-server.js";
import { CrashableHost, type HostedAgent } from "../test-utils/crashable-host.js";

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

/** A command that ends once the file `name` exists in the agent's directory. */
function commandUntil(name: string, output: string): string {
  return scriptedCall("shell", {
    command: `while [ ! -e ${name} ]; do sleep 0.05; done; echo ${output}`,
  });
}

const NEXT_TURN = scriptedCall("shell", { command: "echo next-turn" });

let service: ScriptedOpenCodeService;

const SCENARIOS: Scenario[] = [
  {
    title: "finishes its turn without a daemon, and the next one shows all of it once",
    async begin(agent) {
      await agent.prompt("earlier turn");
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      await agent.prompt(commandUntil("built", "without-a-daemon"));
      await eventually(async () => expect(await agent.timeline()).toContain("tool running"));
    },
    async meanwhile(agent) {
      const before = service.agentRequests.length;
      await agent.release("built");
      // The model's next request proves that the turn went on while nothing ran but OpenCode.
      await eventually(async () => {
        const request = service.agentRequests.slice(before).at(-1);
        expect(request?.transcript).toContain("without-a-daemon");
      });
    },
    async verify(agent) {
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      const expected = [
        "prompt",
        "OK",
        "prompt",
        "tool completed",
        expect.stringContaining("without-a-daemon"),
      ];
      expect(await agent.timeline()).toEqual(expected);
      await agent.prompt(NEXT_TURN);
      await eventually(async () =>
        expect(await agent.timeline()).toEqual([
          ...expected,
          "prompt",
          "tool completed",
          expect.stringContaining("next-turn"),
        ]),
      );
    },
  },
  {
    title: "goes on with a turn that is still under way",
    async begin(agent) {
      await agent.prompt(commandUntil("restarted", "after-the-crash"));
      await eventually(async () => expect(await agent.timeline()).toContain("tool running"));
    },
    async verify(agent) {
      await eventually(async () => expect(await agent.status()).toBe("running"));
      await agent.release("restarted");
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      expect(await agent.timeline()).toEqual([
        "prompt",
        "tool completed",
        expect.stringContaining("after-the-crash"),
      ]);
    },
  },
  {
    title: "can be told to stop",
    async begin(agent) {
      await agent.prompt(commandUntil("never", "never"));
      await eventually(async () => expect(await agent.timeline()).toContain("tool running"));
    },
    async verify(agent) {
      await eventually(async () => expect(await agent.status()).toBe("running"));
      await agent.cancel();
      await eventually(async () => expect(await agent.status()).toBe("idle"));
      await agent.prompt(NEXT_TURN);
      await eventually(async () =>
        expect(await agent.timeline()).toContainEqual(expect.stringContaining("next-turn")),
      );
    },
  },
];

const PERMISSION_SCENARIO: Scenario = {
  title: "still waits for the permission it asked for",
  async begin(agent) {
    await agent.prompt(scriptedCall("shell", { command: "echo permitted" }));
    await eventually(async () => expect(await agent.pendingPermissions()).toHaveLength(1));
  },
  async verify(agent) {
    await eventually(async () => expect(await agent.pendingPermissions()).toHaveLength(1));
    const [request] = await agent.pendingPermissions();
    await agent.allow(request!);
    await eventually(async () => expect(await agent.status()).toBe("idle"));
    expect(await agent.timeline()).toEqual([
      "prompt",
      "tool completed",
      expect.stringContaining("permitted"),
    ]);
  },
};

const CASES = [
  ...SCENARIOS.map((scenario) => ({ scenario, permission: "allow" })),
  { scenario: PERMISSION_SCENARIO, permission: "ask" },
];

describe.runIf(process.platform !== "win32")("after a daemon crash, an OpenCode agent", () => {
  let host: CrashableHost;
  const agents = new Map<Scenario, HostedAgent>();

  beforeAll(async () => {
    service = await ScriptedOpenCodeService.start();
    host = await CrashableHost.start({
      opencode: { command: [OPENCODE_V2_COMMAND], env: service.ownedEnvironment },
    });
    await Promise.all(
      CASES.map(async ({ scenario, permission }) => {
        const agent = await host.createAgent({
          provider: "opencode",
          model: SCRIPTED_MODEL,
          providerOptions: { permission: { bash: permission } },
        });
        agents.set(scenario, agent);
        await scenario.begin(agent);
      }),
    );
    await host.crash();
    await Promise.all(CASES.map(({ scenario }) => scenario.meanwhile?.(agents.get(scenario)!)));
    await host.startDaemon();
  }, 240_000);

  afterAll(async () => {
    await host?.stop();
    await service?.stop();
  }, 60_000);

  test.for(CASES)("$scenario.title", { timeout: 120_000 }, async ({ scenario }) => {
    await scenario.verify(agents.get(scenario)!);
  });
});
