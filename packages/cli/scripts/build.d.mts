import type { Plugin } from "esbuild";

export const externalServerExceptThinSubpaths: Plugin;

export interface BuildCliOptions {
  outDir?: string;
  conditions?: string[];
  minify?: boolean;
  clean?: boolean;
}

export function buildCli(options?: BuildCliOptions): Promise<{
  entrypoint: string;
  outDir: string;
}>;
