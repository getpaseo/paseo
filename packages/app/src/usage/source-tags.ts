import type { UsageReportEntry } from "./types";

/**
 * Short marks that tell apart two logins of one source, which the sidebar draws with one icon, by
 * report id. Each takes what its providers' names add to the source's name ("Work" from
 * "Claude (Work)"), else its account's, so the one plainly named may stay unmarked. When those
 * would not tell the logins apart, they are numbered in card order. Words every name starts with
 * are dropped, because the mark is cut short.
 */
export function usageSourceTags(entries: readonly UsageReportEntry[]): Map<string, string> {
  const tags = new Map<string, string>();
  for (const logins of groupBySource(entries)) {
    if (logins.length < 2) continue;
    const named = withoutSharedStart(logins.map(tagNames));
    const distinct = new Set(named).size === named.length;
    logins.forEach((entry, index) => {
      const tag = distinct ? named[index]! : String(index + 1);
      if (tag !== "") tags.set(entry.id, tag);
    });
  }
  return tags;
}

function groupBySource(entries: readonly UsageReportEntry[]): UsageReportEntry[][] {
  const groups = new Map<string, UsageReportEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.sourceId);
    if (group) group.push(entry);
    else groups.set(entry.sourceId, [entry]);
  }
  return [...groups.values()];
}

function tagNames(entry: UsageReportEntry): string[] {
  const instances = entry.providerInstances ?? [];
  const names =
    instances.length === 0
      ? [accountTag(entry.account.label ?? "")]
      : instances.map((instance) => addedName(instance.label, entry.sourceLabel));
  return names.filter((name) => name !== "");
}

/** One tag per login. Every name keeps at least one word. */
function withoutSharedStart(logins: string[][]): string[] {
  const names = logins.flat().map((name) => name.split(/\s+/));
  let shared = 0;
  while (
    names.length > 1 &&
    names.every((words) => words.length > shared + 1 && words[shared] === names[0]![shared])
  ) {
    shared += 1;
  }
  return logins.map((own) =>
    own.map((name) => name.split(/\s+/).slice(shared).join(" ")).join(" · "),
  );
}

/** An email is known by its mailbox; any other account name by its last word. */
function accountTag(label: string): string {
  const [mailbox, domain] = label.split("@");
  if (domain !== undefined) return mailbox!;
  return label.trim().split(/\s+/).at(-1) ?? "";
}

/** "Claude (Work)", "Claude - Work" and "Claude Work" each add "Work" to "Claude". */
function addedName(label: string, sourceLabel: string): string {
  const prefixed =
    label.toLowerCase().startsWith(sourceLabel.toLowerCase()) &&
    !/^[\p{L}\p{N}]/u.test(label.slice(sourceLabel.length));
  if (!prefixed) return label.trim();
  const rest = label.slice(sourceLabel.length).trim();
  const bracketed = /^[([](.*)[)\]]$/.exec(rest);
  if (bracketed) return bracketed[1]!.trim();
  return rest.replace(/^[-–—·:|/]+/, "").trim();
}
