export class ArchiveWorkspaceMismatchError extends Error {
  constructor() {
    super("Agent moved before workspace archive");
    this.name = "ArchiveWorkspaceMismatchError";
  }
}
