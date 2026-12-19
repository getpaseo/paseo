/**
 * What a composer is being used for. `Composer` and `MessageInput` are one
 * component with several jobs, not several components: a terminal prompt still wants
 * the same bordered surface, grow-on-newline, submit button, focus handling,
 * and keyboard shift that a chat message gets.
 *
 * `message` is a chat composer reduced to a text box and Send: what the user types
 * reaches the agent as written, with nothing the app interprets on the way.
 *
 * Callers pick a mode and nothing else. What a mode implies lives here, so the
 * presentations cannot drift apart one prop at a time.
 */
export type ComposerInputMode = "chat" | "message" | "terminal";

export interface ComposerInputModePresentation {
  /** Attachments, dictation/voice, slash-and-@ autocomplete, and the model/mode
   * chips are all chat-agent affordances. A terminal prompt becomes argv. */
  showAttachments: boolean;
  showVoice: boolean;
  showAutocomplete: boolean;
  showAgentControls: boolean;
  /** The context window and cost meter beside Send. */
  showUsage: boolean;
  /** Client slash commands, built-in (`/exit`, `/clear`) and plugin, run in the
   * app instead of being sent. */
  runsClientCommands: boolean;
  /** Argv is read character by character, so it gets the terminal's own font. */
  isMonospace: boolean;
  /** i18n key for the text input's accessible name. */
  accessibilityLabelKey: string;
}

const PRESENTATION_BY_MODE: Record<ComposerInputMode, ComposerInputModePresentation> = {
  chat: {
    showAttachments: true,
    showVoice: true,
    showAutocomplete: true,
    showAgentControls: true,
    showUsage: true,
    runsClientCommands: true,
    isMonospace: false,
    accessibilityLabelKey: "composer.input.accessibilityLabel",
  },
  message: {
    showAttachments: false,
    showVoice: false,
    showAutocomplete: false,
    showAgentControls: false,
    showUsage: false,
    runsClientCommands: false,
    isMonospace: false,
    accessibilityLabelKey: "composer.input.accessibilityLabel",
  },
  terminal: {
    showAttachments: false,
    showVoice: false,
    showAutocomplete: false,
    showAgentControls: false,
    showUsage: false,
    runsClientCommands: true,
    isMonospace: true,
    accessibilityLabelKey: "composer.input.terminalAccessibilityLabel",
  },
};

export function resolveComposerInputMode(mode: ComposerInputMode): ComposerInputModePresentation {
  return PRESENTATION_BY_MODE[mode];
}
