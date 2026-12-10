import type { TFunction } from "i18next";
import type { PluginRegistryIndex } from "@getpaseo/protocol/plugin-registry";

export type PluginCategory = PluginRegistryIndex["categories"][number];
export type CategorySlug = string;

const FALLBACK_CATEGORY_SLUGS = [
  "daemon-management",
  "themes",
  "providers",
  "orchestration",
  "git",
  "workspaces",
  "sidebar",
  "extras",
  "utils",
] as const;

export type KnownCategorySlug = (typeof FALLBACK_CATEGORY_SLUGS)[number];

const KNOWN_CATEGORY_SLUG_SET = new Set<string>(FALLBACK_CATEGORY_SLUGS);

export const FALLBACK_CATEGORIES: readonly PluginCategory[] = FALLBACK_CATEGORY_SLUGS.map(
  (slug) => ({ slug, label: slug }),
);

const VALID_CATEGORY_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Categories from the registry index in display order, dropping non-URL-safe slugs and falling
 * back to the built-in slug list when `index.categories` is absent, empty, or has no valid slugs.
 */
export function resolveCategories(
  categories: readonly PluginCategory[] | undefined,
): PluginCategory[] {
  const valid = (categories ?? []).filter((category) => VALID_CATEGORY_SLUG.test(category.slug));
  return valid.length > 0 ? valid : [...FALLBACK_CATEGORIES];
}

export function isKnownCategorySlug(slug: string): slug is KnownCategorySlug {
  return KNOWN_CATEGORY_SLUG_SET.has(slug);
}

/** Category entry for `slug` in `categories`, or `null` when unlisted. */
export function findCategory(
  slug: string,
  categories: readonly PluginCategory[] = FALLBACK_CATEGORIES,
): PluginCategory | null {
  return categories.find((category) => category.slug === slug) ?? null;
}

/** Category slug when `slug` exists in `categories`, or `null` when unlisted. */
export function getCategory(
  slug: string,
  categories: readonly PluginCategory[] = FALLBACK_CATEGORIES,
): CategorySlug | null {
  return findCategory(slug, categories)?.slug ?? null;
}

/** Localized label for known site categories, falling back to the registry label or slug. */
export function categoryLabel(
  category: PluginCategory | string,
  t: TFunction,
  categories: readonly PluginCategory[] = FALLBACK_CATEGORIES,
): string {
  const slug = typeof category === "string" ? category : category.slug;
  if (isKnownCategorySlug(slug)) return t(`plugins.categories.${slug}.label`);
  if (typeof category !== "string") return category.label;
  return findCategory(slug, categories)?.label ?? slug;
}

/** Localized description for known site categories, falling back to the registry description or label. */
export function categoryDescription(category: PluginCategory, t: TFunction): string {
  if (isKnownCategorySlug(category.slug))
    return t(`plugins.categories.${category.slug}.description`);
  return category.description ?? category.label;
}
