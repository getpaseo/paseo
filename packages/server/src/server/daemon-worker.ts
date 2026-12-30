import { enableCompileCache } from "./compile-cache.js";

enableCompileCache(process.env);
// Dynamic, so the daemon's modules compile after the cache is on.
await import("./daemon-worker-main.js");
