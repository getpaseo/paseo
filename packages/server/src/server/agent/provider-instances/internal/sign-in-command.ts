/** A leading `NAME=value` entry of a sign-in command sets the environment rather than running. */
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const PLAIN_POSIX = /^[A-Za-z0-9_./:=@%+-]+$/;
const PLAIN_CMD = /^[A-Za-z0-9_.\\/:=@+-]+$/;

interface SignInCommandParts {
  env: [name: string, value: string][];
  argv: string[];
}

function splitEnvironment(command: readonly string[]): SignInCommandParts {
  const env: SignInCommandParts["env"] = [];
  for (const entry of command) {
    const assignment = ASSIGNMENT.exec(entry);
    if (!assignment) break;
    env.push([assignment[1], assignment[2]]);
  }
  return { env, argv: command.slice(env.length) };
}

function quotePosix(value: string): string {
  return PLAIN_POSIX.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatPosix({ env, argv }: SignInCommandParts): string {
  return [
    ...env.map(([name, value]) => `${name}=${quotePosix(value)}`),
    ...argv.map(quotePosix),
  ].join(" ");
}

function quoteCmd(value: string): string {
  // A backslash before the closing quote would escape it for the program that parses the line.
  return PLAIN_CMD.test(value) ? value : `"${value.replace(/(\\+)$/, "$1$1")}"`;
}

/** cmd.exe has no way to quote these inside a typed line. */
const UNQUOTABLE_CMD = /["%\r\n]/;
/** The quotes around a child shell's command leave these to the shell it is typed into. */
const UNQUOTABLE_CHILD_CMD = /["%\r\n&|<>^]/;

function formatCmd({ env, argv }: SignInCommandParts): string | undefined {
  const unquotable = env.length > 0 ? UNQUOTABLE_CHILD_CMD : UNQUOTABLE_CMD;
  if ([...env.flat(), ...argv].some((value) => unquotable.test(value))) return undefined;
  const command = argv.map(quoteCmd).join(" ");
  if (env.length === 0) return command;
  // What `set` changes outlives the command in the terminal it is typed into, unlike a child's.
  const assignments = env.map(([name, value]) => `set "${name}=${value}" && `).join("");
  return `cmd /s /c "${assignments}${command}"`;
}

/**
 * The line a user pastes into the host's default terminal to run `command`, or undefined when that
 * shell cannot express it or nothing is left to run.
 */
export function formatSignInCommand(
  command: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const parts = splitEnvironment(command);
  // Assignments alone would not sign in, only change the terminal they are typed into.
  if (parts.argv.length === 0) return undefined;
  return platform === "win32" ? formatCmd(parts) : formatPosix(parts);
}
