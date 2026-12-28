// A Claude Code stand-in that answers the control requests the Agent SDK sends before any prompt.
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });

lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "control_request") return;
  const response = {
    commands: [{ name: "fake-command", description: "", argumentHint: "" }],
    models: [{ value: "fake-model", displayName: "Fake model", description: "" }],
    account: {},
    output_style: "default",
    available_output_styles: [],
  };
  process.stdout.write(
    `${JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: message.request_id, response },
    })}\n`,
  );
});
lines.on("close", () => process.exit(0));
