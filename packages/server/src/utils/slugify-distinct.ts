import { createHash } from "node:crypto";
import { slugify } from "@getpaseo/protocol/branch-slug";

const NON_ASCII = /\P{ASCII}/u;

/**
 * Like `slugify`, but a name containing non-ASCII characters keeps them distinguishable.
 * `slugify` drops those characters, so `機能追加` becomes empty and `feat/ログイン` and
 * `feat/設定` both become `feat`. Such names get a short hash of the original appended
 * (`feat-3f2a9c1e`), or `fallback-<hash>` when nothing ASCII is left. Pure-ASCII names
 * come back exactly as `slugify` returns them.
 */
export interface SlugifyDistinctOptions {
  input: string;
  fallback: string;
}

export function slugifyDistinct(options: SlugifyDistinctOptions): string {
  const slug = slugify(options.input);
  if (!NON_ASCII.test(options.input)) {
    return slug;
  }
  const hash = createHash("sha256")
    .update(options.input.normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `${slug || options.fallback}-${hash}`;
}
