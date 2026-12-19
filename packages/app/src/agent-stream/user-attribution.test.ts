import { describe, expect, it } from "vitest";
import { createUserMessage, type UserMessageItem } from "@/types/stream";
import {
  createUserAttribution,
  type AttributionAccount,
  type UserAttribution,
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

function account(id: string, label: string, avatarRevision: string | null = null) {
  return { id, label, avatarRevision } satisfies AttributionAccount;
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
    const attribution = createUserAttribution({
      pool: new Map(),
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages)).toEqual([
      { author: null, startsRun: false, endsRun: false },
      { author: null, startsRun: false, endsRun: false },
    ]);
  });

  it("draws no author when the host has no account list at all", () => {
    const messages = [prompt(MO)];
    const attribution = createUserAttribution({
      pool: new Map(),
      messages,
      accounts: null,
      self: null,
    });

    expect(lines(attribution, messages)[0].author).toBeNull();
  });

  it("draws no author for prompts the host never stamped", () => {
    const messages = [prompt(undefined)];
    const attribution = createUserAttribution({
      pool: new Map(),
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages)[0].author).toBeNull();
  });
});

describe("a thread on a host with several accounts", () => {
  const accounts = [account("owner", "Mo"), account("alex", "Alex"), account("sam", "Sam")];

  it("names every author, your own prompts included", () => {
    const messages = [prompt(MO), prompt(ALEX)];
    const attribution = createUserAttribution({ pool: new Map(), messages, accounts, self: MO });

    expect(lines(attribution, messages).map((line) => line.author?.label)).toEqual(["Mo", "Alex"]);
  });

  it("names the author once per run and starts a new run when the author changes", () => {
    const messages = [prompt(ALEX), prompt(ALEX), prompt(SAM), prompt(ALEX)];
    const attribution = createUserAttribution({ pool: new Map(), messages, accounts, self: MO });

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
    const attribution = createUserAttribution({ pool: new Map(), messages, accounts, self: MO });

    expect(attribution.describe(messages[1], null, null).author?.label).toBe("Alex");
  });

  it("prefers the live name and image over what the prompt was stamped with", () => {
    const messages = [prompt(ALEX)];
    const attribution = createUserAttribution({
      pool: new Map(),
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
    const attribution = createUserAttribution({
      pool: new Map(),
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
    const attribution = createUserAttribution({ pool: new Map(), messages, accounts, self: MO });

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
    const attribution = createUserAttribution({
      pool: new Map(),
      messages: [pending],
      accounts,
      self: MO,
    });

    expect(attribution.describe(pending, null, null).author?.label).toBe("Mo");
  });
});

describe("handing out authors", () => {
  it("gives the same object for the same author, across threads and rebuilds", () => {
    const pool = new Map();
    const accounts = [account("owner", "Mo"), account("alex", "Alex")];
    const messages = [prompt(ALEX)];
    const first = createUserAttribution({ messages, accounts, self: MO, pool });
    const rebuilt = createUserAttribution({ messages: [...messages], accounts, self: MO, pool });

    expect(rebuilt.describe(messages[0], null, null).author).toBe(
      first.describe(messages[0], null, null).author,
    );
  });

  it("gives a new object once the author's name changes", () => {
    const pool = new Map();
    const messages = [prompt(ALEX)];
    const before = createUserAttribution({
      messages,
      accounts: [account("owner", "Mo"), account("alex", "Alex")],
      self: MO,
      pool,
    });
    const after = createUserAttribution({
      messages,
      accounts: [account("owner", "Mo"), account("alex", "Alexandra")],
      self: MO,
      pool,
    });

    expect(after.describe(messages[0], null, null).author).not.toBe(
      before.describe(messages[0], null, null).author,
    );
  });
});

describe("a thread that turns out to be shared", () => {
  it("names authors when two accounts wrote in it, though the host lists one now", () => {
    const messages = [prompt(MO), prompt(ALEX)];
    const attribution = createUserAttribution({
      pool: new Map(),
      messages,
      accounts: [account("owner", "Mo")],
      self: MO,
    });

    expect(lines(attribution, messages).map((line) => line.author?.label)).toEqual(["Mo", "Alex"]);
  });

  it("names a lone author who is not the owner", () => {
    const messages = [prompt(ALEX)];
    const attribution = createUserAttribution({
      pool: new Map(),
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
    const attribution = createUserAttribution({
      pool: new Map(),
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
