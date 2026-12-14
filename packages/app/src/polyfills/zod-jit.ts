// Browsers and Electron keep Zod's compiled parsers: V8 optimises them. See zod-jit.native.ts.
export function configureZodJit(): void {}
