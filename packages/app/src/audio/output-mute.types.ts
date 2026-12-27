/** One claim on muted output. Output stays muted while any lease is held. */
export interface OutputMuteLease {
  /** Safe to call more than once. */
  release(): void;
}

export interface OutputMute {
  readonly isSupported: boolean;
  /** Best effort and never throws: a device that cannot be muted must not interrupt a recording. */
  acquire(): OutputMuteLease;
}
