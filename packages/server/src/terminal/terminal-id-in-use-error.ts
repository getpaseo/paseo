/**
 * A create named an id that a terminal already has or is being created with. The message is the
 * wire value of `create_terminal_response.error`; it also crosses the worker socket as text.
 */
export class TerminalIdInUseError extends Error {
  constructor() {
    super("terminal_id_in_use");
    this.name = "TerminalIdInUseError";
  }
}
