// A launch command as the user types it in a terminal, and the list of arguments the host runs.
// The host starts it without a shell, so nothing here is expanded.

/** Why typed text is not a command the host could launch. */
export type LaunchCommandProblem = "unclosedQuote" | "emptyArgument" | "homePath" | "assignment";

export type LaunchCommand =
  | { status: "empty" }
  | { status: "ready"; argv: string[] }
  | { status: "invalid"; problem: LaunchCommandProblem };

/**
 * One piece of a command line, in this order: a gap between words, '...', "..." where a backslash
 * takes the next character with it, a backslash before a space or quote, plain text, any other
 * backslash (kept, so Windows paths survive) and a quote that never closes.
 */
const PIECE = /\s+|'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s"'])|[^\s"'\\]+|\\|(["'])/g;

/**
 * The text between double quotes. Backslashes are kept as written, so "\\server\share" stays, except
 * in front of a double quote, including the closing one: there two are one, and an odd one left
 * over keeps the quote.
 */
function readDoubleQuoted(text: string): string {
  return text.replace(/\\+(?="|$)/g, (run) => run.slice(0, Math.floor(run.length / 2)));
}

/** The words of a command line, or null when a quote never closes. */
function splitWords(text: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (const [piece, single, double, escaped, unclosed] of text.matchAll(PIECE)) {
    if (unclosed !== undefined) return null;
    if (/^\s/.test(piece)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      const quoted = double === undefined ? undefined : readDoubleQuoted(double);
      word = (word ?? "") + (single ?? quoted ?? escaped ?? piece);
    }
  }
  if (word !== null) words.push(word);
  return words;
}

function invalid(problem: LaunchCommandProblem): LaunchCommand {
  return { status: "invalid", problem };
}

export function readLaunchCommand(text: string): LaunchCommand {
  const argv = splitWords(text);
  if (!argv) return invalid("unclosedQuote");
  if (argv.length === 0) return { status: "empty" };
  if (argv.includes("")) return invalid("emptyArgument");
  const [program] = argv;
  if (program.startsWith("~")) return invalid("homePath");
  if (/^[A-Za-z_]\w*=/.test(program)) return invalid("assignment");
  return { status: "ready", argv };
}

/** What a Launch command field holds, and why it was last refused. */
export interface CommandField {
  text: string;
  /** Set by a refused submit, until the text changes. */
  problem: LaunchCommandProblem | null;
}

export function typeCommand(text: string): CommandField {
  return { text, problem: null };
}

/** Submitting the field: the arguments to write, or null and the field saying why. */
export function submitCommand(field: CommandField): { field: CommandField; argv: string[] | null } {
  const launch = readLaunchCommand(field.text);
  if (launch.status === "ready") return { field, argv: launch.argv };
  const problem = launch.status === "invalid" ? launch.problem : null;
  return { field: { ...field, problem }, argv: null };
}

/** An argument written so `readLaunchCommand` reads it back unchanged. */
function formatArgument(argument: string): string {
  const endsInBackslash = argument.endsWith("\\");
  if (/^[^\s"']+$/.test(argument) && !endsInBackslash) return argument;
  if (!argument.includes('"') && !endsInBackslash) return `"${argument}"`;
  // Nothing is special inside single quotes, so only a single quote has to sit outside them.
  return argument
    .split("'")
    .map((part) => `'${part}'`)
    .join(`"'"`);
}

export function formatCommandLine(argv: readonly string[]): string {
  return argv.map(formatArgument).join(" ");
}
