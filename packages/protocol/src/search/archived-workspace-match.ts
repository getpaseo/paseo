import { compareMatchClasses, textFieldsMatchClass, type MatchClass } from "./text-match.js";

export interface ArchivedWorkspaceMatch<TAgent> {
  /** How closely the workspace matched, through its names or its closest agent. */
  matchClass: MatchClass;
  /** Agents matched together with the names, closest first. Empty when the names matched. */
  agents: TAgent[];
}

/**
 * Matches an archived workspace by the names people recall, as agent history search does: the
 * workspace's own names, or those together with one agent's title. Null when it does not match.
 *
 * The host filters its archive with this and the app ranks the archive it holds with it, so a
 * row the app shows on a keystroke is one the host would also return.
 */
export function matchArchivedWorkspace<TAgent extends { title?: string | null }>(input: {
  query: string;
  /** The workspace's display name, project name and branch. */
  names: readonly string[];
  /** Most relevant first. A tie keeps this order. */
  agents: readonly TAgent[];
}): ArchivedWorkspaceMatch<TAgent> | null {
  const classOf = (fields: string[]) =>
    textFieldsMatchClass(input.query, fields, { typoTolerant: true });
  const names = [...input.names];
  const own = classOf(names);
  if (own) return { matchClass: own, agents: [] };
  const matched: { agent: TAgent; matchClass: MatchClass }[] = [];
  for (const agent of input.agents) {
    const matchClass = classOf([...names, agent.title ?? ""]);
    if (matchClass) matched.push({ agent, matchClass });
  }
  if (matched.length === 0) return null;
  matched.sort((left, right) => compareMatchClasses(left.matchClass, right.matchClass));
  return { matchClass: matched[0].matchClass, agents: matched.map((each) => each.agent) };
}
