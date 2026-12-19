import { isUnreconciledLocalUserMessage, type UserMessageItem } from "@/types/stream";

/** An account as its host lists it now. */
export interface AttributionAccount {
  id: string;
  label: string;
  avatarRevision: string | null;
}

/** Who wrote a prompt, as the line above it shows them. */
export interface ResolvedAuthor {
  accountId: string;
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
  /** The prompt breaks away from the prompt above it, so it takes a group's spacing again. */
  startsRun: boolean;
}

export interface UserAttribution {
  /** `above` is the prompt directly over this one in the stream, null when something else is. */
  describe(message: UserMessageItem, above: UserMessageItem | null): UserAttributionLine;
}

const NO_LINE: UserAttributionLine = { author: null, startsRun: false };

/**
 * Decides which prompts of a thread carry an author line. A thread of one person, on a host with
 * one account, draws none and keeps the spacing it always had. Once several accounts have written
 * in it, every human prompt names its author, your own included. An author is read from the host's
 * list now, so a rename or new image shows on old prompts, and from the stamp the prompt carries
 * when the account is gone.
 */
export function createUserAttribution(input: UserAttributionInput): UserAttribution {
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
    if (!stamped || !current) return stamped;
    return { accountId: current.id, label: current.label, avatarRevision: current.avatarRevision };
  }

  const authorIds = new Set<string>();
  for (const message of input.messages) {
    const author = stampedAuthor(message);
    if (author) authorIds.add(author.accountId);
  }
  const everyAuthorListed =
    accounts === null || [...authorIds].every((accountId) => live.has(accountId));
  const isShared = (accounts?.length ?? 0) > 1 || authorIds.size > 1 || !everyAuthorListed;

  /** Prompts from one author, or from one agent, read as one run. */
  function runOf(message: UserMessageItem): string {
    if (message.sender) return `agent:${message.sender.id}`;
    return `human:${stampedAuthor(message)?.accountId ?? ""}`;
  }

  return {
    describe(message, above) {
      if (!isShared) return NO_LINE;
      const author = resolve(message);
      if (above === null) return { author, startsRun: false };
      const startsRun = runOf(above) !== runOf(message);
      return { author: startsRun ? author : null, startsRun };
    },
  };
}
