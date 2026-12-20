export function stripSearchCarriageReturns(text: string): string {
  return text.includes("\r") ? text.replace(/\r/g, "") : text;
}

const SEARCH_ENTITY_PATTERN = /&(?:amp|lt|gt|quot|#39|apos|nbsp);/g;

const SEARCH_ENTITY_REPLACEMENTS: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

function decodeSearchEntity(entity: string): string {
  return SEARCH_ENTITY_REPLACEMENTS[entity] ?? entity;
}

export function normalizeSearchText(raw: string): string {
  const haystack = raw.includes("&") ? raw.replace(SEARCH_ENTITY_PATTERN, decodeSearchEntity) : raw;
  return haystack.toLowerCase();
}
