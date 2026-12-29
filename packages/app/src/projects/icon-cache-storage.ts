import { startupAsyncStorage } from "@/runtime/startup-storage";
import type { ProjectIconCacheStorage } from "./icon-cache";

export const PROJECT_ICON_CACHE_STARTUP_PREFETCH_KEY: string | null = "@paseo:project-icon-cache";
export const projectIconCacheStorage: ProjectIconCacheStorage = startupAsyncStorage;
