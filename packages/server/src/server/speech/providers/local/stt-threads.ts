export const LOCAL_STT_THREADS_ENV = "PASEO_LOCAL_STT_THREADS";

const MIN_DEFAULT_STT_THREADS = 2;
const MAX_DEFAULT_STT_THREADS = 4;

export interface ResolveLocalSttThreadsInput {
  env: NodeJS.ProcessEnv;
  availableParallelism: number;
}

// Half the cores, between 2 and 4. Past 4 threads the recognizer stops getting faster and
// starts competing with the agents that run on the same machine.
export function defaultLocalSttThreads(availableParallelism: number): number {
  const cores = Math.max(1, Math.floor(availableParallelism));
  const half = Math.floor(cores / 2);
  return Math.min(
    cores,
    Math.max(MIN_DEFAULT_STT_THREADS, Math.min(MAX_DEFAULT_STT_THREADS, half)),
  );
}

export function resolveLocalSttThreads(input: ResolveLocalSttThreadsInput): number {
  const raw = input.env[LOCAL_STT_THREADS_ENV]?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const requested = Number(raw);
    if (requested > 0) {
      return requested;
    }
  }
  return defaultLocalSttThreads(input.availableParallelism);
}
