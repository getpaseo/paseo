import { describe, expect, it } from "vitest";
import { formatCommandLine, readLaunchCommand, submitCommand, typeCommand } from "./command-line";

const run = (...argv: string[]) => ({ status: "ready", argv });
const invalid = (problem: string) => ({ status: "invalid", problem });

describe("a launch command typed like in a terminal", () => {
  it("splits words on spaces, tabs and line breaks", () => {
    expect(readLaunchCommand("  my-agent \t--acp\n--verbose  ")).toEqual(
      run("my-agent", "--acp", "--verbose"),
    );
  });

  it("keeps quoted text as one word and drops the quotes", () => {
    expect(
      readLaunchCommand(`"/opt/My Agent/bin" --name="Work account" --note 'say "hi"'`),
    ).toEqual(run("/opt/My Agent/bin", "--name=Work account", "--note", 'say "hi"'));
  });

  it("lets a backslash keep a space or a quote", () => {
    expect(readLaunchCommand(String.raw`my\ agent --say \"hi\" "a \"b\""`)).toEqual(
      run("my agent", "--say", '"hi"', 'a "b"'),
    );
  });

  it("leaves every other backslash alone, so Windows paths survive", () => {
    expect(
      readLaunchCommand(String.raw`C:\tools\agent.exe --home \\server\share "D:\a b"`),
    ).toEqual(
      run(String.raw`C:\tools\agent.exe`, "--home", String.raw`\\server\share`, String.raw`D:\a b`),
    );
  });

  it.each([
    // Typed text between double quotes, and the word it is.
    [String.raw`"C:\dir\\"`, "C:\\dir\\"],
    [String.raw`"C:\My Work\\"`, "C:\\My Work\\"],
    [String.raw`"a\\\\"`, "a\\\\"],
    [String.raw`"a\\\"b"`, 'a\\"b'],
    [String.raw`"\\server\My Share"`, String.raw`\\server\My Share`],
  ])("pairs backslashes only in front of a double quote: %s", (typed, word) => {
    expect(readLaunchCommand(`my-agent ${typed} --acp`)).toEqual(run("my-agent", word, "--acp"));
  });

  it("leaves a quote open when an odd backslash keeps the closing one", () => {
    expect(readLaunchCommand(String.raw`my-agent "C:\dir\"`)).toEqual(invalid("unclosedQuote"));
  });

  it("passes shell syntax through as written", () => {
    expect(readLaunchCommand("my-agent $HOME *.json | cat && ls ~/x")).toEqual(
      run("my-agent", "$HOME", "*.json", "|", "cat", "&&", "ls", "~/x"),
    );
  });

  it("has nothing to run when only spaces were typed", () => {
    expect(readLaunchCommand("")).toEqual({ status: "empty" });
    expect(readLaunchCommand("  \n ")).toEqual({ status: "empty" });
  });

  it("refuses a command the host could not launch", () => {
    expect(readLaunchCommand('my-agent "--acp')).toEqual(invalid("unclosedQuote"));
    expect(readLaunchCommand("my-agent 'it")).toEqual(invalid("unclosedQuote"));
    expect(readLaunchCommand('my-agent ""')).toEqual(invalid("emptyArgument"));
    expect(readLaunchCommand("~/bin/my-agent --acp")).toEqual(invalid("homePath"));
    expect(readLaunchCommand("API_KEY=abc my-agent")).toEqual(invalid("assignment"));
  });

  it.each([
    [["my-agent", "--acp"], "my-agent --acp"],
    [["/opt/My Agent/bin", "--name=Work account"], '"/opt/My Agent/bin" "--name=Work account"'],
    [["a", 'say "hi"'], `a 'say "hi"'`],
    [["a", "it's"], `a "it's"`],
    [["C:\\tools\\agent.exe", "D:\\dir\\"], `C:\\tools\\agent.exe 'D:\\dir\\'`],
  ])("writes %j back so it reads the same", (argv, line) => {
    expect(formatCommandLine(argv)).toBe(line);
    expect(readLaunchCommand(line)).toEqual(run(...argv));
  });

  it("reads back arguments that mix quotes and backslashes", () => {
    const argv = ["a", `it's "quoted"`, "it's\\", `\\"`, "back\\ slash", "tab\there", "new\nline"];
    expect(readLaunchCommand(formatCommandLine(argv))).toEqual(run(...argv));
  });
});

describe("a launch command field", () => {
  it("gives the arguments of a command it accepts", () => {
    expect(submitCommand(typeCommand("my-agent --acp")).argv).toEqual(["my-agent", "--acp"]);
  });

  it("says why it refused a command, until the text changes", () => {
    const refused = submitCommand(typeCommand('my-agent "--acp'));

    expect(refused).toEqual({
      field: { text: 'my-agent "--acp', problem: "unclosedQuote" },
      argv: null,
    });
    expect(typeCommand('my-agent "--acp"').problem).toBeNull();
  });
});
