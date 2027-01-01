export const QUESTIONNAIRE_DIALOG_PREFIX = "PASEO_PI_QUESTIONNAIRE_V1\n";

// A local Pi extension can opt into one native form without assuming every RPC
// client supports it. Older daemons never advertise this collector.
export const questionnaireRuntimeBridge = `
  const questionnaireKey = Symbol.for("@getpaseo/pi-questionnaire:v1");
  const questionnaireBridge = {
    version: 1,
    collect: (ctx, questions, signal) => ctx.ui.select(
      ${JSON.stringify(QUESTIONNAIRE_DIALOG_PREFIX)} + JSON.stringify(questions),
      ["Continue"],
      { signal },
    ),
  };
  pi.on("session_start", () => {
    globalThis[questionnaireKey] = questionnaireBridge;
  });
  pi.on("session_shutdown", () => {
    if (globalThis[questionnaireKey] === questionnaireBridge) delete globalThis[questionnaireKey];
  });
`;
