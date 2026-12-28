import { enableCompileCache } from "../src/server/compile-cache.js";

enableCompileCache(process.env);
// Dynamic, so the supervisor's modules compile after the cache is on.
await import("./supervisor-main.js");
