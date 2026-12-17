# 这个 fork 相对上游 Paseo 多了什么

基线：`0bbeab1`（上游 Paseo 快照，v0.16.0）。

**品牌、图标、i18n、发布配置、版本号全部是上游原样**（`appId: sh.paseo.desktop`、
`productName: Paseo`、`publish: getpaseo/paseo`、`hardenedRuntime/notarize: true`）——
这里没有任何白标改动，只有下面 7 个功能改动，可以直接拿去 review / 提 PR。

| # | 提交 | 做什么 | 主要文件 |
|---|---|---|---|
| 1 | `96c401f` | **旧会话采纳**：resume 一个还指向上游 `~/.pi/agent/sessions/...` 的会话时，先把它**复制**进当前引擎自己的 agent 目录再打开（原件不动；同一会话收敛到同一份副本）—— 否则两个引擎会互写对方的历史 | `server/.../pi/session-adoption.ts`（新）、`agent.ts`、`session-adoption.test.ts`（229 行） |
| 2 | `519acad` | **`render_ui` 的时间线渲染**：把工具输出渲染成 OpenUI 面（卡片/图表/表格…） | `app/src/openui/*`（新，1800+ 行） |
| 3 | `14a65bf` | 上一条的流式：工具还在跑就边出边渲染，并钉住 detail 结构 | `app/src/openui/*`、`agent-stream/view.tsx` |
| 4 | `a243be9` | **Workflow 按钮**：左侧栏页脚一个图标（Electron），在内建浏览器标签页里打开 workflow 编辑器；`pane/index.web.tsx` 在 Electron 下改用 iframe（原来对每个 tab 都说 "browser is desktop only"），本地 URL 探不通时给重试面板而不是空白页 | `app/src/components/left-sidebar.tsx`、`app/src/desktop/browser/pane/index.web.tsx`、`app/src/workflow/workflow-editor-url.ts`（新） |
| 5 | `6442efe` | Workflow 编辑器地址**从扩展落盘的指针文件读**，不再写死 18789：端口可由 `WORKFLOW_PORT` 改、还可能漂移；渲染进程读不到文件系统，所以由主进程读、经命令表 `get_workflow_editor_url` 送过去 | `desktop/src/workflow/editor-url.ts`（新）、`daemon/daemon-manager.ts` |
| 6 | `22ae613` | **pi provider：多 agent 目录 + 会话占用锁**：列会话时同时扫 `.lux` 与 `.pi`（不同 pi 系引擎各用各的目录）；`<会话>.lock` 里 pid 还活着才算被占，被占的会话不进列表、resume 前先报错 | `server/.../pi/session-descriptor.ts`（+108）、`session-descriptor.test.ts`（+83）、`agent.ts` |
| 7 | `bc60eb0` | Workflow 指针文件的**陈旧判断**：几个 agent 目录里挑「pid 还活着 + `updatedAt` 最新」的那个；全死就退回默认端口 | `desktop/src/workflow/editor-url.ts` |

## 怎么验

```bash
npm i                 # 或 vp i
npm run typecheck
npm run lint          # oxlint
npm run test          # 各 workspace 自己的测试（含 session-adoption / session-descriptor）
```

其中第 6、7 项依赖一个细节：`@getpaseo/plugin/server/acp` 的 ACP provider 只从
`configOptions` 里 `category="model"` 的 select 推模型列表（不看 `session/new` 的
`models`）—— 如果配套的引擎侧 ACP 实现要支持模型选择，两边都得给。

## 和上游同步

```bash
git remote add upstream https://github.com/getpaseo/paseo.git
git fetch upstream --tags
git rebase upstream/main
```
