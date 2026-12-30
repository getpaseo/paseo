import { describe, expect, it } from "vitest";
import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import { createUserMessage, type UserMessageItem } from "@/types/stream";
import {
  createThreadAttribution,
  type UserAttribution,
  type UserAttributionInput,
} from "./user-attribution";

const MO = { accountId: "owner", label: "Mo", avatarRevision: null };
const ALEX = { accountId: "alex", label: "Alex", avatarRevision: "custom:alex-1" };
const SAM = { accountId: "sam", label: "Sam", avatarRevision: null };

let counter = 0;
function prompt(
  author: UserMessageItem["author"],
  extra: Partial<UserMessageItem> = {},
): UserMessageItem {
  counter += 1;
  return {
    ...createUserMessage({
      id: `m${counter}`,
      messageId: `m${counter}`,
      text: "hi",
      timestamp: new Date(counter),
      author,
    }),
    ...extra,
  };
}

/** The attribution of a thread seen once. */
function attribute(input: UserAttributionInput) {
  return createThreadAttribution().read(input);
}

function account(id: string, label: string, avatarRevision: string | null = null) {
  return { id, service: false, label, avatarRevision } satisfies AccessAccountSummary;
}

/** The line each prompt draws, reading the thread top to bottom the way the stream does. */
function lines(attribution: UserAttribution, messages: UserMessageItem[]) {
  return messages.map((message, index) =>
    attribution.describe(message, messages[index - 1] ?? null, messages[index + 1] ?? null),
  );
}

describe("a thread on a host with one account", () => {
  it("draws no author, exactly as before accounts", () => {
    const messages = [prompt(MO), prompt(MO)];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages)).toEqual([
      { author: null, startsRun: false, endsRun: false },
      { author: null, startsRun: false, endsRun: false },
    ]);
  });

  it("draws no author on a solo host that also has service accounts", () => {
    const messages = [prompt(MO), prompt(MO)];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo"), { ...account("ci", "CI"), service: true }],
      self: MO,
    });

    expect(lines(attribution, messages).map((line) => line.author)).toEqual([null, null]);
  });

  it("draws no author for prompts the host never stamped", () => {
    const messages = [prompt(undefined)];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages)[0].author).toBeNull();
  });
});

describe("a thread on a host whose accounts are not known yet", () => {
  it("draws no author until the list tells whether this is one person's host", () => {
    const messages = [prompt(ALEX)];
    const thread = createThreadAttribution();
    const author = (accounts: AccessAccountSummary[] | null) =>
      lines(thread.read({ messages, accounts, self: ALEX }), messages)[0].author?.label ?? null;

    expect(author(null)).toBeNull();
    expect(author([account("alex", "Alex")])).toBeNull();
    expect(author([account("owner", "Mo"), account("alex", "Alex")])).toBe("Alex");
  });

  it("names the authors of a thread that already shows two people", () => {
    const messages = [prompt(MO), prompt(ALEX)];
    const attribution = attribute({ messages, accounts: null, self: MO });

    expect(lines(attribution, messages).map((line) => line.author?.label)).toEqual(["Mo", "Alex"]);
  });
});

describe("a thread on a host with several accounts", () => {
  const accounts = [account("owner", "Mo"), account("alex", "Alex"), account("sam", "Sam")];

  it("names every author, your own prompts included", () => {
    const messages = [prompt(MO), prompt(ALEX)];
    const attribution = attribute({ messages, accounts, self: MO });

    expect(lines(attribution, messages).map((line) => line.author?.label)).toEqual(["Mo", "Alex"]);
  });

  it("names the author once per run and starts a new run when the author changes", () => {
    const messages = [prompt(ALEX), prompt(ALEX), prompt(SAM), prompt(ALEX)];
    const attribution = attribute({ messages, accounts, self: MO });

    expect(
      lines(attribution, messages).map((line) => [
        line.author?.label ?? null,
        line.startsRun,
        line.endsRun,
      ]),
    ).toEqual([
      ["Alex", false, false],
      [null, false, true],
      ["Sam", true, true],
      ["Alex", true, false],
    ]);
  });

  it("names the author again when something other than a prompt came in between", () => {
    const messages = [prompt(ALEX), prompt(ALEX)];
    const attribution = attribute({ messages, accounts, self: MO });

    expect(attribution.describe(messages[1], null, null).author?.label).toBe("Alex");
  });

  it("prefers the live name and image over what the prompt was stamped with", () => {
    const messages = [prompt(ALEX)];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo"), account("alex", "Alexandra", "custom:alex-2")],
      self: MO,
    });

    expect(lines(attribution, messages)[0].author).toEqual({
      accountId: "alex",
      label: "Alexandra",
      avatarRevision: "custom:alex-2",
    });
  });

  it("falls back to the stamped snapshot once the account is gone", () => {
    const messages = [prompt(ALEX), prompt(MO)];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo"), account("sam", "Sam")],
      self: MO,
    });

    expect(lines(attribution, messages)[0].author).toEqual(ALEX);
  });

  it("gives an agent's message its own run, without a human author", () => {
    const fromAgent = prompt(undefined, {
      sender: { id: "agent-1", title: "Research" },
    } as Partial<UserMessageItem>);
    const messages = [prompt(ALEX), fromAgent, prompt(ALEX)];
    const attribution = attribute({ messages, accounts, self: MO });

    expect(lines(attribution, messages)).toEqual([
      {
        author: { accountId: "alex", label: "Alex", avatarRevision: null },
        startsRun: false,
        endsRun: true,
      },
      { author: null, startsRun: true, endsRun: true },
      {
        author: { accountId: "alex", label: "Alex", avatarRevision: null },
        startsRun: true,
        endsRun: false,
      },
    ]);
  });

  it("attributes your own prompt to you while the host has not confirmed it", () => {
    const pending = createUserMessage({
      clientMessageId: "c1",
      text: "on it",
      timestamp: new Date(1),
    });
    const attribution = attribute({
      messages: [pending],
      accounts,
      self: MO,
    });

    expect(attribution.describe(pending, null, null).author?.label).toBe("Mo");
  });
});

describe("handing out authors", () => {
  const accounts = [account("owner", "Mo"), account("alex", "Alex")];

  it("gives the same object for the same author each time the thread is read", () => {
    const thread = createThreadAttribution();
    const messages = [prompt(ALEX)];
    const first = thread.read({ messages, accounts, self: MO });
    const again = thread.read({ messages: [...messages], accounts, self: MO });

    expect(again.describe(messages[0], null, null).author).toBe(
      first.describe(messages[0], null, null).author,
    );
  });

  it("keeps the attribution of a shared thread while it grows", () => {
    const thread = createThreadAttribution();
    const messages = [prompt(ALEX)];
    const first = thread.read({ messages, accounts, self: { ...MO } });
    const grown = thread.read({ messages: [...messages, prompt(MO)], accounts, self: { ...MO } });

    expect(grown).toBe(first);
  });

  it("keeps the attribution of a solo thread when the account list arrives", () => {
    const thread = createThreadAttribution();
    const messages = [prompt(MO)];
    const before = thread.read({ messages, accounts: null, self: MO });
    const after = thread.read({ messages, accounts: [account("owner", "Mo")], self: MO });

    expect(after).toBe(before);
  });

  it("gives a new object once the author's name changes", () => {
    const thread = createThreadAttribution();
    const messages = [prompt(ALEX)];
    const before = thread.read({ messages, accounts, self: MO });
    const after = thread.read({
      messages,
      accounts: [account("owner", "Mo"), account("alex", "Alexandra")],
      self: MO,
    });

    expect(after.describe(messages[0], null, null).author).not.toBe(
      before.describe(messages[0], null, null).author,
    );
  });
});

describe("a thread that turns out to be shared", () => {
  it("names authors when two accounts wrote in it, though the host lists one now", () => {
    const messages = [prompt(MO), prompt(ALEX)];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages).map((line) => line.author?.label)).toEqual(["Mo", "Alex"]);
  });

  it("names a lone author who is not the owner", () => {
    const messages = [prompt(ALEX)];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages)[0].author?.label).toBe("Alex");
  });
});

describe("an agent's message on a host with one account", () => {
  it("stays grouped with the prompt above it, as before accounts", () => {
    const fromAgent = prompt(undefined, {
      sender: { id: "agent-1", title: "Research" },
    } as Partial<UserMessageItem>);
    const messages = [prompt(MO), fromAgent];
    const attribution = attribute({
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages)[1]).toEqual({
      author: null,
      startsRun: false,
      endsRun: false,
    });
  });
});

describe("a plugin prompt on a host with one person", () => {
  const PLUGIN = {
    accountId: "plugin:paseo-duplex-voice",
    label: "Duplex Voice",
    avatarRevision: null as string | null,
    kind: "plugin" as const,
    pluginId: "paseo-duplex-voice",
  };

  it("draws the plugin author while the human prompt stays unlabeled", () => {
    const messages = [prompt(MO), prompt(PLUGIN), prompt(MO)];
    const attribution = attribute({
      messages,
      accounts: [
        account("owner", "Mo"),
        { ...account("plugin:paseo-duplex-voice", "Duplex Voice"), service: true },
      ],
      self: MO,
    });

    expect(lines(attribution, messages).map((line) => line.author)).toEqual([null, PLUGIN, null]);
  });

  it("groups consecutive prompts from one plugin as one run", () => {
    const messages = [prompt(PLUGIN), prompt(PLUGIN), prompt(MO)];
    const attribution = attribute({
      messages,
      accounts: [
        account("owner", "Mo"),
        { ...account("plugin:paseo-duplex-voice", "Duplex Voice"), service: true },
      ],
      self: MO,
    });

    expect(
      lines(attribution, messages).map((line) => [
        line.author?.label ?? null,
        line.startsRun,
        line.endsRun,
      ]),
    ).toEqual([
      ["Duplex Voice", false, false],
      [null, false, true],
      [null, true, false],
    ]);
  });

  it("draws the plugin author even while the host accounts are not known yet", () => {
    const messages = [prompt(PLUGIN)];
    const attribution = attribute({ messages, accounts: null, self: MO });

    expect(lines(attribution, messages)[0].author).toEqual(PLUGIN);
  });

  it("keeps the plugin kind when the live account list renames the plugin", () => {
    const messages = [prompt(PLUGIN)];
    const attribution = attribute({
      messages,
      accounts: [
        account("owner", "Mo"),
        { ...account("plugin:paseo-duplex-voice", "Voice Duplex"), service: true },
      ],
      self: MO,
    });

    expect(lines(attribution, messages)[0].author).toEqual({
      accountId: "plugin:paseo-duplex-voice",
      label: "Voice Duplex",
      avatarRevision: null,
      kind: "plugin",
      pluginId: "paseo-duplex-voice",
    });
  });

  it("names both authors once a second person also writes", () => {
    const messages = [prompt(MO), prompt(PLUGIN), prompt(ALEX)];
    const attribution = attribute({
      messages,
      accounts: [
        account("owner", "Mo"),
        account("alex", "Alex"),
        { ...account("plugin:paseo-duplex-voice", "Duplex Voice"), service: true },
      ],
      self: MO,
    });

    expect(lines(attribution, messages).map((line) => line.author?.label)).toEqual([
      "Mo",
      "Duplex Voice",
      "Alex",
    ]);
  });
});
