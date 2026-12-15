/** The connected host predates the requested capability. Retrying cannot help until it is updated. */
export class UnsupportedHostError extends Error {
  override readonly name = "UnsupportedHostError";
}
