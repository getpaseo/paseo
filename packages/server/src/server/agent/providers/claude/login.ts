import type { CliLogin } from "../cli-login.js";

export const claudeLogin: CliLogin = {
  args: ["auth", "login"],
  prompt: "paste code",
  signInUrl: (text) => /visit:\s*(https:\/\/\S+)/i.exec(text)?.[1],
  envKeys: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
  status: {
    args: ["auth", "status", "--json"],
    connected(stdout) {
      return JSON.parse(stdout)?.loggedIn === true;
    },
  },
  logout: ["auth", "logout"],
};

export const claudeLoginErrors = [
  /\bfailed to authenticate\b/i,
  /\bauthentication_error\b/,
  /\bclaude auth login\b/i,
  /\bplease run \/login\b/i,
];
