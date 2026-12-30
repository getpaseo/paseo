import type { AccessAccountSummary } from "@getpaseo/protocol/access";
import {
  isUnreconciledLocalUserMessage,
  type ResolvedAuthor,
  type UserMessageItem,
} from "@/types/stream";

export interface UserAttributionInput {
  /** Every prompt of the thread, so the thread can be told apart as solo or shared. */
  messages: readonly UserMessageItem[];
  /** The accounts on the host, null while that is not known yet. */
  accounts: readonly AccessAccountSummary[] | null;
  /** The account signed in on this device, who owns a prompt the host has not confirmed yet. */
  self: ResolvedAuthor | null;
}

export interface UserAttributionLine {
  /** The author to draw above the prompt, null when the prompt draws none. */
  author: ResolvedAuthor | null;
  /** The prompt above is another author's, so this one opens a group of its own. */
  startsRun: boolean;
  /** The prompt below is another author's, so this one closes its group. */
  endsRun: boolean;
}

export interface UserAttribution {
  /**
   * `above` and `below` are the prompts directly next to this one in the stream, null when
   * something else is. Both ends of a run are decided here, from the same comparison.
   */
  describe(
    message: UserMessageItem,
    above: UserMessageItem | null,
    below: UserMessageItem | null,
  ): UserAttributionLine;
}

const NO_LINE: UserAttributionLine = { author: null, startsRun: false, endsRun: false };
const SOLO_THREAD: UserAttribution = { describe: () => NO_LINE };

/**
 * The attribution of one thread as it grows. Each `read` takes the thread as it stands and hands
 * back who wrote what. The stream redraws every mounted row when this object changes, so a read
 * that cannot change any line returns the object it returned before. A shared thread also gives
 * the same author the same object every time. Make one for as long as the thread is on screen.
 */
export interface ThreadAttribution {
  read(input: UserAttributionInput): UserAttribution;
}

export function createThreadAttribution(): ThreadAttribution {
  const authors = new Map<string, ResolvedAuthor>();
  let listed = indexAccounts(null);
  let shared: {
    listed: ListedAccounts;
    self: ResolvedAuthor | null;
    drawHumanAuthors: boolean;
    attribution: UserAttribution;
  } | null = null;

  function interned(author: ResolvedAuthor): ResolvedAuthor {
    const key = JSON.stringify([
      author.accountId,
      author.label,
      author.avatarRevision,
      author.kind ?? null,
      author.pluginId ?? null,
    ]);
    const known = authors.get(key);
    if (known) return known;
    authors.set(key, author);
    return author;
  }

  return {
    read({ messages, accounts, self: signedIn }) {
      if (listed.accounts !== accounts) listed = indexAccounts(accounts);
      const classification = classifyThread(messages, listed, signedIn);
      if (!classification.shared) return SOLO_THREAD;
      const self = signedIn && interned(signedIn);
      if (
        !shared ||
        shared.listed !== listed ||
        shared.self !== self ||
        shared.drawHumanAuthors !== classification.drawHumanAuthors
      ) {
        shared = {
          listed,
          self,
          drawHumanAuthors: classification.drawHumanAuthors,
          attribution: attribute(listed, self, interned, classification.drawHumanAuthors),
        };
      }
      return shared.attribution;
    },
  };
}

/** One account list, looked up by id. */
interface ListedAccounts {
  accounts: UserAttributionInput["accounts"];
  byId: ReadonlyMap<string, AccessAccountSummary>;
  /** Accounts that are people: service accounts do not make a solo daemon shared. */
  people: number;
}

function indexAccounts(accounts: UserAttributionInput["accounts"]): ListedAccounts {
  return {
    accounts,
    byId: new Map(accounts?.map((account) => [account.id, account])),
    people: accounts?.filter((account) => !account.service).length ?? 0,
  };
}

function stampedAuthor(
  message: UserMessageItem,
  self: ResolvedAuthor | null,
): ResolvedAuthor | null {
  if (message.sender) return null;
  if (message.author) {
    return {
      accountId: message.author.accountId,
      label: message.author.label,
      avatarRevision: message.author.avatarRevision ?? null,
      ...(message.author.kind ? { kind: message.author.kind } : {}),
      ...(message.author.pluginId ? { pluginId: message.author.pluginId } : {}),
    };
  }
  return isUnreconciledLocalUserMessage(message) ? self : null;
}

function isPluginAuthor(author: ResolvedAuthor): boolean {
  return (
    author.kind === "plugin" ||
    author.pluginId !== undefined ||
    author.accountId.startsWith("plugin:")
  );
}

function pluginIdOf(accountId: string): string | undefined {
  return accountId.startsWith("plugin:") ? accountId.slice("plugin:".length) : undefined;
}

/**
 * A thread of one person, on a host with one person's account, draws no author and keeps the
 * spacing it always had. While the host's accounts are not known, only the thread can tell.
 * A plugin author is always drawn, even on such a thread; human authors keep the old rules.
 */
function classifyThread(
  messages: readonly UserMessageItem[],
  listed: ListedAccounts,
  self: ResolvedAuthor | null,
): { shared: boolean; drawHumanAuthors: boolean } {
  const humanAuthorIds = new Set<string>();
  let hasPluginAuthor = false;
  for (const message of messages) {
    const author = stampedAuthor(message, self);
    if (!author) continue;
    if (isPluginAuthor(author)) {
      hasPluginAuthor = true;
    } else {
      humanAuthorIds.add(author.accountId);
    }
  }
  let drawHumanAuthors = false;
  if (humanAuthorIds.size > 1) {
    drawHumanAuthors = true;
  } else if (listed.accounts !== null) {
    // An unlisted human author names the thread; a plugin author never does on its own.
    const everyHumanListed = [...humanAuthorIds].every((accountId) => listed.byId.has(accountId));
    drawHumanAuthors = listed.people > 1 || !everyHumanListed;
  }
  return { shared: hasPluginAuthor || drawHumanAuthors, drawHumanAuthors };
}

/**
 * Once several accounts have written in a thread, every human prompt names its author, your own
 * included. An author is read from the host's list now, so a rename or new image shows on old
 * prompts, and from the stamp the prompt carries when the account is gone.
 */
function attribute(
  listed: ListedAccounts,
  self: ResolvedAuthor | null,
  interned: (author: ResolvedAuthor) => ResolvedAuthor,
  drawHumanAuthors: boolean,
): UserAttribution {
  function resolve(message: UserMessageItem): ResolvedAuthor | null {
    const stamped = stampedAuthor(message, self);
    if (!stamped) return null;
    const current = listed.byId.get(stamped.accountId);
    if (!current) return interned(stamped);
    // The live account list carries no kind, so a plugin stamp keeps its kind from the stamp,
    // or derives it from the `plugin:` account id.
    const pluginId = stamped.pluginId ?? pluginIdOf(current.id);
    let kindFields:
      | { kind: ResolvedAuthor["kind"] }
      | { kind: "plugin"; pluginId: string }
      | Record<string, never> = {};
    if (pluginId) {
      kindFields = { kind: "plugin", pluginId };
    } else if (stamped.kind) {
      kindFields = { kind: stamped.kind };
    }
    return interned({
      accountId: current.id,
      label: current.label,
      avatarRevision: current.avatarRevision,
      ...kindFields,
    });
  }

  /** Prompts from one author, or from one agent, read as one run. */
  function runOf(message: UserMessageItem): string {
    if (message.sender) return `agent:${message.sender.id}`;
    return `human:${stampedAuthor(message, self)?.accountId ?? ""}`;
  }

  return {
    describe(message, above, below) {
      const startsRun = above !== null && runOf(above) !== runOf(message);
      const endsRun = below !== null && runOf(below) !== runOf(message);
      // The first prompt of a thread has nothing above it, and draws its author like any run's start.
      // In a thread shared only by a plugin, human prompts keep drawing no author.
      const stamped = stampedAuthor(message, self);
      const drawsAuthor =
        (above === null || startsRun) &&
        (drawHumanAuthors || (stamped ? isPluginAuthor(stamped) : false));
      return { author: drawsAuthor ? resolve(message) : null, startsRun, endsRun };
    },
  };
}
