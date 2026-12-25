import {
  MutableDaemonConfigSchema,
  type MutableDaemonConfig,
  type MutableDaemonConfigPatch,
} from "@getpaseo/protocol/messages";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { installationQueryKey } from "@/data/provider-installation";
import { createEnvironmentWriter, isVariableNameTaken } from "./environment";

/** A host that answers each config patch only when told to. */
function hostWith(env: Record<string, string> | undefined) {
  const queryClient = new QueryClient();
  const config = (stored: Record<string, string> | undefined) =>
    MutableDaemonConfigSchema.parse({
      mcp: { injectIntoAgents: false },
      providers: stored ? { claude: { env: stored } } : {},
    });
  const key = daemonConfigQueryKey("host");
  queryClient.setQueryData(key, config(env));
  /** The variable map of each patch, in the order sent. */
  const sent: Record<string, string>[] = [];
  const answers: (() => void)[] = [];
  const client = {
    patchDaemonConfig: (patch: MutableDaemonConfigPatch) =>
      new Promise<{ requestId: string; config: MutableDaemonConfig }>((resolve) => {
        const next = patch.providers?.claude?.env ?? {};
        sent.push(next);
        answers.push(() => resolve({ requestId: "patch", config: config(next) }));
      }),
  };
  const write = createEnvironmentWriter({
    serverId: "host",
    providerId: "claude",
    queryClient,
    client,
    unavailableMessage: "Host disconnected",
  });
  /** Writes one change and answers it. */
  const apply = async (change: Parameters<typeof write>[0]) => {
    const asked = sent.length;
    const written = write(change);
    await expect.poll(() => sent.length).toBe(asked + 1);
    answers[asked]?.();
    await written;
    return sent[asked];
  };
  return { queryClient, key, sent, answers, write, apply };
}

describe("createEnvironmentWriter", () => {
  it("adds the first variable to a provider with no config entry", async () => {
    const host = hostWith(undefined);

    await expect(host.apply({ from: null, to: { name: "A", value: "1" } })).resolves.toEqual({
      A: "1",
    });
  });

  it("sends the whole map with the new variable last", async () => {
    const host = hostWith({ A: "1" });

    const sent = await host.apply({ from: null, to: { name: "B", value: "" } });

    expect(Object.entries(sent ?? {})).toEqual([
      ["A", "1"],
      ["B", ""],
    ]);
  });

  it("renames a variable where it stands", async () => {
    const host = hostWith({ A: "1", B: "2", C: "3" });

    const sent = await host.apply({ from: "B", to: { name: "RENAMED", value: "two" } });

    expect(Object.entries(sent ?? {})).toEqual([
      ["A", "1"],
      ["RENAMED", "two"],
      ["C", "3"],
    ]);
  });

  it("sends an empty map when the last variable is removed", async () => {
    const host = hostWith({ A: "1" });

    await expect(host.apply({ from: "A", to: null })).resolves.toStrictEqual({});
  });

  it("does not bring back a variable removed by a write still on its way", async () => {
    const host = hostWith({ A: "1", B: "2" });

    const removal = host.write({ from: "A", to: null });
    const addition = host.write({ from: null, to: { name: "C", value: "3" } });
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await removal;
    await expect.poll(() => host.sent.length).toBe(2);
    host.answers[1]?.();
    await addition;

    expect(host.sent[1]).toEqual({ B: "2", C: "3" });
  });

  it("writes nothing while the host's config has not loaded", async () => {
    const host = hostWith({ A: "1" });
    host.queryClient.removeQueries({ queryKey: host.key });

    await expect(host.write({ from: "A", to: null })).rejects.toThrow("Host disconnected");

    expect(host.sent).toEqual([]);
  });

  it("asks for the installation again, which a variable such as PATH can change", async () => {
    const host = hostWith({});
    const installation = installationQueryKey("host", "claude");
    host.queryClient.setQueryData(installation, { installation: null });

    await host.apply({ from: null, to: { name: "PATH", value: "/opt/bin" } });

    await expect.poll(() => host.queryClient.getQueryState(installation)?.isInvalidated).toBe(true);
  });
});

it.each([
  { when: "a new variable repeats a name", name: "A", from: null, taken: true },
  { when: "a variable is renamed onto another", name: "A", from: "B", taken: true },
  { when: "a variable keeps its own name", name: "A", from: "A", taken: false },
  { when: "the name differs by case", name: "a", from: null, taken: false },
  { when: "the name is one every object has", name: "toString", from: null, taken: false },
])("says whether the name is taken when $when", ({ name, from, taken }) => {
  expect(isVariableNameTaken({ A: "1", B: "2" }, name, from)).toBe(taken);
});
