import { INJECTED_GIT_CONFIG_ENTRIES, toGitConfigArgs } from "../utils/git-repository-discovery.js";

/** The `-c` arguments `runGitCommand` adds, for launchers that run git themselves. */
export const INJECTED_GIT_CONFIG_ARGS: readonly string[] = toGitConfigArgs(
  INJECTED_GIT_CONFIG_ENTRIES,
);
