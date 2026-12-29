import { startupAsyncStorage } from "@/runtime/startup-storage";
import type { ProjectIconCacheStorage } from "./icon-cache";

export const projectIconCacheUsesAsyncStorage = true;
export const projectIconCacheStorage: ProjectIconCacheStorage = startupAsyncStorage;
