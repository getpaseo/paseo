// How the app makes the ID of a provider it adds to config.
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";

/** The part of a name a provider ID may hold. Empty when the name has none of it. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * `slug`, made to start with a letter and numbered until no provider holds it. A built-in holds its
 * ID whether or not the host lists it.
 */
export function firstFreeProviderId(slug: string, taken: ReadonlySet<string>): string {
  const stem = /^[a-z]/.test(slug) ? slug : ["provider", slug].filter(Boolean).join("-");
  let id = stem;
  for (let suffix = 2; taken.has(id) || BUILTIN_PROVIDER_IDS.includes(id); suffix += 1) {
    id = `${stem}-${suffix}`;
  }
  return id;
}
