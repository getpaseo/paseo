import { describe, expect, it } from "vitest";
import { installationQueryKey } from "@/data/provider-installation";
import { createEnvironmentWriter, openVariableDraft, readVariableDraft } from "./environment";
import { configHost } from "./settings-host";

/** A writer for the built-in Claude provider of a host that holds `env`. */
function environmentHost(env: Record<string, string> | undefined) {
  const { queryClient, key, sent, answers, client } = configHost(
    env ? { claude: { env } } : {},
    (patch) => patch.providers?.claude?.env,
  );
  const write = createEnvironmentWriter({
    serverId: "host",
    providerId: "claude",
    queryClient,
    client,
    unavailableMessage: "Host disconnected",
    nameTakenMessage: "Name taken",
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
    const host = environmentHost(undefined);

    await expect(host.apply({ from: null, to: { name: "A", value: "1" } })).resolves.toEqual({
      A: "1",
    });
  });

  it("sends the whole map with the new variable last", async () => {
    const host = environmentHost({ A: "1" });

    const sent = await host.apply({ from: null, to: { name: "B", value: "" } });

    expect(Object.entries(sent ?? {})).toEqual([
      ["A", "1"],
      ["B", ""],
    ]);
  });

  it("renames a variable where it stands", async () => {
    const host = environmentHost({ A: "1", B: "2", C: "3" });

    const sent = await host.apply({ from: "B", to: { name: "RENAMED", value: "two" } });

    expect(Object.entries(sent ?? {})).toEqual([
      ["A", "1"],
      ["RENAMED", "two"],
      ["C", "3"],
    ]);
  });

  it("sends an empty map when the last variable is removed", async () => {
    const host = environmentHost({ A: "1" });

    await expect(host.apply({ from: "A", to: null })).resolves.toStrictEqual({});
  });

  it("does not bring back a variable removed by a write still on its way", async () => {
    const host = environmentHost({ A: "1", B: "2" });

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

  it.each([
    { how: "added", change: { from: null, to: { name: "B", value: "mine" } } },
    { how: "renamed onto it", change: { from: "A", to: { name: "B", value: "mine" } } },
  ])("refuses a name a write ahead of it took, when a variable is $how", async ({ change }) => {
    const host = environmentHost({ A: "1" });

    const theirs = host.write({ from: null, to: { name: "B", value: "theirs" } });
    const mine = host.write(change);
    const refused = expect(mine).rejects.toThrow("Name taken");
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await theirs;
    await refused;

    expect(host.sent).toEqual([{ A: "1", B: "theirs" }]);
  });

  it("renames with the value a write ahead of it stored, when the value was left alone", async () => {
    const host = environmentHost({ B: "old" });

    const revalue = host.write({ from: "B", to: { name: "B", value: "new" } });
    const rename = host.write({ from: "B", to: { name: "C", value: "old", keepStored: true } });
    await expect.poll(() => host.sent.length).toBe(1);
    host.answers[0]?.();
    await revalue;
    await expect.poll(() => host.sent.length).toBe(2);
    host.answers[1]?.();
    await rename;

    expect(host.sent[1]).toEqual({ C: "new" });
  });

  it("keeps the typed value of a renamed variable that is gone, whatever its name", async () => {
    const host = environmentHost({});

    await expect(
      host.apply({ from: "toString", to: { name: "MY_VAR", value: "hello", keepStored: true } }),
    ).resolves.toEqual({ MY_VAR: "hello" });
  });

  it("writes nothing while the host's config has not loaded", async () => {
    const host = environmentHost({ A: "1" });
    host.queryClient.removeQueries({ queryKey: host.key });

    await expect(host.write({ from: "A", to: null })).rejects.toThrow("Host disconnected");

    expect(host.sent).toEqual([]);
  });

  it("asks for the installation again, which a variable such as PATH can change", async () => {
    const host = environmentHost({});
    const installation = installationQueryKey("host", "claude");
    host.queryClient.setQueryData(installation, { installation: null });

    await host.apply({ from: null, to: { name: "PATH", value: "/opt/bin" } });

    await expect.poll(() => host.queryClient.getQueryState(installation)?.isInvalidated).toBe(true);
  });
});

/** Edits `B` of `{ A: "1", B: "2" }`, or adds a variable, and reads what Save would do. */
function typed(
  from: "B" | null,
  draft: { name: string; value: string },
  variables: Record<string, string> = { A: "1", B: "2" },
) {
  const opened = openVariableDraft({ A: "1", B: "2" }, from);
  return readVariableDraft({ variables, from, opened, draft, submitted: false });
}

describe("readVariableDraft", () => {
  it.each([
    { when: "a new variable repeats a name", from: null, name: "A" },
    { when: "spaces are all that tell it from a name", from: null, name: " A " },
    { when: "a variable is renamed onto another", from: "B" as const, name: "A" },
  ])("refuses a name that is taken when $when", ({ from, name }) => {
    expect(typed(from, { name, value: "3" })).toEqual({ change: null, nameError: "taken" });
  });

  it.each([
    { when: "the name differs by case", name: "a" },
    { when: "the name is one every object has", name: "toString" },
  ])("adds the variable when $when", ({ name }) => {
    expect(typed(null, { name, value: "" }).change).toEqual({
      from: null,
      to: { name, value: "", keepStored: false },
    });
  });

  it.each([
    { when: "a new variable is pasted as one line", from: null, name: "A_URL=https://proxy" },
    { when: "a variable is renamed", from: "B" as const, name: "B=2" },
  ])("refuses a name with = in it when $when", ({ from, name }) => {
    expect(typed(from, { name, value: "" })).toEqual({ change: null, nameError: "equals" });
  });

  it("opens empty for a variable that is gone, whatever its name", () => {
    expect(openVariableDraft({}, "toString")).toEqual({ name: "toString", value: "" });
  });

  it("has nothing to write without a name, or before an edit changes anything", () => {
    expect(typed(null, { name: "  ", value: "3" }).change).toBeNull();
    expect(typed("B", { name: "B", value: "2" }).change).toBeNull();
  });

  it("trims a name the user typed and leaves the value alone", () => {
    expect(typed("B", { name: " C ", value: " 3 " }).change).toEqual({
      from: "B",
      to: { name: "C", value: " 3 ", keepStored: false },
    });
  });

  it("says which value to keep when a rename leaves it alone", () => {
    expect(typed("B", { name: "C", value: "2" }).change).toEqual({
      from: "B",
      to: { name: "C", value: "2", keepStored: true },
    });
  });

  it("keeps the typed value of a renamed variable that is gone, whatever its name", () => {
    const opened = openVariableDraft({ toString: "hello" }, "toString");
    const draft = { name: "MY_VAR", value: "hello" };
    const read = readVariableDraft({
      variables: {},
      from: "toString",
      opened,
      draft,
      submitted: false,
    });

    expect(read.change?.to?.value).toBe("hello");
  });

  it("does not call the name it has just written taken", () => {
    const read = readVariableDraft({
      variables: { C: "3" },
      from: null,
      opened: { name: "", value: "" },
      draft: { name: "C", value: "3" },
      submitted: true,
    });

    expect(read.nameError).toBeNull();
  });
});
