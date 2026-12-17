import { invokeDesktopCommand } from "@/desktop/electron/invoke";

/**
 * Workflow 编辑器的地址。
 *
 * 编辑器由 workflow 扩展在本机起一个 HTTP 服务提供。端口常量在扩展侧
 * （packages/extensions/workflow/src/index.ts 的 DEFAULT_PORT），实际端口可能被
 * WORKFLOW_PORT 改掉，也可能是扩展自己漂移后的结果。
 *
 * 所以这里不自己拼地址：问主进程要。主进程读扩展落盘的指针文件，读到什么就是什么。
 * 拿不到时退回默认端口 —— 一个按钮点开空白页，也比点了没反应好；但这条路径会被
 * 日志记下来，不至于静默。
 */
export const WORKFLOW_EDITOR_PORT = 18789;

export async function getWorkflowEditorUrl(): Promise<string> {
  try {
    const resolved = await invokeDesktopCommand<unknown>("get_workflow_editor_url");
    if (typeof resolved === "string" && resolved.length > 0) {
      return resolved;
    }
  } catch (error) {
    console.warn("[workflow] 主进程没能给出编辑器地址，退回默认端口", error);
  }
  return `http://127.0.0.1:${WORKFLOW_EDITOR_PORT}`;
}
