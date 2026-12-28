import { isCancel, select, text } from "@clack/prompts";
import { HubCommandError } from "../../error.js";
import { sendableInput, type InputValue } from "./inputs.js";
import type { DeclaredInput } from "./manual-trigger.js";

/** Questions asked in a terminal. `null` means the person cancelled. */
export interface HubRunPrompts {
  select(question: { message: string; options: string[] }): Promise<string | null>;
  text(question: {
    message: string;
    validate(value: string): string | undefined;
  }): Promise<string | null>;
}

export const terminalRunPrompts: HubRunPrompts = {
  async select({ message, options }) {
    const answer = await select<string>({
      message,
      options: options.map((value) => ({ value, label: value })),
    });
    return isCancel(answer) ? null : answer;
  },
  async text({ message, validate }) {
    const answer = await text({ message, validate: (value) => validate(value ?? "") });
    return isCancel(answer) ? null : answer;
  },
};

export async function chooseTrigger(prompts: HubRunPrompts, names: string[]): Promise<string> {
  return answered(await prompts.select({ message: "Which trigger?", options: names }));
}

export async function askInputs(
  prompts: HubRunPrompts,
  inputs: readonly DeclaredInput[],
): Promise<InputValue[]> {
  const values: InputValue[] = [];
  for (const input of inputs) {
    if (input.choices !== undefined && input.choices.length === 0) {
      throw new HubCommandError(
        "HUB_RUN_INPUT",
        `Input "${input.name}" only allows null, which cannot be passed with --input.`,
      );
    }
    const options =
      input.choices?.map(String) ?? (input.type === "boolean" ? ["true", "false"] : undefined);
    const answer =
      options === undefined
        ? await prompts.text({
            message: input.name,
            validate: (value) => invalidAnswer(input, value),
          })
        : await prompts.select({ message: input.name, options });
    values.push(sendableInput(input.name, answered(answer)));
  }
  return values;
}

function invalidAnswer(input: DeclaredInput, value: string): string | undefined {
  if (value === "") return "Required";
  if (/\s/u.test(value)) return "No spaces";
  if (input.type === "number" && !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/u.test(value)) {
    return "Enter a number";
  }
  return undefined;
}

function answered(answer: string | null): string {
  if (answer === null) {
    throw new HubCommandError("HUB_RUN_CANCELLED", "Cancelled. Nothing was started.");
  }
  return answer;
}
