export type StatusLoaderBucket =
  | "needs_input"
  | "failed"
  | "running"
  | "waiting"
  | "attention"
  | "done";

export function shouldRenderSyncedStatusLoader(input: {
  bucket: StatusLoaderBucket | null | undefined;
}): boolean {
  return input.bucket === "running";
}
