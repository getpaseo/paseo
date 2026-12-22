const fs = require("node:fs");
const path = require("node:path");

if (!process.env.LOGIN_TEST_DIR) process.exit(2);
const state = path.join(process.env.LOGIN_TEST_DIR, "signed-in");
const url = "https://example.com/login?private=1";
const args = process.argv.slice(2).join(" ");
switch (args) {
  case "--version":
    console.log("2.1.0 (Claude Code)");
    break;
  case "auth status --json":
    console.log(JSON.stringify({ loggedIn: fs.existsSync(state) }));
    break;
  case "login status":
    if (!fs.existsSync(state)) process.exit(1);
    console.error("Logged in using ChatGPT");
    break;
  case "auth logout":
  case "logout":
    fs.unlinkSync(state);
    break;
  case "login --device-auth":
    console.error(
      "Open this link\n\x1b[32m" + url + "\x1b[0m\nEnter this one-time code\nABCD-EFGH",
    );
    fs.writeFileSync(state, "yes");
    break;
  case "acp --login":
  case "auth login":
    fs.writeFileSync(state + ".pid", String(process.pid));
    console.log("If the browser didn't open, visit: " + url);
    console.log(
      args === "auth login" ? "Paste code here if prompted >" : "Then paste the authorization code",
    );
    process.stdin.once("data", (value) => {
      if (value.toString().trim() !== "example-code") {
        console.error(value.toString() + " " + url);
        process.exit(1);
      }
      fs.writeFileSync(state, "yes");
      process.exit(0);
    });
    break;
  default:
    // Opening stored history starts a session before the user submits a new turn.
    if (!process.argv.includes("--output-format")) process.exit(2);
    require("node:readline")
      .createInterface({ input: process.stdin })
      .on("line", (line) => {
        const frame = JSON.parse(line);
        if (frame.type === "control_request") {
          console.log(
            JSON.stringify({
              type: "control_response",
              response: {
                subtype: "success",
                request_id: frame.request_id,
                response: { commands: [], models: [], agents: [], claude_code_version: "2.1.300" },
              },
            }),
          );
        }
      });
}
