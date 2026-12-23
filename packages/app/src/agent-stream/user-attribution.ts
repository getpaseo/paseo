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
    attribution: UserAttribution;
  } | null = null;

  function interned(author: ResolvedAuthor): ResolvedAuthor {
    const key = JSON.stringify([author.accountId, author.label, author.avatarRevision]);
    const known = authors.get(key);
    if (known) return known;
    authors.set(key, author);
    return author;
  }

  return {
    read({ messages, accounts, self: signedIn }) {
      if (listed.accounts !== accounts) listed = indexAccounts(accounts);
      if (!isSharedThread(messages, listed, signedIn)) return SOLO_THREAD;
      const self = signedIn && interned(signedIn);
      if (!shared || shared.listed !== listed || shared.self !== self) {
        shared = { listed, self, attribution: attribute(listed, self, interned) };
      }
      return shared.attribution;
    },
  };
}

/** One account list, looked up by id. */
interface ListedAccounts {
  accounts: UserAttributionInput["accounts"];
  byId: ReadonlyMap<string, AttributionAccount>;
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
    return { ...message.author, avatarRevision: message.author.avatarRevision ?? null };
  }
  return isUnreconciledLocalUserMessage(message) ? self : null;
}

/**
 * A thread of one person, on a host with one person's account, draws no author and keeps the
 * spacing it always had.
 */
function isSharedThread(
  messages: readonly UserMessageItem[],
  listed: ListedAccounts,
  self: ResolvedAuthor | null,
): boolean {
  const authorIds = new Set<string>();
  for (const message of messages) {
    const author = stampedAuthor(message, self);
    if (author) authorIds.add(author.accountId);
  }
  // A service account that writes in a thread is an author.
  const everyAuthorListed =
    listed.accounts === null || [...authorIds].every((accountId) => listed.byId.has(accountId));
  return listed.people > 1 || authorIds.size > 1 || !everyAuthorListed;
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
): UserAttribution {
  function resolve(message: UserMessageItem): ResolvedAuthor | null {
    const stamped = stampedAuthor(message, self);
    if (!stamped) return null;
    const current = listed.byId.get(stamped.accountId);
    return interned(
      current
        ? { accountId: current.id, label: current.label, avatarRevision: current.avatarRevision }
        : stamped,
    );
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
      const drawsAuthor = above === null || startsRun;
      return { author: drawsAuthor ? resolve(message) : null, startsRun, endsRun };
    },
  };
}
