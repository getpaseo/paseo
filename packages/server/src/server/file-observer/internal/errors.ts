/** Exact observation refused a tree with more entries than its inventory keeps. */
export class FileObservationLimitError extends Error {
  constructor(
    readonly root: string,
    readonly limit: number,
  ) {
    super(`Recursive file observation exceeded ${limit} entries under ${root}`);
    this.name = "FileObservationLimitError";
  }
}

/** A per-directory watch backend refused a tree with more directories than it will watch. */
export class FileObservationDirectoryLimitError extends Error {
  constructor(
    readonly root: string,
    readonly limit: number,
  ) {
    super(`Recursive file observation exceeded ${limit} directories under ${root}`);
    this.name = "FileObservationDirectoryLimitError";
  }
}
