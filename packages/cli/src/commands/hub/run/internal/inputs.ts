import { HubCommandError } from "../../error.js";
import type { DeclaredInput, ManualTrigger } from "./manual-trigger.js";

// Hub's manual dispatch takes one string: leading `name=value` tokens, then the prompt. A token
// it does not recognise ends the inputs and becomes prompt text, and the run starts with defaults.
// These checks stop an `-i` value Hub would misread without saying so; Hub validates the rest.
// Pairs at the start of the prompt are Hub's own syntax and pass through.
const INPUT_NAME = /^[a-z][a-z0-9_-]*$/u;
const LEADING_TOKEN = /^([a-z][a-z0-9_-]*)=[^\s]*(?:\s+|$)/u;

export interface InputValue {
  name: string;
  value: string;
}

export function parseInputFlags(flags: readonly string[]): InputValue[] {
  return flags.map((flag) => {
    const separator = flag.indexOf("=");
    if (separator < 1) throw invalidInput(`--input expects name=value, got "${flag}".`);
    const name = flag.slice(0, separator);
    const value = flag.slice(separator + 1);
    if (!INPUT_NAME.test(name)) {
      throw invalidInput(
        `Input names are lowercase letters, digits, "-" and "_", starting with a letter. Got "${name}".`,
      );
    }
    return sendableInput(name, value);
  });
}

export function sendableInput(name: string, value: string): InputValue {
  if (/\s/u.test(value)) {
    throw invalidInput(
      `Input "${name}" cannot contain spaces. Hub separates inputs by spaces; put free text in the prompt.`,
    );
  }
  return { name, value };
}

export function encodeInvocation(inputs: readonly InputValue[], prompt: string): string {
  return [...inputs.map(({ name, value }) => `${name}=${value}`), prompt]
    .filter((part) => part !== "")
    .join(" ");
}

export function assertDeclared(trigger: ManualTrigger, inputs: readonly InputValue[]): void {
  const unknown = inputs.find(
    ({ name }) => !trigger.inputs.some((declared) => declared.name === name),
  );
  if (unknown === undefined) return;
  throw invalidInput(
    `Trigger "${trigger.name}" has no input "${unknown.name}".`,
    describeInputs(trigger),
  );
}

/** Required inputs that neither a flag nor a token typed at the start of the prompt supplies. */
export function missingInputs(
  trigger: ManualTrigger,
  inputs: readonly InputValue[],
  prompt: string,
): DeclaredInput[] {
  const supplied = new Set(inputs.map(({ name }) => name));
  let rest = prompt;
  for (let token = LEADING_TOKEN.exec(rest); token !== null; token = LEADING_TOKEN.exec(rest)) {
    if (!trigger.inputs.some(({ name }) => name === token?.[1])) break;
    supplied.add(token[1]!);
    rest = rest.slice(token[0].length);
  }
  return trigger.inputs.filter(
    (input) => input.required === true && input.default === undefined && !supplied.has(input.name),
  );
}

export function describeInputs(trigger: ManualTrigger): string {
  if (trigger.inputs.length === 0) {
    return `Trigger "${trigger.name}" declares no inputs. Put free text in the prompt.`;
  }
  const rows = trigger.inputs.map(describeInputRow);
  const width = Math.max(...rows.map(({ flag }) => flag.length));
  return [
    `Inputs of "${trigger.name}":`,
    ...rows.map(({ flag, note }) => `  ${flag.padEnd(width)}  ${note}`.trimEnd()),
  ].join("\n");
}

const VALUE_PLACEHOLDERS: Record<DeclaredInput["type"], string> = {
  string: "text",
  number: "number",
  boolean: "true|false",
};

function describeInputRow(input: DeclaredInput): { flag: string; note: string } {
  if (input.choices !== undefined && input.choices.length === 0) {
    return {
      flag: input.name,
      note: nullOnlyChoiceNote(input),
    };
  }
  return {
    flag: `-i ${input.name}=<${input.choices?.join("|") ?? VALUE_PLACEHOLDERS[input.type]}>`,
    note: inputNote(input),
  };
}

function nullOnlyChoiceNote(input: DeclaredInput): string {
  if (input.default !== undefined) return "only allows null (omit to use default)";
  if (input.required === true) return "only allows null (cannot be passed with --input)";
  return "only allows null (omit this input)";
}

function inputNote(input: DeclaredInput): string {
  if (input.default !== undefined) return `default ${String(input.default)}`;
  return input.required === true ? "required" : "";
}

function invalidInput(message: string, details?: string): HubCommandError {
  return new HubCommandError("HUB_RUN_INPUT", message, details);
}
