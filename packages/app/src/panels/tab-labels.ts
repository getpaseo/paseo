/** Naming rules shared by a tab's React descriptor and the title read outside React. */

/** Null until the agent has a name of its own. */
export function resolveAgentLabel(title: string | null | undefined): string | null {
  if (typeof title !== "string") {
    return null;
  }
  const normalized = title.trim();
  if (!normalized) {
    return null;
  }
  if (normalized.toLowerCase() === "new agent") {
    return null;
  }
  return normalized;
}

export function terminalTabLabel(
  terminal: { title?: string | null; name?: string | null } | null | undefined,
  fallback: string,
): string {
  return (terminal?.title ?? terminal?.name)?.trim() || fallback;
}

export function browserTabLabel(input: { title: string; url: string }): string {
  const title = input.title.trim();
  if (title) {
    return title;
  }

  try {
    const parsed = new URL(input.url);
    return parsed.hostname || input.url;
  } catch {
    return input.url;
  }
}

// The task names the tab; the subagent type is supporting detail.
export function providerSubagentTabLabel(
  descriptor: { description?: string | null; title?: string | null } | null | undefined,
): string {
  return descriptor?.description?.trim() || descriptor?.title?.trim() || "Subagent";
}

export function draftTabLabel(input: {
  isCreating: boolean;
  pendingPrompt?: string | null;
  newAgentLabel: string;
}): string {
  return (input.isCreating && input.pendingPrompt?.trim()) || input.newAgentLabel;
}

export function fileTabLabel(path: string): string {
  return path.split("/").findLast(Boolean) ?? path;
}

export function commitDiffTabLabel(sha: string): string {
  return sha.slice(0, 7);
}
