import type { AcpTransformer } from "@getpaseo/plugin/server/acp";

/** The key goose keeps Paseo's session text under, so a reopen replaces its text instead of adding more. */
export const PASEO_SYSTEM_PROMPT_KEY = "paseo";

/**
 * Hands the session its system prompt through goose's own extension request. goose has no system
 * prompt field on `session/new`; it adds one under "Additional Instructions" once the session
 * exists. Empty text clears what an earlier open left on the same key.
 */
export const gooseSystemPrompt = {
  async sessionReady({ nativeSessionId, systemPrompt, request }) {
    // COMPAT(gooseProvider): remove after 2027-07-01 once supported goose versions have this RPC.
    // A goose without the request, or one that refuses the text, opens without the prompt.
    await request("_goose/unstable/session/system-prompt/set", {
      sessionId: nativeSessionId,
      mode: "append",
      key: PASEO_SYSTEM_PROMPT_KEY,
      text: systemPrompt ?? "",
    }).catch(() => undefined);
  },
} satisfies AcpTransformer;
