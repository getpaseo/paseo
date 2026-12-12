import { createServerFn } from "@tanstack/react-start";
import { getWebsiteCacheContext } from "./cloudflare-cache";
import { loadContributors } from "./contributors";

export const getContributors = createServerFn({ method: "GET" }).handler(() =>
  loadContributors(getWebsiteCacheContext()),
);
