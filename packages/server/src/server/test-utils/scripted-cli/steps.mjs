// A provider CLI for crash tests. The prompt itself says what the agent does, as a JSON list of
// steps, so one scenario runs against every provider protocol:
//   ["say", text]          reply with text
//   ["wait", name]         wait until the file `name` exists in the working directory
//   ["ask", command]       ask permission to run a command, then reply "allowed" or "denied"
//   ["tool", command, name] run a command that ends once the file `name` exists
//   ["terminal", command]  let Paseo run a command, then reply with its output (ACP only)
//   ["background", command, name] run a command that ends once the file `name` exists, then reply
//                          "background done", without holding the prompt open (ACP only)
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

export const print = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

export async function readMessages(handle) {
  for await (const line of createInterface({ input: process.stdin })) handle(JSON.parse(line));
}

/** Tests read this file to learn which process got which prompt. */
export function parsePrompt(text) {
  appendFileSync("prompts.jsonl", `${JSON.stringify({ pid: process.pid, text })}\n`);
  const start = text.indexOf("[[");
  return start === -1 ? [["say", `echo: ${text}`]] : JSON.parse(text.slice(start));
}

async function waitForFile(name, signal) {
  while (!existsSync(name)) {
    signal.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Runs one turn. Returns false when it was interrupted. */
export async function runSteps(steps, agent, signal) {
  try {
    for (const [index, [kind, value, name]] of steps.entries()) {
      signal.throwIfAborted();
      if (kind === "say") agent.say(value);
      if (kind === "wait") await waitForFile(value, signal);
      if (kind === "ask")
        agent.say((await agent.ask(`ask-${index}`, value)) ? "allowed" : "denied");
      if (kind === "terminal") agent.say(await agent.runInTerminal(value));
      if (kind === "background") {
        const id = `background-${name}`;
        agent.startTool(id, value);
        void waitForFile(name, signal).then(
          () => {
            agent.finishTool(id, value);
            agent.say("background done");
            return agent.endReply();
          },
          () => undefined,
        );
      }
      if (kind === "tool") {
        agent.startTool(`tool-${index}`, value);
        await waitForFile(name, signal);
        agent.finishTool(`tool-${index}`, value);
      }
    }
    return true;
  } catch (error) {
    if (signal.aborted) return false;
    throw error;
  }
}
