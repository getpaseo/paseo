import type { WorkOrder } from "../shared/work-order.js";

const DURATION_META = "paseo-video-duration";

/** The file the orchestrator seeds; the worker replaces it. */
export function sceneTemplate(order: WorkOrder): string {
  const durationMs = order.endMs - order.startMs;
  return [
    "<!doctype html>",
    "<html>",
    "  <head>",
    '    <meta charset="utf-8" />',
    `    <meta name="${DURATION_META}" content="${durationMs}" />`,
    `    <title>Scene ${order.sceneId}</title>`,
    "  </head>",
    "  <body></body>",
    "</html>",
    "",
  ].join("\n");
}

/**
 * The prompt a dispatched worker receives. It carries the whole order so the worker does not need
 * to read the manifest, and it names the one tool whose absence stalls the closed loop:
 * `studio_report_result`.
 */
export function formatWorkOrderPrompt(order: WorkOrder): string {
  const durationMs = order.endMs - order.startMs;
  const lines = [
    `You are a Studio scene worker. Task ${order.taskId} (scene ${order.sceneId}).`,
    "",
    "Design spec:",
    order.designSpec,
    "",
    `Canvas: ${order.canvasWidth}x${order.canvasHeight} at ${order.fps}fps.`,
    `Timeline: ${order.startMs}ms..${order.endMs}ms (${durationMs}ms long).`,
    `Write the scene to: ${order.outputPath}`,
    "",
    "Requirements:",
    `- Produce one self-contained HTML scene at the output path. Declare its length with`,
    `  <meta name="${DURATION_META}" content="${durationMs}">.`,
    "- Animate deterministically: drive motion from window.__PASEO_VIDEO__.timeMs (or CSS",
    "  animations/transitions). Never use Math.random, Date.now, network requests, or timers that",
    "  assume wall-clock time.",
    "- Keep every asset inside the workspace; reference local files only.",
    ...order.acceptanceCriteria.map((criterion) => `- Acceptance: ${criterion}`),
  ];
  if (order.allowedPaths && order.allowedPaths.length > 0) {
    lines.push("", `Only write under: ${order.allowedPaths.join(", ")}`);
  }
  lines.push(
    "",
    "When the scene is ready, call studio_report_result with a StudioResultReport: list each",
    "artifact path (they must exist inside your working directory), mark each acceptance criterion",
    "passed or failed, and set status to succeeded, failed, or blocked. Do not finish without",
    "calling studio_report_result.",
  );
  return lines.join("\n");
}

/** The prompt a rework turn receives on the same worker session, so the scene context is retained. */
export function formatReworkPrompt(order: WorkOrder, attempt: number, feedback: string): string {
  return [
    `Rework attempt ${attempt} for task ${order.taskId} (scene ${order.sceneId}).`,
    "",
    "Reviewer feedback:",
    feedback,
    "",
    `Update ${order.outputPath} to address the feedback, keep the declared`,
    `<meta name="${DURATION_META}"> duration, and re-verify the scene.`,
    "Then call studio_report_result again with the updated artifacts and acceptance results.",
  ].join("\n");
}
