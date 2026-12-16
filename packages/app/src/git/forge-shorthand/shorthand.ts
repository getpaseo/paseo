import type { ForgeWeb } from "@getpaseo/protocol/messages";
import type { ForgeReferenceSigil } from "@/git/client-forge-module";
import { forgeFromRemoteUrl } from "@/git/forge";
import { getClientForgeLogicModule } from "@/git/forges";
import { buildForgeReferenceUrl } from "@/git/forge-url";

/**
 * Shorthand references in prose, such as `#12`, `!12` or `owner/repo#12`,
 * resolved against one workspace remote.
 */
export interface ForgeShorthand {
  /** Regex source for recognizing references in Markdown text. */
  pattern: string;
  /** Web URL for a recognized reference, or null. */
  resolve(text: string): string | null;
}

// Keep these in the syntax shared by JavaScript, ICU and java.util.regex: the
// pattern runs in the native Markdown engines too.
const REPO = String.raw`[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+`;
const NUMBER = String.raw`[1-9][0-9]{0,8}`;
// A reference never continues a word, path, URL fragment or entity.
const BEFORE = String.raw`(?<![A-Za-z0-9_./@#!&-])`;
const AFTER = String.raw`(?![A-Za-z0-9_])`;
const REFERENCE = new RegExp(String.raw`^(?:(${REPO}))?([#!])(${NUMBER})$`);

export function createForgeShorthand(input: {
  forge: string | null | undefined;
  remoteUrl: string | null | undefined;
  forgeWeb?: ForgeWeb | null;
}): ForgeShorthand | null {
  const remoteUrl = input.remoteUrl;
  const forge = input.forge || forgeFromRemoteUrl(remoteUrl);
  if (!forge || !remoteUrl) return null;
  const sigils = forgeSigils(forge).filter(
    (sigil) =>
      buildForgeReferenceUrl(forge, { remoteUrl, forgeWeb: input.forgeWeb, sigil, number: 1 }) !==
      null,
  );
  if (sigils.length === 0) return null;
  return {
    pattern: `${BEFORE}(?:${REPO})?[${sigils.join("")}]${NUMBER}${AFTER}`,
    resolve(text) {
      const match = REFERENCE.exec(text);
      if (!match) return null;
      return buildForgeReferenceUrl(forge, {
        remoteUrl,
        forgeWeb: input.forgeWeb,
        repo: match[1] ?? null,
        sigil: match[2] as ForgeReferenceSigil,
        number: Number(match[3]),
      });
    },
  };
}

/** Bare `#N` / `!N` follows the only same-number forge URL in this message. */
export function bindForgeShorthandToMessage(s: ForgeShorthand, source: string): ForgeShorthand {
  const probe = s.resolve("#1") ?? s.resolve("!1");
  let origin = "";
  try {
    origin = probe ? new URL(probe).origin : "";
  } catch {
    origin = "";
  }
  const chosen = new Map<string, { repo: string; url: string } | null>();
  const prose = source.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/(^|[^`])`[^`\n]*`/g, "$1 ");
  const urls =
    /https?:\/\/([^/\s<>()"'`]+)\/((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)(\/-)?\/(issues|pull|merge_requests)\/([1-9][0-9]{0,8})(?![A-Za-z0-9])/gi;
  if (origin) {
    for (const match of prose.matchAll(urls)) {
      let parsed: URL;
      try {
        parsed = new URL(match[0]);
      } catch {
        continue;
      }
      if (parsed.origin !== origin) continue;
      const repo = match[2];
      const kind = match[4].toLowerCase();
      const key = (kind === "merge_requests" ? "!" : "#") + match[5];
      const url = `${parsed.origin}/${repo}${match[3] ?? ""}/${kind}/${match[5]}`;
      const previous = chosen.get(key);
      if (previous === undefined) chosen.set(key, { repo, url });
      else if (previous && previous.repo !== repo) chosen.set(key, null);
    }
  }
  return { pattern: s.pattern, resolve: (t) => chosen.get(t)?.url ?? s.resolve(t) };
}

function forgeSigils(forge: string): ForgeReferenceSigil[] {
  const paths = getClientForgeLogicModule(forge)?.urlGrammar?.referencePaths ?? [];
  return paths.flatMap((path) => (path.sigil ? [path.sigil] : []));
}
