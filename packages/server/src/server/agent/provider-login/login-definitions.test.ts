import { describe, expect, test } from "vitest";
import { isProviderAuthRequiredError } from "./auth-error.js";
import { CLAUDE_LOGIN, CODEX_LOGIN, stripTerminalEscapes } from "./login-definitions.js";

const URL = "https://claude.com/cai/oauth/authorize?code=true&client_id=abc&state=xyz";

describe("Claude login", () => {
  test("reads the sign-in URL out of its OSC 8 hyperlink once the paste prompt is out", () => {
    const visit = `If the browser didn't open, visit: \u001b]8;;${URL}\u0007${URL}\u001b]8;;\u0007\n`;
    const opening = "Opening browser to sign in…\n";

    expect(CLAUDE_LOGIN.parsePrompt(opening + visit)).toBeNull();
    expect(CLAUDE_LOGIN.parsePrompt(`${opening}${visit}Paste code here if prompted > `)).toEqual({
      url: URL,
    });
  });

  test("accepts the ST terminator and plain output", () => {
    const st = `visit: \u001b]8;;${URL}\u001b\\${URL}\u001b]8;;\u001b\\\nPaste code here if prompted >`;
    expect(CLAUDE_LOGIN.parsePrompt(st)).toEqual({ url: URL });
    expect(CLAUDE_LOGIN.parsePrompt(`visit: ${URL}\nPaste code here if prompted >`)).toEqual({
      url: URL,
    });
  });

  test("reads loggedIn from `auth status --json`", () => {
    const status = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    expect(CLAUDE_LOGIN.isLoggedIn(status('{"loggedIn":true,"authMethod":"claude.ai"}'))).toBe(
      true,
    );
    expect(CLAUDE_LOGIN.isLoggedIn(status('{"loggedIn":false}'))).toBe(false);
    expect(CLAUDE_LOGIN.isLoggedIn(status("Logged in"))).toBe(false);
  });
});

describe("Codex login", () => {
  const output = [
    "",
    "Follow these steps to sign in with ChatGPT using device code authorization:",
    "",
    "1. Open this link in your browser and sign in to your account",
    "   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
    "",
    "2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m",
    "   \u001b[94mABCD-12345\u001b[0m",
    "",
  ].join("\n");

  test("reads the link and the one-time code", () => {
    expect(CODEX_LOGIN.parsePrompt(output)).toEqual({
      url: "https://auth.openai.com/codex/device",
      userCode: "ABCD-12345",
    });
    expect(CODEX_LOGIN.parsePrompt(output.slice(0, output.indexOf("ABCD")))).toBeNull();
  });

  test("is logged in when `login status` exits 0 and says so", () => {
    expect(
      CODEX_LOGIN.isLoggedIn({ exitCode: 0, stdout: "", stderr: "Logged in using ChatGPT\n" }),
    ).toBe(true);
    expect(CODEX_LOGIN.isLoggedIn({ exitCode: 1, stdout: "", stderr: "Not logged in\n" })).toBe(
      false,
    );
  });
});

test("stripTerminalEscapes removes hyperlinks and colors", () => {
  expect(stripTerminalEscapes(`\u001b[1ma\u001b[0m \u001b]8;;${URL}\u0007b\u001b]8;;\u0007`)).toBe(
    "a b",
  );
});

describe("isProviderAuthRequiredError", () => {
  test("matches Claude's expired-login error", () => {
    expect(
      isProviderAuthRequiredError(
        "Failed to authenticate: this login reached its time limit ... Run `claude auth login`",
      ),
    ).toBe(true);
    expect(
      isProviderAuthRequiredError(
        "Failed to authenticate: this login reached its time limit and has expired. Run `claude auth login` to sign in again.",
      ),
    ).toBe(true);
  });

  test("matches Claude's rejected-credentials API error", () => {
    expect(
      isProviderAuthRequiredError(
        'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}',
      ),
    ).toBe(true);
    expect(isProviderAuthRequiredError("Invalid API key · Please run /login")).toBe(true);
  });

  test("leaves other failures alone", () => {
    expect(isProviderAuthRequiredError("Claude Code process exited with code 1")).toBe(false);
    expect(isProviderAuthRequiredError("API Error: 529 Overloaded")).toBe(false);
    expect(isProviderAuthRequiredError("You've hit your usage limit")).toBe(false);
    expect(isProviderAuthRequiredError(undefined)).toBe(false);
  });
});
