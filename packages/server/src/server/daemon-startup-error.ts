export interface DaemonStartupErrorMessage {
  type: "paseo:startup-error";
  message: string;
}

export function isDaemonStartupErrorMessage(input: unknown): input is DaemonStartupErrorMessage {
  return (
    typeof input === "object" &&
    input !== null &&
    "type" in input &&
    input.type === "paseo:startup-error" &&
    "message" in input &&
    typeof input.message === "string" &&
    input.message.length > 0
  );
}
