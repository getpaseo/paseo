import { Command } from "commander";

// COMPAT(terminalAgentHooksRemoved): silent exit-0 no-op so leftover hook entries in uncleaned
// agent configs never fail a user's session after native OSC 7501 replaced terminal agent hooks.
export function createHooksCommand(): Command {
  return new Command("hooks")
    .description("Deprecated no-op retained for leftover terminal agent hook configs")
    .argument("[agent]", "Ignored legacy agent hook source")
    .argument("[event]", "Ignored legacy agent hook event")
    .action(() => runHooksCommand());
}

export async function runHooksCommand(): Promise<void> {}
