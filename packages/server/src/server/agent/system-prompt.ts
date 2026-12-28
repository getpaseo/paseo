const DEFAULT_PROMPT_BASE =
  "You are running in Paseo, a graphical user interface for agents. Paseo supports Markdown with Mermaid diagrams, images, links, and tables.";
const DEFAULT_PROMPT_ORCHESTRATION =
  "Paseo orchestration tools are enabled for managing agents, workspaces, worktrees, and terminals. For details on using them, read the `paseo` skill.";
const DEFAULT_PROMPT_BROWSER =
  "Paseo browser tools are enabled. You can open a browser tab that the user can view and share with you.";

export function composeSystemPromptParts(
  ...parts: Array<string | null | undefined>
): string | undefined {
  const prompt = parts
    .map((part) => part?.trim())
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join("\n\n");

  return prompt.length > 0 ? prompt : undefined;
}

export function composeAgentSystemPrompt(config: {
  systemPrompt?: string;
  daemonAppendSystemPrompt?: string;
  pluginAppendSystemPrompt?: string[];
}): string | undefined {
  return composeSystemPromptParts(
    config.systemPrompt,
    config.daemonAppendSystemPrompt,
    ...(config.pluginAppendSystemPrompt ?? []),
  );
}

/** Paseo's built-in prompt, naming only the tools this agent actually has. */
export function buildDefaultPaseoSystemPrompt(tools: {
  orchestration: boolean;
  browser: boolean;
}): string {
  const parts = [DEFAULT_PROMPT_BASE];
  if (tools.orchestration) parts.push(DEFAULT_PROMPT_ORCHESTRATION);
  if (tools.browser) parts.push(DEFAULT_PROMPT_BROWSER);
  return parts.join("\n\n");
}

/** The host's share of one launch: the built-in prompt, then the text the user wrote. */
export function composeDaemonSystemPrompt(input: {
  defaultPrompt?: string;
  userAppendSystemPrompt?: string;
}): string | undefined {
  return composeSystemPromptParts(input.defaultPrompt, input.userAppendSystemPrompt);
}
