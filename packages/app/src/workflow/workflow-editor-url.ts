/**
 * Workflow 编辑器地址。
 *
 * 编辑器由 pi 扩展在本机起一个 HTTP 服务提供，
 * 扩展侧端口常量见 packages/extensions/workflow/src/index.ts 的 DEFAULT_PORT。
 * 两处必须一致；扩展在会话启动时就会把服务拉起来（LYU_WORKFLOW_AUTOSTART=0 可关）。
 */
export const WORKFLOW_EDITOR_PORT = 18789;

export function getWorkflowEditorUrl(): string {
  return `http://127.0.0.1:${WORKFLOW_EDITOR_PORT}`;
}
