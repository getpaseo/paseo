type YamlNode = string | null | Map<string, YamlNode>;

interface Frame {
  indent: number;
  map: Map<string, YamlNode>;
  openKey?: string;
}

class MalformedYamlError extends Error {}

function parseQuoted(text: string): { value: string; next: number } {
  if (text[0] === '"') {
    for (let i = 1; i < text.length; i++) {
      if (text[i] === "\\") i++;
      else if (text[i] === '"') {
        try {
          return { value: JSON.parse(text.slice(0, i + 1)) as string, next: i + 1 };
        } catch {
          throw new MalformedYamlError();
        }
      }
    }
    throw new MalformedYamlError();
  }
  for (let i = 1; i < text.length; i++) {
    if (text[i] !== "'") continue;
    if (text[i + 1] === "'") i++;
    else return { value: text.slice(1, i).replaceAll("''", "'"), next: i + 1 };
  }
  throw new MalformedYamlError();
}

function parseScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed[0] === "#") return null;
  if (trimmed[0] === '"' || trimmed[0] === "'") {
    const { value, next } = parseQuoted(trimmed);
    const trailing = trimmed.slice(next);
    if (trailing && !/^[\t ]+(?:#.*)?$|^[\t ]*$/.test(trailing)) throw new MalformedYamlError();
    return value;
  }
  const plain = trimmed.replace(/[\t ]#.*$/, "").trimEnd();
  if (!plain || plain === "~" || plain === "null" || plain === "Null" || plain === "NULL") {
    return null;
  }
  if (/^[&*!%@`?,[\]{}|>'"#]/.test(plain) || /:\s|:$/.test(plain)) throw new MalformedYamlError();
  return plain;
}

function splitEntry(content: string): [string, string] {
  if (content[0] === '"' || content[0] === "'") {
    const { value: key, next } = parseQuoted(content);
    const rest = content.slice(next).trimStart();
    if (!key || !/^:(?:[\t ]|$)/.test(rest)) throw new MalformedYamlError();
    return [key, rest.slice(1)];
  }
  const colonAt = content.replace(/[\t ]#.*$/, "").search(/:(?:[\t ]|$)/);
  if (colonAt <= 0) throw new MalformedYamlError();
  return [content.slice(0, colonAt).trim(), content.slice(colonAt + 1)];
}

function resolveFrame(stack: Frame[], indent: number): Frame {
  let top = stack[stack.length - 1]!;
  if (top.openKey !== undefined && indent > top.indent) {
    const child = new Map<string, YamlNode>();
    top.map.set(top.openKey, child);
    top.openKey = undefined;
    top = { indent, map: child };
    stack.push(top);
    return top;
  }
  top.openKey = undefined;
  while (stack.length > 1 && indent < top.indent) {
    stack.pop();
    top = stack[stack.length - 1]!;
  }
  if (indent !== top.indent) throw new MalformedYamlError();
  return top;
}

function parseHostsYaml(raw: string): Map<string, YamlNode> {
  const root = new Map<string, YamlNode>();
  const stack: Frame[] = [{ indent: 0, map: root }];
  for (const rawLine of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const leading = /^[ \t]*/.exec(rawLine)![0];
    const content = rawLine.slice(leading.length);
    if (!content || content[0] === "#") continue;
    if (leading.includes("\t")) throw new MalformedYamlError();
    if (leading.length === 0 && root.size === 0 && /^---(?:[\t ]+#.*)?$/.test(content)) continue;

    const frame = resolveFrame(stack, leading.length);
    const [key, rest] = splitEntry(content);
    if (frame.map.has(key)) throw new MalformedYamlError();
    const trimmed = rest.trim();
    if (!trimmed || trimmed[0] === "#") {
      frame.map.set(key, null);
      frame.openKey = key;
    } else if (/^\{\s*\}(?:[\t ]+#.*)?$/.test(trimmed)) {
      frame.map.set(key, new Map());
    } else {
      frame.map.set(key, parseScalar(trimmed));
    }
  }
  return root;
}

export function validToken(value: YamlNode | undefined): string | undefined {
  return typeof value === "string" && /^[!-~]+$/.test(value) ? value : undefined;
}

function validUser(value: YamlNode | undefined): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)
    ? value
    : undefined;
}

export type GithubLogin = { token: string } | { keyringUser: string; multiAccount: boolean };

export function extractGithubComLogin(raw: string): GithubLogin | undefined {
  let root: Map<string, YamlNode>;
  try {
    root = parseHostsYaml(raw);
  } catch (error) {
    if (error instanceof MalformedYamlError) return undefined;
    throw error;
  }

  const githubHosts = [...root.entries()].filter(([host]) => host.toLowerCase() === "github.com");
  const githubHost = githubHosts.length === 1 ? githubHosts[0]![1] : undefined;
  if (!(githubHost instanceof Map)) return undefined;

  if (githubHost.has("users")) {
    const users = githubHost.get("users");
    const activeUser = validUser(githubHost.get("user"));
    if (!(users instanceof Map) || !activeUser) return undefined;
    const account = users.get(activeUser);
    // gh leaves the active user's entry empty when it stores the login in the keyring.
    if (account === null || (account instanceof Map && !account.has("oauth_token"))) {
      return { keyringUser: activeUser, multiAccount: true };
    }
    if (!(account instanceof Map)) return undefined;
    const token = validToken(account.get("oauth_token"));
    return token ? { token } : undefined;
  }

  if (githubHost.has("oauth_token")) {
    const token = validToken(githubHost.get("oauth_token"));
    return token ? { token } : undefined;
  }

  const activeUser = validUser(githubHost.get("user"));
  return activeUser ? { keyringUser: activeUser, multiAccount: false } : undefined;
}
