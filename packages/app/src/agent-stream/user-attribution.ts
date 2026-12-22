import {
  isUnreconciledLocalUserMessage,
  type ResolvedAuthor,
  type UserMessageItem,
} from "@/types/stream";

/** An account as its host lists it now. */
export interface AttributionAccount {
  id: string;
  service: boolean;
  label: string;
  avatarRevision: string | null;
}

export interface UserAttributionInput {
  /** Every prompt of the thread, so the thread can be told apart as solo or shared. */
  messages: readonly UserMessageItem[];
  /** The host's account list, null when it has none or has not answered. */
  accounts: readonly AttributionAccount[] | null;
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

/**
 * The attribution of one thread as it grows. Each `read` takes the thread as it stands and hands
 * back who wrote what, giving the same author the same object every time, so a row that did not
 * change keeps its memoized render. Make one for as long as the thread is on screen.
 */
export interface ThreadAttribution {
  read(input: UserAttributionInput): UserAttribution;
}

export function createThreadAttribution(): ThreadAttribution {
  const authors = new Map<string, ResolvedAuthor>();
  return { read: (input) => attribute(input, authors) };
}

/**
 * Decides which prompts of a thread carry an author line. A thread of one person, on a host with
 * one person's account, draws none and keeps the spacing it always had. Once several accounts have
 * written in it, every human prompt names its author, your own included. An author is read from the
 * host's list now, so a rename or new image shows on old prompts, and from the stamp the prompt
 * carries when the account is gone.
 */
function attribute(
  input: UserAttributionInput,
  authors: Map<string, ResolvedAuthor>,
): UserAttribution {
  const { accounts, self } = input;
  const live = new Map(accounts?.map((account) => [account.id, account]));

  function stampedAuthor(message: UserMessageItem): ResolvedAuthor | null {
    if (message.sender) return null;
    if (message.author) {
      return { ...message.author, avatarRevision: message.author.avatarRevision ?? null };
    }
    return isUnreconciledLocalUserMessage(message) ? self : null;
  }

  function resolve(message: UserMessageItem): ResolvedAuthor | null {
    const stamped = stampedAuthor(message);
    const current = stamped ? live.get(stamped.accountId) : undefined;
    if (!stamped) return null;
    return interned(
      current
        ? { accountId: current.id, label: current.label, avatarRevision: current.avatarRevision }
        : stamped,
    );
  }

  function interned(author: ResolvedAuthor): ResolvedAuthor {
    const key = JSON.stringify([author.accountId, author.label, author.avatarRevision]);
    const known = authors.get(key);
    if (known) return known;
    authors.set(key, author);
    return author;
  }

  const authorIds = new Set<string>();
  for (const message of input.messages) {
    const author = stampedAuthor(message);
    if (author) authorIds.add(author.accountId);
  }
  const everyAuthorListed =
    accounts === null || [...authorIds].every((accountId) => live.has(accountId));
  // Service accounts do not make a solo daemon shared; one that writes in a thread is an author.
  const people = accounts?.filter((account) => !account.service).length ?? 0;
  const isShared = people > 1 || authorIds.size > 1 || !everyAuthorListed;

  /** Prompts from one author, or from one agent, read as one run. */
  function runOf(message: UserMessageItem): string {
    if (message.sender) return `agent:${message.sender.id}`;
    return `human:${stampedAuthor(message)?.accountId ?? ""}`;
  }

  return {
    describe(message, above, below) {
      if (!isShared) return NO_LINE;
      const startsRun = above !== null && runOf(above) !== runOf(message);
      const endsRun = below !== null && runOf(below) !== runOf(message);
      // The first prompt of a thread has nothing above it, and draws its author like any run's start.
      const drawsAuthor = above === null || startsRun;
      return { author: drawsAuthor ? resolve(message) : null, startsRun, endsRun };
    },
  };
}
