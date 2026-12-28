import { createServerFn } from "@tanstack/react-start";
import { getWebsiteCacheContext } from "./cloudflare-cache";
import { loadStarCount } from "./stars";

export const getStarCount = createServerFn({ method: "GET" }).handler(async () => {
  const stars = await loadStarCount(getWebsiteCacheContext());
  return { stars };
});
