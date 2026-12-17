import { z } from "zod";

// Zod compiles a parser for each object schema with `new Function` the first time it parses.
// Hermes has no JIT: it pays to compile that source at runtime and the result runs no faster than
// Zod's plain parser. A cold launch on Android spent about 145 ms less in Zod with this off.
// A schema reads the setting when it is constructed, so this runs before any schema module loads.
export function configureZodJit(): void {
  z.config({ jitless: true });
}
