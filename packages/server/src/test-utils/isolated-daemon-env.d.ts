export declare const ISOLATED_TEST_CLEARED_ENV_KEYS: readonly string[];

export declare function createIsolatedTestDaemonEnv(
  baseEnv: NodeJS.ProcessEnv,
  home: string,
): NodeJS.ProcessEnv;

export declare function applyIsolatedTestHomeToProcessEnv(
  home: string,
  targetEnv?: NodeJS.ProcessEnv,
): () => void;
