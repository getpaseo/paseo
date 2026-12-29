/** What Hub itself answered, when a request reached it and failed. */
export interface HubProblem {
  status: number;
  code?: string;
}

export class HubCommandError extends Error {
  // Private so `--json` error output, which spreads the error, does not gain a field.
  readonly #hubProblem: HubProblem | undefined;

  constructor(
    readonly code: string,
    message: string,
    readonly details?: string,
    hubProblem?: HubProblem,
  ) {
    super(message);
    this.name = "HubCommandError";
    this.#hubProblem = hubProblem;
  }

  get hubProblem(): HubProblem | undefined {
    return this.#hubProblem;
  }
}
