import type { CliLogin } from "./cli-login.js";

export const codexLogin: CliLogin = {
  args: ["login", "--device-auth"],
  prompt: "one-time code",
  deviceCode: (text) => /^\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+)\s*$/im.exec(text)?.[1],
  status: {
    args: ["login", "status"],
    connected(stdout, stderr) {
      return /\blogged in using\b/i.test(stdout + "\n" + stderr);
    },
  },
  logout: ["logout"],
};

export const codexLoginErrors = [
  /\brefresh_token_(?:expired|reused|invalidated|revoked)\b/i,
  /\byour access token could not be refreshed[^\r\n]{0,150}\. please (?:log out and )?sign in again/i,
];
