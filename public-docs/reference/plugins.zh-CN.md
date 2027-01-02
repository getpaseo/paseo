---
title: 插件 API
description: Paseo 插件完整参考：manifest、客户端与服务端运行时、UI 贡献、RPC、生命周期钩子与 CLI 命令。
nav: 插件 API
---

# 插件 API {#plugin-api}

从[插件快速上手](/docs/plugins)开始创建你的第一个插件。

本地插件是安装到某个 Paseo daemon 中的目录来源。插件可以贡献：

- 为 Paseo 客户端添加 React Native 界面，以及侧边栏顶部和底部项；
- 替换侧边栏列表的[侧边栏视图](/docs/plugins/sidebar-views)，以及工作区行上的[徽标](#workspace-row-badge-items)；
- 作为工作区标签页打开的工作区面板和 Agent 面板，以及这些标签页的[布局](#workspace-layout)；
- 用于查看或编辑匹配文件的[文件面板](#file-panels)；
- Command Center 中的全局、工作区和 Agent 操作，以及它们的[键盘快捷键](#actions)；
- 消息 Composer 中的斜杠命令、[控件](#composer-items)、胶囊和可搜索的外部资源；
- 工作区标题栏中的[按钮](#header-buttons)，以及新建工作区界面上的[字段](#new-workspace-items)；
- [设置界面](#settings-screens)，以及 **设置 → 外观** 中的浅色和深色主题；
- 经过转换的、以及由 daemon 推送的 Agent 时间线行，以及随对话滚动的[聊天底部栏项](#chat-footer-items)；
- [用户消息操作](#user-message-actions)，即用户所发消息下方的按钮；
- 用于 Markdown 围栏代码块的[代码块渲染器](#code-block-renderers)；
- 面向活跃客户端或移动推送的[通知](#notifications)以及自定义点击处理函数；
- 在 daemon 旁运行、经过 schema 校验的 RPC 处理函数和事件流；
- 修改或观察工作区、worktree 和 Agent 操作的[钩子](#hooks)；
- [Agent Provider](/docs/plugins/providers)、[用量来源](#usage-sources)和 [worktree 管理器](#worktree-managers)；
- 通过 TypeScript SDK 执行的普通 Paseo 操作。

插件代码是受信任的，没有沙盒。客户端界面在 Paseo 应用中运行。后端贡献在一个子进程中运行，可以访问 daemon 所在的机器，包括它的文件、进程、凭据和网络。

## 已连接的主机 {#connected-hosts}

客户端界面中的 `usePaseo().hosts` 与服务端处理函数或生命周期钩子中的 `context.paseo.hosts`
使用相同的 [SDK 主机 API](/docs/reference/sdk#clienthosts)。它们描述所选 daemon 保存的连接。
现有的 `useHosts()` 和 `getPaseoClient(serverId)` 仍描述应用已知的主机。

```ts
const remote = await context.paseo.hosts.client("srv_build_box");
try {
  return await remote.workspaces.list();
} finally {
  await remote.dispose();
}
```

返回的 API 拥有自己的观察。销毁插件 API 时也会释放由它派生的作用域。
远程调用应留在拥有它的处理函数或生命周期作用域内。调用 B 不会把 B 的插件生命周期钩子转发到 A。
通过路由插件创建的注册项保留其来源身份，其中包含经过认证的链路和发起调用的插件。

## 项目文件 {#project-files}

`paseo plugin init /absolute/path/to/my-plugin` 会创建：

```text
my-plugin/
  paseo-plugin.json
  index.client.tsx
  index.server.ts
  client/greeting.tsx
  server/greeting.ts
  shared/greeting.ts
  package.json
  tsconfig.json
  .gitignore
```

当插件只在 daemon 上运行时，传入 `--server-only` 以省略 `index.client.tsx`、`client/`、`shared/` 和 React 依赖。

必需的根 manifest 是 `paseo-plugin.json`：

```json
{
  "id": "my-plugin",
  "description": "Reviews changes before merge",
  "requirements": { "paseo": ">=0.8.0" }
}
```

| 字段           | 是否必填 | 行为                                                                                                                                |
| -------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `id`           | 是       | 默认的安装 ID。                                                                                                                     |
| `name`         | 否       | 注册表、网站、**插件** 中的插件行以及插件设置页标题使用的非空显示名称。没有 `name` 时显示插件 ID。                                  |
| `icon`         | 否       | 插件包内 PNG 文件的相对路径。                                                                                                       |
| `media`        | 否       | 默认（英文）包内图片或视频路径的数组，或 HTTPS URL。请在 **设置 → 语言 → English** 下截取截图。空数组是有效的。                     |
| `description`  | 否       | 在 **插件** 中显示在插件名称下方的非空摘要。                                                                                        |
| `translations` | 否       | 其他语言的 `name`、`description` 和 `media`，由注册表读取，Paseo 会忽略它。见[其他语言](/docs/plugins/publishing#other-languages)。 |
| `requirements` | 否       | 支持的 Paseo 版本，见下文。                                                                                                         |
| `build`        | 否       | 准备命令，见 CLI 参考。                                                                                                             |

路径相对于 `paseo-plugin.json`，使用正斜杠，并且不能包含 `..` 片段。即使 `media` 在运行时 manifest 中是可选的，可视化插件的注册表展示页仍然需要一张界面图片。请在 **设置 → 语言 → English** 下截取默认的英文 `media`，并将本地化截图放入 `translations.<locale>.media`。接受的格式、添加前后示例以及展示页规则见[图标和截图](/docs/plugins/publishing#icons-and-screenshots)和[其他语言](/docs/plugins/publishing#other-languages)。Paseo 会校验这些引用，但不会打开本地资源或获取 URL。

未知的顶层字段会被忽略。已知字段仍然会被校验，`requirements` 中的未知键会被拒绝，以免拼写错误的约束悄悄跳过兼容性检查。使用 `name`、`icon` 或 `media` 的 manifest 需要 Paseo 0.11.0 或更高版本；较旧的 daemon 会在安装时拒绝这些字段。

### 版本要求 {#requirements}

`requirements` 是一个可选对象。它目前支持的键 `paseo` 接受一个 npm semver 范围。省略 `requirements.paseo` 表示 `<0.8.0`：即该插件早于第一个破坏性的插件版本。Paseo 0.8 及更高版本会拒绝省略 `requirements.paseo` 的插件。空字符串、无效的范围以及未知的 manifest 要求键都会被拒绝。

| 范围             | 兼容的版本                                           |
| ---------------- | ---------------------------------------------------- |
| `>=0.8.0`        | 0.8.0 及之后的版本，包括预发布版本和将来的破坏性版本 |
| `^0.8.0`         | 0.8.x 版本，包括预发布版本                           |
| `>=0.8.3 <0.9.0` | 0.8.3 到最后一个 0.8 补丁版本，包括预发布版本        |

预发布的 Paseo 版本也满足其稳定核心版本（`major.minor.patch`）所满足的范围，因此 `0.8.0-beta.1` 满足 `>=0.8.0`，但不满足 `<0.8.0`。

`>=0.12.0-beta.4` 这样的预发布最低版本也会通过稳定核心 `0.12.0` 接受 `0.12.0-beta.3`。若要排除同一核心的较早构建，请使用不同的稳定核心版本。

`paseo plugin init` 会写入 `>=` 加当前 CLI 版本，并为类型检查固定匹配的 SDK。采用更新的 API 时，请提高最低版本。当某个之后的版本不兼容时，请添加上限；只有下限并不能保证免受将来破坏性变更的影响。

daemon 会在安装、运行准备命令或加载插件之前检查自己的版本，并在启动、启用和重新加载时再次检查。被拒绝的更新会保留已安装的修订。每个已连接的应用在执行客户端代码之前会检查自己的版本，并在 **插件** 中显示不兼容。兼容的 daemon 并不能让较旧的应用变得兼容。没有客户端入口的插件不要求已连接的应用匹配。

例如：`Plugin "review" requires Paseo >=0.8.0. Your daemon is 0.7.2.` 请使用兼容的插件修订，或更新提示中的运行时。0.8 之前的版本不理解这个 manifest 字段，也无法显示这条新的诊断信息。

### 运行时入口 {#runtime-entries}

| 入口               | 运行时                 | 接收                  | 何时需要                                         |
| ------------------ | ---------------------- | --------------------- | ------------------------------------------------ |
| `index.client.tsx` | Paseo 应用，每个客户端 | `PluginClientContext` | 插件有任何 UI、回调、主题或附件来源时            |
| `index.server.ts`  | daemon 子进程          | `PluginServerContext` | 插件贡献处理函数、钩子、设置持久化或 Provider 时 |

至少需要一个入口；两者都接受 `.ts` 或 `.tsx`。仍然只有旧 `index.ts` 的目录会加载失败；请将其拆分为 `index.client.tsx` 和/或 `index.server.ts`。

插件、界面、侧边栏项、工作区面板、Command Center 项、附件来源和斜杠命令的 ID 以小写字母开头，只包含小写字母、数字或连字符。

生成的 `package.json` 把 `@getpaseo/plugin` 和其他宿主模块安装为开发依赖，用于本地类型检查和测试。它们的运行时实例由 Paseo 提供。使用者在添加插件时不会安装它们。

其他每个模块都位于以下三个目录之一。在其中嵌套没有问题；位于插件根目录的模块会导致编译错误。

| 目录      | 编译进         | 用于                                                |
| --------- | -------------- | --------------------------------------------------- |
| `client/` | 仅应用的包     | React、React Native、hook、样式、界面、面板和回调。 |
| `server/` | 仅 daemon 的包 | Node API、本地资源、凭据和 RPC 处理函数。           |
| `shared/` | 两者           | Zod RPC 契约以及两个运行时都会导入的普通值。        |

## 运行时翻译 {#runtime-translations}

**尚未发布的 API。** 发布插件前，请将 `requirements.paseo` 设置为首次包含这些 API 的版本。[翻译示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/translations) 暂用 `>=0.12.1`，实际引入版本尚未确定。

将 JSON 资源随客户端代码一起打包。必须提供英语（`en`）；其他语言使用规范语言标签，例如 `zh-CN`。资源由嵌套对象和字符串叶节点组成。其他语言可省略键，缺失时回退到英语。定义翻译时会拒绝未知键、无效资源、非规范语言标签，以及与英语不一致的插值占位符。

```ts
// client/messages.ts
import { defineTranslations } from "@getpaseo/plugin/client";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });
```

在插件的 `tsconfig.json` 中启用 `resolveJsonModule`。Paseo 在本地打包这些导入，不通过网络加载。资源对示例：

`client/locales/en.json`:

```json
{
  "title": "Workspace notes",
  "add": "Add note",
  "notes_one": "{{count}} note",
  "notes_other": "{{count}} notes"
}
```

`client/locales/zh-CN.json`:

```json
{
  "title": "工作区笔记",
  "add": "添加笔记",
  "notes_other": "{{count}} 条笔记"
}
```

在 React UI 中使用插件的 hook：

```tsx
import { useTranslation } from "@getpaseo/plugin/client";
import { Text } from "react-native";
import { messages } from "./messages";

function NoteCount({ count }: { count: number }) {
  const { t, locale } = useTranslation(messages);
  return <Text accessibilityLanguage={locale}>{t("notes", { count })}</Text>;
}
```

对于由宿主持续渲染的标签，使用 `messages.message(key, options?)`：

```tsx
client.addScreen({
  id: "notes",
  title: messages.message("title"),
  Component: Notes,
});
```

`PluginText` 为 `string | PluginMessage`。消息引用支持界面标题（包括标题函数）、设置与侧边栏标题、工作区与文件面板标题、Command Center 标题、斜杠命令描述与参数提示、按钮标题与标签、嵌套菜单标题、附件来源标题/选择器标题/搜索占位文本，以及主题名称。现有的字符串仍然有效。保持 ID、斜杠命令名称、图标、URL 和命令搜索关键词不变。

描述符类型保留现有的字符串默认值。为翻译描述符显式标注类型时，传入文本类型参数，例如 `PluginScreenContribution<PluginText>`。内联注册会自动推导类型。

回调中的临时文本使用 `client.i18n.t(messages, "add")`，它读取调用时的应用语言。`client.i18n.locale` 和 hook 的 `locale` 返回解析后的应用语言，即使某条消息回退到英语。不要将 `t` 的返回值用作持续注册的标签。

键由英语资源推导。`notes` 等复数基础键要求数字类型的 `count`；i18next 根据语言选择 `_zero`、`_one`、`_two`、`_few`、`_many` 或 `_other` 形式。命名插值使用 `{{name}}`，调用时传入 `{ name: value }`。TypeScript 将导入 JSON 的字符串值拓宽为 `string`，因此 JSON 插值名称在运行时检查；内联字面量资源还能推导必需的插值名称。`{{amount, number}}` 等 i18next 格式化语法使用解析后语言的 `Intl` 格式化器。

显式选择的应用语言优先于设备语言；“跟随系统”使用应用支持的语言解析规则。连接到同一 daemon 的不同应用各自保留语言设置。切换语言会更新已挂载的 UI 和宿主标签，不重新加载插件、不重置组件状态，也不替换 RPC/查询缓存。网页和原生的模态框与弹出层均收到相同的安装上下文。

RPC 返回与语言无关的结构化数据，在客户端翻译呈现内容。保持用户草稿、agent 输出、原始 daemon 错误、日志与终端文本不变。manifest 列表翻译和 `OVERVIEW.<locale>.md` 是独立的发布元数据，参见[你的列表页面](publishing#your-listing-page)。

## 运行时模块 {#runtime-modules}

Paseo 从对应的入口构建每个包。把 `client/` 导入 daemon 的包、把 `server/` 导入应用的包，或在应用的包中任何位置导入 Node 模块，都会导致编译错误。服务端导入 React、React Native 或客户端 SDK 入口也会失败。共享代码只能导入共享代码：不能导入 Node、React、特定运行时的 SDK 入口或特定运行时的类型。

SDK 根入口（`@getpaseo/plugin`）只包含共享数据、schema 和与运行时无关的辅助函数。从 `/client` 导入客户端 context 和 hook，从 `/server` 导入服务端 context 和生命周期契约，从 `/client/ui` 导入 UI。这些规则同样适用于类型导入和传递依赖。`/client/host` 是应用宿主的私有模块；插件不能导入它。

### 客户端运行时 {#client-runtime}

Paseo 为客户端代码提供以下模块：

| 模块                         | 用于                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------- |
| `@getpaseo/plugin`           | 共享数据、`defineRpc`、`defineSettings`、`defineAttachmentSource`、`RpcInput` 和 `RpcOutput` |
| `@getpaseo/plugin/client/ui` | Paseo UI 组件和 UI hook                                                                      |
| `@getpaseo/plugin/client`    | 客户端贡献 context、`usePaseo`、`useRpc`、`useSettings` 和数据 hook                          |
| `@tanstack/react-query`      | 请求状态和缓存                                                                               |
| `react`                      | 组件和 hook                                                                                  |
| `react/jsx-runtime`          | 编译后的 JSX                                                                                 |
| `react-native`               | 跨平台 UI                                                                                    |
| `zod`                        | 共享 schema                                                                                  |

宿主拥有与之配套的 React 和渲染器版本。SDK 的 React peer 范围允许补丁版本差异，以便工具链和 Node 使用者使用；它不会改变应用固定的 React 版本，也不保证与其他宿主的渲染器兼容。

这些确切的模块标识符使用宿主的运行时实例。请求其他宿主模块的客户端包会以 `Module "<name>" is not available in plugin client code` 失败。

不要导入 `lucide-react-native`、`react-native-svg` 或 DOM 库。在插件 UI 中请使用宿主渲染的 `Icon` 和 `ProviderIcon` 组件。贡献的 `icon` 字段接受 [Lucide 图标名称](https://lucide.dev/icons/)、内联 SVG 或组件；Paseo 会校验图标并渲染它。参见[图标](#icons)。

### 跨平台规则 {#cross-platform-rules}

客户端代码运行在 iOS、Android、浏览器和 Electron（React Native Web），以及原生 GPUI 桌面客户端（macOS、Linux 和 Windows）上。假设存在 DOM 全局对象的组件会在手机和原生桌面客户端上崩溃。规则如下：

| 应该                                                                                                                                                                | 不应该                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 使用 `react-native` 中的 `View`、`Text`、`Pressable`、`TextInput`，以及 `@getpaseo/plugin/client/ui` 中的 `ScrollView`、`FlatList`、`ContextMenu` 和 `DropdownMenu` | 使用 `<div>`、`<span>`、`<button>` 或任何 HTML 元素                        |
| 使用由 `theme.colors` 和 `layout.compact` 构建的 `style` 对象                                                                                                       | 使用 `className`、CSS 字符串或写死的颜色                                   |
| 使用 `onPress` 以及 `ContextMenu`、`DropdownMenu` 等宿主原语                                                                                                        | 使用 `onClick`、`onMouseEnter` 或手写的 `Platform.OS === "web"` 菜单       |
| 使用 `Linking`、`copyText` 和宿主 UI 原语                                                                                                                           | 在组件中使用 `window`、`document`、`localStorage`、`navigator`、`location` |

脚手架的 `tsconfig.json` 省略了 DOM 库。请让跨平台组件远离 DOM 全局对象；不要添加 `/// <reference lib="dom" />`，也不要在 `lib` 中加入 `"DOM"`。

`layout.platform` 报告 `"ios"`、`"android"` 或 `"web"`（涵盖浏览器、Electron 和原生 GPUI 桌面客户端）。React Native 的 `Platform.OS` 则报告底层运行时：`"ios"`、`"android"`、`"web"`（浏览器和 Electron），或在原生 GPUI 桌面客户端上为 `"macos"`、`"linux"`、`"windows"`。由于原生桌面端上的 `Platform.OS` 不是 `"web"`，请使用 `layout.compact` 处理响应式布局，并使用 `ContextMenu`、`DropdownMenu` 等宿主原语，而不要通过 `Platform.OS === "web"` 分支判断桌面端。

### 未捕获的错误 {#uncaught-errors}

在 iOS 和 Android 上，React Native 把从按压处理函数、定时器、动画帧或微任务中抛出的错误视为致命错误：release 版应用会直接退出。当错误的调用栈中有插件代码的帧时，Paseo 会捕获这个错误。应用记录 `[Plugins] Uncaught error in <host>/<plugin>` 并继续运行。渲染和 effect 中的错误仍由插件的错误边界处理。

Paseo 通过源 URL `paseo-plugin://<host>/<plugin>/index.client.js` 识别插件代码。客户端包用 `new Function` 编译的代码也会获得源 URL。其他编译出的代码在 Hermes 上没有源 URL，所以它的错误仍然是致命的。这包括 `eval`、`globalThis.Function`，以及在已编译代码内部调用 `new Function` 生成的代码。如果你用这些方式编译代码，请在源码末尾加上 `//# sourceURL=paseo-plugin://<plugin-id>/<file>.js`。

### 播放音频 {#play-audio}

调用 `client.playAudio({ base64, mimeType }): Promise<void>` 在当前客户端（浏览器、Electron、iOS 或 Android）上播放音频文件。传入插件 RPC 返回的 base64 文件即可；不需要浏览器全局对象或平台检查。

```ts
const audio = await client.rpc(renderSpeech, { text: "Your agent needs you" });
// renderSpeech returns { base64: string, mimeType: "audio/wav" }.
await client.playAudio(audio);
```

promise 在播放结束时 resolve，在文件无效、播放失败或插件卸载时 reject。调用共享 Paseo 的语音播放队列，并按顺序播放。卸载插件会取消它正在播放和排队中的音频。语音播放控件也可以中断这个共享队列。播放不会请求麦克风权限。

为了可移植性，请使用 PCM WAV 或 MP3 文件。其他编解码格式取决于客户端的解码器。接受 MIME 参数。请传入完整的音频文件；不支持原始 PCM 采样。浏览器要求用户交互后才允许播放声音；请处理 reject 并提供一个播放按钮。该函数在运行插件客户端的设备上播放，而不是在 daemon 上，并且不保证应用被挂起或关闭时仍能播放。

### 外部链接和工作区浏览器 {#external-links-and-workspace-browsers}

使用 `ExternalLink` 在 Paseo 之外打开文档：

```tsx
import { ExternalLink } from "@getpaseo/plugin/client/ui";

export function DocumentationLink() {
  return <ExternalLink href="https://paseo.sh/docs">Open documentation</ExternalLink>;
}
```

该组件具有无障碍的链接语义，并使用与 `openExternalUrl(url: string): Promise<void>` 相同的打开方式：

```ts
import { openExternalUrl } from "@getpaseo/plugin/client";

export async function openDocumentation() {
  await openExternalUrl("https://paseo.sh/docs");
}
```

请直接在用户交互中调用该函数，以便浏览器允许打开新标签页。

| 平台          | 外部链接                                                      | `navigation.openBrowser`             |
| ------------- | ------------------------------------------------------------- | ------------------------------------ |
| Electron      | HTTP(S) 打开系统浏览器；自定义应用协议经过确认弹窗            | 可用；创建一个本地工作区浏览器标签页 |
| 浏览器 Web    | 带 `noopener,noreferrer` 的新标签页；浏览器处理自定义应用协议 | `undefined`                          |
| iOS / Android | HTTP(S) 交给系统处理；自定义应用协议经过应用内确认弹窗        | `undefined`                          |

可导航的 `paseo://` 链接（例如 `paseo://h/<serverId>/agent/<agentId>`）在所有平台上都在 Paseo 应用内直接导航，而不会跳转到操作系统。

#### ExternalLink 属性 {#externallink-props}

| 属性                            | 是否必填 | 行为 / 默认值                                                 |
| ------------------------------- | -------- | ------------------------------------------------------------- |
| `href: string`                  | 是       | 目标地址（HTTP(S)、自定义应用协议或可导航的 `paseo://` 链接） |
| `children: ReactNode`           | 是       | 链接文本或内联的 React Native 内容                            |
| `accessibilityLabel: string`    | 否       | 覆盖从内容推导出的无障碍名称                                  |
| `testID: string`                | 否       | 测试标识符；默认不设置                                        |
| `onError(error: unknown): void` | 否       | 接收打开时的错误；默认记录到日志                              |

#### 打开工作区浏览器 {#open-a-workspace-browser}

在任何接收 `navigation` 的界面中使用 `navigation.openBrowser`。渲染该操作之前先检查它是否可用。下面这个工作区面板在其他平台上改用外部链接：

```tsx
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "react-native";

export function DocumentationPanel({ navigation, workspaceId, theme }: PluginWorkspacePanelProps) {
  const openBrowser = navigation?.openBrowser;
  const url = "https://paseo.sh/docs";

  if (!openBrowser) {
    return <ExternalLink href={url}>Open documentation</ExternalLink>;
  }

  return (
    <Pressable accessibilityRole="button" onPress={() => openBrowser({ url, workspaceId })}>
      <Text style={{ color: theme.colors.foreground }}>Open in workspace browser</Text>
    </Pressable>
  );
}
```

`navigation.openBrowser({ url, workspaceId, serverId? }): void` 会创建并聚焦一个新标签页。它从不会自动退回到外部打开。

| 选项                  | 是否必填 | 行为 / 默认值                            |
| --------------------- | -------- | ---------------------------------------- |
| `url: string`         | 是       | 绝对的 HTTP(S) 目标地址                  |
| `workspaceId: string` | 是       | 已存在于目标主机应用工作区列表中的工作区 |
| `serverId: string`    | 否       | 默认为界面或面板所选的主机               |

要以另一台主机为目标，请传入它的 ID 以及该主机的工作区 ID：

```ts
openBrowser({ url, workspaceId: remoteWorkspaceId, serverId: remoteServerId });
```

`serverId` 选择工作区的所有者。页面运行在你本地的桌面上，即使是远程工作区也是如此；`localhost` URL 指的是该桌面。

#### 错误与拒绝 {#errors-and-refusal}

| 条件                                                | 结果                                                                   |
| --------------------------------------------------- | ---------------------------------------------------------------------- |
| 外部 URL 格式错误、使用被阻止的协议，或用户取消授权 | 被忽略；`openExternalUrl` resolve，但不会打开任何内容                  |
| 操作系统打开失败                                    | `openExternalUrl` reject；`ExternalLink` 调用 `onError` 或记录错误     |
| 浏览器拦截了新的外部标签页                          | 无法与成功的 `noopener` 打开区分                                       |
| 应用内浏览器的 URL 格式错误或使用非 HTTP(S) 协议    | 在创建标签页之前抛出 `Only absolute HTTP(S) URLs are supported.`       |
| 应用内浏览器的工作区 ID 为空                        | 在创建标签页之前抛出 `workspaceId is required.`                        |
| 目标主机/工作区未知，或其工作区列表尚未加载         | 在创建标签页之前抛出 `Workspace is unavailable on the requested host.` |

跨客户端的、带类型的主机范围持久化请使用[设置 API](#settings-screens)。打开你自己注册的贡献请使用 `openSettings` 和 `openScreen`，打开面板请使用[工作区布局](#workspace-layout)句柄。

### 服务端运行时 {#server-runtime}

Paseo 为服务端代码提供 `@getpaseo/plugin`、`@getpaseo/plugin/server`、`@getpaseo/plugin/server/provider`、`@getpaseo/plugin/server/acp`、`@getpaseo/plugin/server/usage` 和 `zod`。后端贡献在 daemon 子进程中运行，可以通过 Node 访问宿主机器。请把文件系统、进程、凭据以及其他本机工作放在 `server/` 下。没有 `index.server.ts` 的插件不会启动子进程。

### Provider {#providers}

直接实现和 ACP 实现、会话生命周期、选项控件、时间线渲染器、测试和分发，见[构建 Provider 插件](/docs/plugins/providers)。

使用来自 `@getpaseo/plugin/server/provider` 的 `ProviderRegistration` 调用 `server.registerProvider()`。它的连接通过 `send()` 接收输入，并通过 `onEvent()` 发出完整的状态快照。`send()` 只报告是否接受；提示词的处理结果、轮次、配置、持久化、权限和失败都是事件。

消息、结构化命令、引导和命令副作用都使用同一个 `session.prompt` 输入。在实时的用户时间线条目上重复 `clientMessageId`，并恰好发布一个与之匹配的 `session.prompt_result`。把 Provider 创建的子会话发布为带有 `parentSessionId` 的会话。通过已完成的 `session.turn` 上的 `metrics` 和 `session.metrics` 报告测量数据，见[报告指标](/docs/plugins/providers#report-metrics)。

Provider 选项是一个记录，即 `session.open` 中的 `ProviderSessionConfig.providerOptions`。它包含配置的默认值和针对单个 Agent 的覆盖值；请在你的 Provider 中校验并应用它。在 `session.config` 中为需要在 Composer 里显示开关或选择器的顶层键报告 `controls`，并在 `providerOptions` 下报告会话正在使用的值。运行中会话的修改会以 `session.configure` 的形式到达，内容在 `changes.providerOptions` 中。配置和合并语义见 [Provider 选项](/docs/reference/sdk#provider-options)。宿主工具以 MCP 服务器的形式出现在完整的会话配置中。

Paseo 刷新 Agent 的方式是关闭它当前的 Provider 会话，再用当前的配置和持久化值打开它。Provider 在 `session.open` 期间重新读取外部状态。

使用 `@getpaseo/plugin/server/acp` 中的 `runAcpProvider()` 适配一个基于命令的 ACP。使用转换器钩子处理厂商特有的行为。参见[适配 ACP Agent](/docs/plugins/providers#adapt-an-acp-agent)。

在 `discover`、`configure`、`request` 和 `steer` 中，调用 `context.request(method, params)` 发送 ACP 扩展请求。
Promise 返回 JSON 值，或以 Agent 的 JSON-RPC 错误拒绝。
`request`、`steer` 和 `error` 钩子参见[处理 Agent 扩展](/docs/plugins/providers#handle-agent-extensions)。
`error(error, context)` 还会收到 Agent 的 JSON-RPC `context.code` 和 `context.data`。

在 `toolCall` 中，通过 `context.mcpServerNames` 识别 Paseo 打开 ACP 会话时提供的服务器。
兼容旧版 SDK 或处理直接在 agent 中配置的服务器时，可以回退到空列表。`toolCall.content` 包含调用的 ACP `content` 块，
`context.previous` 是 Paseo 上一次展示的调用（经过所有转换器之后）。旧版 SDK 中两者都不存在；调用的第一次更新没有 `previous`。
标准工具卡片见[适配 ACP Agent](/docs/plugins/providers#adapt-an-acp-agent)。

MCP 调用的 `toolCall.mcp` 为 `{ server, tool }`，Paseo 会把它复制到时间线条目和权限请求上。
当调用的 `name` 是 `mcp__server__tool`、`mcp_server_tool` 或 `server.tool`，且服务器在
`context.mcpServerNames` 中时，Paseo 会自动填写。如果 Agent 使用其他写法，请在 `toolCall` 中设置 `mcp`；
这三种写法可以用 `@getpaseo/plugin/server/acp` 的 `parseMcpToolName(name, serverNames)` 解析。
如果只能猜测服务器，就不要设置 `mcp`。不基于 ACP 的 Provider 需要在自己的 `tool_call` 条目和权限请求上设置 `mcp`。

使用 `config(state, context)` 返回 Paseo 显示的配置快照。
Paseo 在会话就绪、收到配置通知或提交配置更改时调用此同步钩子。
使用 `configure` 向 Agent 发送更改。

`ProviderRegistration.icon` 是相对于插件目录的文件路径，例如 `icon.svg`。它必须解析到该目录内一个遵循 [SVG 图标规则](#svg-rules)的普通文件。Paseo 在插件启动时读取并校验该文件；这个字符串从不是内联 SVG 或 URL。

#### Provider 安装 {#provider-installation}

**需要 Paseo 0.17**。较旧的版本会忽略 `installation`。`ProviderRegistration.installation` 填充 Provider 设置中的 **安装** 部分。每个成员都是可选的。`inspect` 和 `installUrl` 都没有声明时，Paseo 会隐藏这个部分。完整示例见[报告安装与更新](/docs/plugins/providers#report-installation-and-updates)。类型从 `@getpaseo/plugin/server/provider` 导入。

```ts
interface ProviderInstallation {
  installUrl?: string;
  updateUrl?: string;
  inspect?(context: ProviderInstallationContext): Promise<ProviderInspection>;
  checkForUpdates?(context: ProviderUpdateCheckContext): Promise<ProviderUpdateCheck>;
  update?(context: ProviderUpdateContext): Promise<ProviderUpdateResult>;
}
```

| 成员              | 调用时机                                          | 期限  | 结果保留时间                                    |
| ----------------- | ------------------------------------------------- | ----- | ----------------------------------------------- |
| `inspect`         | 打开 Provider 设置时                              | 20 秒 | 30 秒                                           |
| `checkForUpdates` | `inspect` 回答 `installed` 之后，或没有 `inspect` | 25 秒 | `current` 或 `available` 为一小时，其他为 30 秒 |
| `update`          | 用户选择 **更新** 时，每个 Provider 同一时间一个  | 无    | `succeeded` 之后 Paseo 重新读取两个结果         |

Provider 设置中的 **刷新** 会跳过保留的结果，并清除失败的更新。Paseo 从不在会话开始前或按计划调用这些成员。超过期限或抛出异常会变成显示该消息的错误。

`installUrl` 和 `updateUrl` 是 Paseo 在浏览器中打开的 `http` 或 `https` 页面。其中任何一个是其他类型的 URL 时，插件无法启动。

上下文：

| 字段               | 类型                                      | 含义                                                                                                                      |
| ------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `launch`           | `ProviderInstallationLaunch \| undefined` | 会话将使用的启动配置，带有 `resolved`。注册没有声明 `command` 时不存在。                                                  |
| `signal`           | `AbortSignal`                             | 当 Paseo 停止等待或 daemon 停止时中止。                                                                                   |
| `installedVersion` | `string \| undefined`                     | 仅用于 `checkForUpdates`。`inspect` 报告的 `version`，按原样传入。`inspect` 没有报告版本或你没有声明 `inspect` 时不存在。 |
| `report`           | `(event: ProviderUpdateReport) => void`   | 仅用于 `update`。按顺序向用户显示 `{ type: "stdout" \| "stderr" \| "message", text }`。                                   |

`ProviderInstallationLaunch` 是 `{ command, args, env, resolved }`。`resolved: true` 时，`command` 是可执行文件的路径。`resolved: false` 时，Paseo 没有找到可执行文件，`command` 是配置中写的名称。

结果：

| 类型                   | 取值                                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderInspection`   | `{ status: "installed", version?: string }` 或 `{ status: "not_installed" }`                                                           |
| `ProviderUpdateCheck`  | `{ status: "current" }`、`{ status: "available", versions?: string[], message?: string }` 或 `{ status: "unknown", message?: string }` |
| `ProviderUpdateResult` | `{ status: "succeeded", message?: string }` 或 `{ status: "failed", message: string }`                                                 |

Paseo 按原样显示 `version`、`versions` 和 `message`，不解析或排序它们。只要 `inspect` 报告的 `version` 不变，Paseo 会在最长一小时内复用 `current` 或 `available` 的结果。它保留 `report` 输出的最后 65,536 个字符。不符合这些结构的结果是错误。只要 `inspect` 报告 CLI 已安装且你声明了 `update`，就会出现 **更新**，与 `checkForUpdates` 的回答以及是否声明它无关；没有 `update` 时，Paseo 在同样条件下提供 `updateUrl`。

#### Provider 故障排查 {#provider-troubleshooting}

**需要 Paseo 0.18**。较旧的版本会忽略 `docsUrl`，并且只显示 `diagnostic` 文本。Provider 设置的 ⋮ 菜单中有 **诊断报告** 和 **文档**。用户会把报告复制到问题反馈中，所以请把能解释错误结果的事实写进报告。

`ProviderRegistration.docsUrl` 是 **文档** 打开的 `http` 或 `https` 页面。请让它指向说明如何设置该 Provider 以及如何解决常见问题的页面。它是其他类型的 URL 时，插件会启动失败。没有声明时，Paseo 会隐藏 **文档**。

报告由 Provider 的 `label` 和若干行组成，每行是一个 `Label: value`。Paseo 会写入以下各行：

| 行                                                             | 显示条件                                                  |
| -------------------------------------------------------------- | --------------------------------------------------------- |
| `Command source`、`Configured command`                         | 声明了 `command`                                          |
| `Daemon PATH`、`Daemon shell`、`PATH matches`、`Resolved path` | 声明了 `command`                                          |
| `Version`                                                      | Paseo 找到了可执行文件，且你声明了 `installation.inspect` |
| `Models`、`Status`                                             | 始终显示                                                  |

`status(request)` 会在这些行之后添加你的行。`request.launch` 是会话将使用的启动配置。

```ts
async status({ launch }) {
  if (!launch) return { available: false, diagnostic: "example-agent has no command" };
  const profile = launch.env.EXAMPLE_PROFILE ?? "default";
  return { available: true, diagnostic: `Profile: ${profile}\nSign-in: ${signInSource(launch.env)}` };
}
```

| 结果                               | 效果                                                             |
| ---------------------------------- | ---------------------------------------------------------------- |
| `{ available: true, diagnostic? }` | `diagnostic` 的每一行是报告中的一行。每行请写成 `Label: value`。 |
| `{ available: false, diagnostic }` | Provider 不可用。报告在 `Error` 行中显示 `diagnostic`。          |

Paseo 每次检查 Provider 是否可用时都会调用 `status`，不只是在生成报告时。报告不会自动换行，所以每一行请写得简短。

### 用量来源 {#usage-sources}

**需要 Paseo 0.11**。在服务端入口中用 `server.registerUsageSource()` 注册一个来源。从 `@getpaseo/plugin/server/usage` 导入它的契约和辅助函数。

一个来源实现两个调用：

```ts
interface UsageAccount {
  key: string;
  label?: string;
  harness?: string;
  input: JsonValue;
}

type UsageScope =
  | { kind: "global"; launch?: ProviderLaunch }
  | {
      kind: "session";
      provider: string;
      model?: string;
      env: Record<string, string>;
      launch?: ProviderLaunch;
      instance?: { id: string; label: string; dir?: string };
    };

interface UsageSourceRegistration {
  id: string;
  label: string;
  icon?: string;
  provider?: string;
  providers?: readonly string[];
  locatorEnvKeys?: readonly string[];
  input: ZodType;
  refresh?: "automatic" | "manual";
  discover(scope: UsageScope): Promise<UsageAccount[]>;
  fetch(input: unknown): Promise<UsageReport>;
}

type UsageReport =
  | {
      status: "available";
      planLabel?: string;
      windows: UsageWindow[];
      balances?: UsageBalance[];
      details?: UsageDetail[];
    }
  | { status: "unavailable"; problem: UsageProblem }
  | { status: "error"; error: string; retryAt?: string };

type UsageProblem =
  | { kind: "expired"; expiresAt: string; refreshedBy?: string }
  | { kind: "rejected"; status: number; refreshedBy?: string }
  | { kind: "no_quota"; detail: string };
```

会话发现只返回该 Agent 运行时使用的那个登录。Agent 弹出框只使用这些输入；它从不尝试来自全局发现或其他 Agent 的登录。对于其他任何 Provider，返回 `[]`。全局发现会列出每个账号，包括已过期的登录。

从会话的启动环境中解析会话账号。没有登录时返回 `[]`。不要在会话发现中扫描默认存储，也不要在全局发现中扫描 Agent。发现是一种查询，没有 Agent 生命周期钩子。已关闭的 Agent 在恢复之前没有会话范围。

主机的 Usage 列表还会为每个已启用且配置了目录或凭据定位环境变量的 Provider 运行一次会话发现，使自定义 Provider 的登录在运行任何 Agent 之前就能显示。daemon 只会将该范围分发给声明了 `providers` 且包含该 Provider 基础 ID（若未继承则为其自身 ID）的用量来源，此时不带 `model`，且 `env` 会过滤为仅保留标准 OS/XDG 定位变量（`HOME`、`USERPROFILE`、`USER`、`APPDATA`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_STATE_HOME`）加上来源自己声明的 `locatorEnvKeys`。未声明的 Provider 环境变量（例如认证 token、API 密钥和任意配置变量）默认会被剥离；只有声明了 `provider` 的来源（同一所属插件或内置插件内）还会收到该 Provider 解析后的 `launch`（命令、参数及完整环境变量）。

该范围还携带 `instance`：Provider 的 `id`、`label`，以及（当它保留自己的数据目录时）`dir`。每份报告会列出在其登录上运行的 Provider，Usage 用它们来命名卡片，所以你的来源不需要在标签中加入 Provider 名称。Agent 会话范围和较旧的主机不提供 `instance`。

输入指定凭据存储的位置；不要把凭据放进输入或报告中。Paseo 在调用 `fetch()` 之前会按你的 schema 校验每个输入。在任何范围内，相同的键就是同一份报告；只有当有序的登录输入一致时，获取才会共享五分钟的缓存。每次登录获取有 20 秒的截止时间。

如果每次获取都会让用户付出代价（例如厂商要求只在用户请求时才运行的配额检查），请设置 `refresh: "manual"`。**需要 Paseo 0.19.0**；更早的版本会忽略该字段并按自己的计划获取，所以请把 `requirements.paseo` 设为 `>=0.19.0`。设置后，Paseo 只在用户在 Usage 中选择 **Refresh** 或运行 `paseo usage ls --refresh` 时调用 `fetch()`。启动 daemon、打开 Usage、侧边栏摘要和 Agent 弹出框都不会调用它。在 daemon 启动后的第一次刷新之前，报告的状态是 `not_fetched`，卡片会提示用户刷新。之后，Paseo 会一直显示上一次的结果，直到下一次刷新，并且不会重试失败的获取。报告带有 `refresh: "manual"`，所以每个客户端都能知道它的值只在请求时才会变化。每次列出时仍会运行发现，所以不要在 `discover()` 中执行代价高的调用。

当厂商告知何时可以再次请求时（例如限流的 `Retry-After`），请返回 `{ status: "error", error, retryAt }`，其中 `retryAt` 是 ISO 时间。**需要 Paseo 0.19.0**；更早的版本会忽略该字段。之后在 `retryAt` 之前，Paseo 不会再为该账号调用 `fetch()`，除非用户选择 **Refresh**。如果即使是 Refresh 也不能提前调用厂商，请在来源中保存等待时间，并直接用它作答。请在 `error` 中只写原因，不要写时间：用量卡片会倒计时到 `retryAt`，`paseo usage` 会打印该时间。早于 0.19.0 的客户端只显示 `error`。

内置的会话路由：

| 来源         | 会话                                           | 登录存储                                                                                                                                              |
| ------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude       | `claude`                                       | `CLAUDE_CONFIG_DIR` 或默认位置；在 macOS 上，该目录对应的钥匙串条目优先                                                                               |
| Claude       | 使用 `anthropic/…` 模型的 `pi`、`omp`          | 该运行环境的 Anthropic 登录存储                                                                                                                       |
| Codex        | `codex`                                        | `CODEX_HOME/auth.json` 或默认位置；没有该文件时，通过 `codex app-server` 读取钥匙串登录                                                               |
| Codex        | 使用 `openai/…` 模型的 `pi`、`opencode`、`omp` | 该运行环境的 OpenAI 登录存储                                                                                                                          |
| Cursor       | `cursor`                                       | 该会话的 `XDG_CONFIG_HOME`、`APPDATA` 或主目录下 cursor-agent 的 `auth.json`；在 macOS 上默认读取钥匙串，除非设置了 `AGENT_CLI_CREDENTIAL_STORE=file` |
| Muse         | `muse`                                         | 该会话自己的 Muse 启动配置                                                                                                                            |
| 其他内置来源 | 任意                                           | 无会话发现                                                                                                                                            |

Claude 会排除 Bedrock、Vertex 以及使用其他 `ANTHROPIC_BASE_URL` 的会话。Codex 会排除设置了 `OPENAI_BASE_URL` 的会话。Cursor 会排除通过 `CURSOR_API_KEY` 或 `CURSOR_AUTH_TOKEN` 验证的会话。

使用稳定的账号键：由 `[A-Za-z0-9._-]` 中的字符组成，长度为 1–128。它标识被计量配额的账号或组织，并且在 token 轮换后保持不变。不要把凭据或原始邮箱地址用作键。对于敏感的稳定身份，请使用 `hashAccountKey()`；当账号元数据不可用时，使用存储位置标识。标签可以为账号命名，但不会成为账号的身份。

按优先顺序返回登录，并把 `harness` 设为所属运行环境的显示名称，例如 Codex、OpenCode、Pi 或 OMP。daemon 把输入视为不透明的值，从不从中推导标签。

主机范围的 Usage 弹窗会把键相同的登录归为一张账号卡片，并发尝试它们，在选择结果时优先考虑发现的顺序。如果任一登录返回 `available`，就显示用量且没有错误。如果全部失败，就把每个登录的错误分行显示，并附上它的运行环境标签和各自的解决方法。发现失败会由 daemon 记录到日志，并且不会产生卡片。

时间窗口的名称必须来自 Provider 的数据：显式的时长、具名的 API 字段（例如 `five_hour` 或 `weekly`），或 Provider 自己的周期名称。响应中的位置和重置倒计时并不能确定时长。当 Provider 省略时长时，请使用 “Rolling” 或 “Primary limit” 之类的中性名称，并在适配器旁说明缺失的元数据。

对于数值形式的时长，请使用 `@getpaseo/plugin/server/usage` 中的 `windowFromReportedDuration()`（Paseo 0.11+）。传入报告的秒数或 `null`、一个中性的 `unknown` 标识和名称，以及可选的稳定配额 `scope`。该辅助函数会一并推导出 ID、标签和短标签；它不接受对时长标签的覆盖。对于具名的 API 周期，请使用 `windowFromUsedPct()`，并采用该字段所支持的名称。

窗口 ID 标识的是配额范围和周期，而不是它在响应中的位置、使用率或重置时刻。对于特定于模型的配额，请以 Provider 稳定的功能 ID 作为范围；没有 ID 时退回到报告的限额名称。在位置移动和显示名称变化时保持 ID 不变。不要把旧的、有歧义的 ID 映射到另一个周期：已保存的固定项会在所有账号中按来源和窗口 ID 匹配，因此用户必须重新选择修正后的窗口。

在用户自定义固定项之前，`summary: true` 会选择来源的默认值。应用会为卡片、侧边栏和开关计算出同一个生效的选择。第一次编辑会把这些默认值保存为快照；显式的空选择会保持为空。

用户可能想关注的每个数字（例如额度或花费）都应作为 balance 报告，而不是 detail。用户可以把 balance 与窗口一起固定到侧边栏，同样按来源和 balance ID 匹配；detail 是文本，不能固定。像窗口一样给 balance 一个 `shortLabel`，例如 `"cr"`；当单位本身已经说明含义时（例如美元金额）使用 `""`。

请在 `fetch()` 中重新读取所选的存储，让 CLI 的 token 轮换生效。不要兑换 refresh token，也不要写入凭据存储：在别处刷新可能会使 CLI 的副本失效，而重写解析过的文件可能会丢弃你没有建模的字段。如果存储在发现之后消失了，请抛出错误；卡片会显示该错误，直到下一次发现将其移除。

使用 `unavailable(problem)` 说明为什么某个已有的登录无法提供配额。它需要一个 problem；没有不带参数的形式。`expiresAt` 是 ISO 时间戳。被拒绝的登录会携带上游的 HTTP 状态码。`refreshedBy` 是一个 CLI 名称，例如 `claude`、`codex`、`opencode`、`omp` 或 `pi`。解决方法的句子由 Paseo 负责。不要在该字段中放入说明或面向用户的句子。对于 `no_quota`，`detail` 会原样显示。

```ts
import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { hashAccountKey, unavailable } from "@getpaseo/plugin/server/usage";
import { findLoginStores, readLogin, readQuota } from "./server/logins";

const input = z.object({ path: z.string() }).strict();

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "example-usage",
    label: "Example",
    icon: "icon.svg",
    input,
    discover: async () =>
      (await findLoginStores()).map((path) => ({
        key: hashAccountKey(path),
        input: { path },
      })),
    fetch: async (value) => {
      const { path } = input.parse(value);
      const login = await readLogin(path);
      if (login.expiresAt <= Date.now())
        return unavailable({
          kind: "expired",
          expiresAt: new Date(login.expiresAt).toISOString(),
          refreshedBy: "example",
        });
      return readQuota(login);
    },
  });
  return () => {};
}
```

内置的 Claude 发现优先使用 macOS 钥匙串中的登录，只有当钥匙串为空时才使用 Claude Code 的凭据文件。`CLAUDE_CONFIG_DIR` 选择该文件所在的目录。新的 token 使用 OAuth 资料中的账号和组织 ID；已过期或被拒绝的资料使用存储位置的哈希。Codex 依次优先使用 Codex CLI、OpenCode、Pi 和 OMP，并按保存的元数据或 JWT 声明中的 ChatGPT 账号 ID 分组。Pi 和 OMP 的登录在过期后仍可被发现。OMP 需要 `node:sqlite`。

不带 ID 调用 `usage.list_reports` 时会发现账号。带 ID 调用时，它会刷新已知的账号，而不重新发现身份。如果某个存储切换了账号，现有卡片会显示新登录的配额，直到下一次发现。报告默认会缓存五分钟，自动来源可通过 `cacheTtlMs` 指定不同的缓存时长；`forceRefresh` 会绕过缓存。条目携带 `id`、`account.label` 和 `fetchedAt`。失败的账号还会携带可选的 `loginErrors` 条目，其中包含 `harness` 和每个登录失败的 `report`。客户端通过 `server_info.features.usageSources` 判断是否启用此功能。较旧的 `provider.usage.list` RPC 会为 0.10 客户端映射同样的报告，并把问题渲染到它的 `error` 字符串中。

来源图标是一个文件路径，规则与 Provider 图标相同。

## worktree 管理器 {#worktree-managers}

**需要 Paseo 0.17**。在服务端入口 `index.server.ts` 中调用 `server.registerWorktreeManager()`，可将 Git worktree 的创建、移除和恢复委托给 Worktrunk 等外部工具，而无需由 Paseo 直接运行 `git worktree add` 和 `git worktree remove`。

```ts
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  return server.registerWorktreeManager({
    async create(request, { signal }) {
      if (request.kind !== "branch-off") return;
      const { stdout } = await execCommand(
        "wt",
        [
          "-C",
          request.repoRoot,
          "switch",
          "--create",
          request.branch,
          "--base",
          request.startPoint ?? request.baseRef,
          "--no-cd",
          request.untrusted ? "--no-hooks" : "--yes",
          "--format=json",
        ],
        { signal },
      );
      const { path } = JSON.parse(stdout) as { path: string };
      return { type: "created", path };
    },
    async remove({ repoRoot, path, force, untrusted }, { signal }) {
      const skipHooks = untrusted || repoRoot === null;
      await execCommand(
        "wt",
        [
          "-C",
          repoRoot ?? path,
          "remove",
          "--foreground",
          "--no-delete-branch",
          skipHooks ? "--no-hooks" : "--yes",
          ...(force ? ["--force"] : []),
          path,
        ],
        { signal },
      );
      return { type: "removed" };
    },
    async restore({ repoRoot, path, target, untrusted }, { signal }) {
      if (target.type !== "branch") return;
      const { stdout } = await execCommand(
        "wt",
        [
          "-C",
          repoRoot,
          "switch",
          target.branch,
          "--path",
          path,
          "--no-cd",
          untrusted ? "--no-hooks" : "--yes",
          "--format=json",
        ],
        { signal },
      );
      const { path: restoredPath } = JSON.parse(stdout) as { path: string };
      return { type: "restored", path: restoredPath };
    },
  });
}
```

- **Create**：在所有 `worktree.create.before` 钩子之后、`worktree.create.after` 之前运行，超时为 120 秒。返回 `{ type: "created", path }` 表示接管创建，返回 `undefined` 表示放弃并交由下一个管理器或 Paseo 内置 Git 检出处理。创建新分支时，Paseo 会在调用管理器前解析 `baseRef`，并刷新用作起点的远程跟踪引用。如果获取失败，则使用本地缓存的引用。当 `request.untrusted` 为 `true`（例如来自 fork 变更请求）时，请跳过仓库内定义的钩子。Paseo 会验证 `path` 是同一仓库下新建且安全的命名分支 Git worktree，并记录实际检出的 `HEAD` 分支（管理器可自行规范或生成唯一分支名，但在 `branch-off` 时应创建新分支），随后写入基准元数据并生成 `paseo.json`。如果采纳或后续创建步骤失败，Paseo 会根据返回的路径回滚。回调在返回前抛出错误或收到中止信号时，由管理器清理自己创建的 worktree。由管理器创建的 worktree 会跳过首个 Agent 的分支自动重命名。
- **Remove**：可选。在工作区归档和创建回滚时运行，位于 Paseo 执行 `paseo.json` 清理并保存 `refs/paseo/kept-commits/<sha>` 之后。删除目录后返回 `{ type: "removed" }`，或返回 `undefined` 回退到 Git。当 `untrusted` 为 `true`（例如来自 fork 变更请求）或 `repoRoot` 为 `null` 时，请跳过仓库内定义的钩子，并在可用时从 `repoRoot` 运行。Paseo 会将移除路由到创建该 worktree 的插件；若该插件已停用或移除，则回退到内置 Git。
- **Restore**：可选。在取消归档且 worktree 目录已被删除时运行，接收必须恢复到的原路径 `path`、目标 `target`（`branch`、`commit` 或 `from-base`）以及 `untrusted`。返回 `{ type: "restored", path }`，或返回 `undefined` 回退到 Git。Paseo 会验证检出结果是否为指定的分支、分离 HEAD 的提交，或位于指定基准提交的新分支。清理规则与 Create 相同。当 `restore` 回退到 Git 时，Paseo 会清除该工作区的管理器归属，后续归档也会使用 Git。

完整插件见 [worktrunk 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktrunk)。

## 隧道 Provider {#tunnel-providers}

**需要 Paseo 0.18**。在服务端入口 `index.server.ts` 中调用 `server.registerTunnelProvider()` 注册隧道 Provider，可将本地 HTTP `host:port` 目标转为公网 HTTPS URL。注册返回一个清理函数，调用后会注销该 Provider 并关闭其所有活动的暴露。

```ts
import {
  execCommand,
  spawnProcess,
  terminateProcess,
  type PluginServerContext,
} from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  return server.registerTunnelProvider({
    id: "custom-tunnel",
    label: "Custom Tunnel",
    description: "Expose local HTTP targets through a custom tunnel binary.",
    docsUrl: "https://example.com/docs/custom-tunnel",
    async status({ signal }) {
      try {
        const { stdout } = await execCommand("custom-tunnel", ["--version"], {
          signal,
          timeout: 5_000,
        });
        return { status: "available", detail: stdout.trim() || undefined };
      } catch {
        return {
          status: "unavailable",
          reason: "custom-tunnel is not installed or not on PATH.",
          installUrl: "https://example.com/install",
          fixHint: "Install custom-tunnel and make sure that it is on PATH.",
        };
      }
    },
    async open(target, { report, signal }) {
      report({ type: "connecting" });
      const child = spawnProcess("custom-tunnel", ["http", `${target.host}:${target.port}`], {
        stdio: "pipe",
      });
      signal.addEventListener(
        "abort",
        () => {
          void terminateProcess(child, "SIGTERM").catch(() => undefined);
        },
        { once: true },
      );
      let ready = false;
      child.stderr.on("data", (chunk) => {
        if (ready || signal.aborted) return;
        const match = /https:\/\/[a-z0-9.-]+/i.exec(String(chunk));
        if (!match) return;
        ready = true;
        report({ type: "ready", url: match[0], stability: "ephemeral" });
      });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", () => resolve());
      });
      report({ type: "closed", reason: signal.aborted ? "aborted" : undefined });
    },
  });
}
```

- `id` 必须匹配 `/^[a-z][a-z0-9._-]*$/`，且在已安装插件和内置插件之间唯一。
- `status({ paseo, signal })` 检查该 Provider 能否在此主机上打开隧道。返回 `{ status: "available", detail? }` 或 `{ status: "unavailable", reason, installUrl?, fixHint? }`。
- `open(target, { paseo, signal, report })` 负责一个暴露，直到 `signal` 中止或隧道关闭。`target` 包含 `{ id, host, port, label?, slug? }`。
- 暴露状态变化时调用 `report(event)`：
  - `{ type: "connecting", detail? }`
  - `{ type: "ready", url, stability?: "ephemeral" | "stable", detail? }`
  - `{ type: "reconnecting", reason? }`
  - `{ type: "error", message, recoverable?: boolean }`
  - `{ type: "closed", reason? }`
- 隧道保持连接期间，`open()` 应保持挂起。`signal` 中止时，停止子进程或移除远程规则，报告 `{ type: "closed" }`，然后返回。如果 `open()` 抛出错误，或在报告 `ready` 之前退出，Paseo 会将该暴露标记为失败并将其完整移除。

完整插件见 [tunnel-provider 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/tunnel-provider)。

## 认证来源 {#authentication-sources}

对于已关联的 Provider，请打开 **设置 → 你的主机 → Providers** 并选择该 Provider。其账号部分会与 Provider 可用性分开显示认证来源状态。如果存在多个登录方法，请先选择一个方法，然后按照认证来源的说明、浏览器链接、验证码或输入提示操作。链接会在你的设备上打开。返回同一 Provider 可继续跟踪进度；离开该页面不会取消登录。**Cancel sign-in** 会报告主机的结果，包括保存阶段已过晚而无法取消的情况。断开连接会清除认证来源已保存的登录状态；可选的吊销操作还会请求远程吊销。

应用只会保留尝试 ID 和已提交的提示 ID 用于恢复状态，永远不会保留输入答案或验证挑战内容。重连后会继续观察同一次尝试。在主机重启或结果过期后，请先检查账号状态再重试。未获确认的输入答案不会自动重发。保存超时的操作可能仍在后台运行：被拒绝的重试会保留恢复 ID，并提示你必须等待后显式重试。认证来源的登录成功并不代表二进制文件、平台或配置已经就绪。只要 Provider 能通过生效的配置正常运行，就无需强制已关联的认证来源处于已登录状态。

使用 [CLI 认证命令](/docs/reference/cli#paseo-auth)，无需应用界面即可调试你的认证来源。

当多个后端需要共享同一登录状态时，请在服务端插件中注册认证来源。面板后端、用量来源或 Agent Provider 可通过 `server.authentication.acquire()` 获取凭据。请从 `@getpaseo/plugin/server/authentication` 或 `@getpaseo/plugin/server` 导入契约类型。远程客户端在使用生命周期操作前必须先检查 `server_info.features.pluginAuthentication`。

认证来源自行负责存储、厂商请求、校验、续期锁和远程吊销。你可以选择内存、文件、厂商 SDK 存储或其他适合插件的存储方式。Paseo 负责管理登录尝试、界面展示、所有权、取消和传输。来源 ID 在整个主机范围内唯一，独立于 Provider 和用量来源 ID。每个来源代表一个当前登录状态。

你可以从仓库中的两个可运行示例开始：`plugin-examples/authentication-source` 创建仅内存的示例凭据；`plugin-examples/authentication-consumer` 在另一个服务端 worker 中获取它们，并通过 `authentication.summary` 返回问候语。它的 Provider 注册演示了如何关联，并说明自身不运行 Agent。示例 URL 和验证码没有任何厂商登录行为。切勿向合成示例输入任何真实凭据。

从 `index.server.ts` 注册认证来源，并将其实现保留在 `server/` 目录下：

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createSource } from "./server/source";

export default function contribute(server: PluginServerContext) {
  const registration = server.registerAuthenticationSource(createSource());
  // 当你自己的存储监听器检测到登录变化时，调用 registration.changed()。
  return () => {};
}
```

完整的认证来源契约如下：

```ts
interface CredentialType<T extends JsonValue> {
  id: string;
  schema: ZodType<T>;
}

type AuthProblem =
  | { status: "sign_in_required"; reason: "missing" | "expired" | "rejected" }
  | { status: "error"; message: string }
  | { status: "unavailable"; message: string };

type AuthStatus =
  | {
      status: "connected";
      accountLabel?: string;
      expiresAt?: string;
      via?: "login" | "env_override";
      envKey?: string;
    }
  | AuthProblem;

type CredentialResult<T> = { status: "available"; value: T; expiresAt?: string } | AuthProblem;

type AuthAction =
  | { type: "open_url"; url: string; label: string }
  | { type: "show_code"; code: string; instruction: string }
  | { type: "copy_command"; command: string; label: string };

interface AuthStep {
  message: string;
  actions: readonly AuthAction[];
  expiresAt?: string;
}

interface AuthContext {
  signal: AbortSignal;
}
interface AuthFlowContext extends AuthContext {
  readonly isLocalClient: boolean;
  publish(step: AuthStep): void;
  requestInput(
    step: AuthStep & {
      input: { label: string; secret: boolean };
    },
  ): Promise<string>;
  commit(save: () => Promise<void>): Promise<void>;
}

interface AuthenticationSource<T extends JsonValue = never> {
  id: string;
  label: string;
  icon?: string;
  credential?: CredentialType<T>;
  credentialBindingKey?: string;
  methods: readonly { id: string; label: string }[];
  status(context: AuthContext): Promise<AuthStatus>;
  authenticate(methodId: string, flow: AuthFlowContext): Promise<void>;
  acquire?(context: AuthContext & { forceRefresh: boolean }): Promise<CredentialResult<T>>;
  disconnect(context: AuthContext): Promise<void>;
  revoke?(context: AuthContext): Promise<void>;
}
```

`JsonValue` 表示 JSON 兼容数据；`ZodType` 来自 `zod`。各方法必须拥有唯一的 ID 且至少声明一个方法。对于由自身 CLI 或运行时在磁盘管理凭据的仅登录来源，可同时省略 `credential` 和 `acquire`；当消费方需要通过 `server.authentication.acquire()` 获取结构化凭据时，请同时提供这两者。当多个来源共享同一底层凭据存储时，请设置可选的 `credentialBindingKey`，以便串行化登录、断开连接和吊销操作，并在变更时联动失效兄弟来源及关联 Provider。当环境变量覆盖了本地登录状态时，请在已连接状态中设置 `via: "env_override"` 与 `envKey`，界面与 CLI 会清楚提示生效的环境变量覆盖并隐藏本地登录或断开操作。如果提供了 `icon`，它必须是相对于插件的 SVG 路径，且遵守前文 Provider 图标的限制。元数据、状态和问题消息属于公开展示数据，请使用安全文本，切勿在这些字段中放入原始厂商响应、token、登录 URL 或验证码。若需给出明确的登录指引，请从 `@getpaseo/plugin/server/authentication`（`/server` 同样导出）抛出 `AuthenticationError`：

```ts
import { AuthenticationError } from "@getpaseo/plugin/server/authentication";
// 在 authenticate() 中检查厂商响应后：
throw new AuthenticationError("Team policy forbids API keys. Contact your administrator.");
```

其非空消息（最多 1024 个字符）会成为发起此次尝试的 `error`，即使旧的登录状态仍保持已连接也是如此。请编写不含凭据的展示文本；切勿用该类型包装原始厂商异常。未分类的抛出错误会产生由主机生成的失败消息。

### 凭据格式与获取 {#credential-formats-and-acquisition}

凭据类型 ID 用于命名有文档约定的格式及其目标后端/权限范围，例如 `example.user-api-key.v1`。只向消费方提供必要的材料：API 密钥、签名值、访问 token、账号 ID、后端 URL 或请求头映射。将刷新 token、厂商登录会话、OAuth 校验器和存储位置保留在认证来源内部。双方 worker 都会使用各自本地的 schema 校验凭据。类型 ID 或 schema 不匹配属于编程错误。schema 和保存回调永远不会跨 worker 序列化。

仅当发起方直连 daemon 主机的回环网络接口且未传入 `--no-open`（`isLocalClient: false`）时，`flow.isLocalClient` 才为 `true`；通过中继、移动端、路由转发或非回环地址建立的连接始终为 `false`。请注意 SSH 端口转发或本机反向代理同样会从回环地址抵达 daemon，因此请将 `isLocalClient` 视为交互提示，而非用户浏览器一定位于 daemon 本机的绝对保证。请根据客户端位置与流程按需发布 `open_url`、`show_code` 和 `copy_command` 操作。对仅登录来源调用 `server.authentication.acquire()` 会返回 `{ status: "unavailable", message: ... }`。

每个服务端插件都拥有相同的获取接口，包括不包含 Provider 的插件：

```ts
import { z } from "zod";

const credential = {
  id: "synthetic.example-key.v1",
  schema: z.object({ key: z.string(), displayName: z.string() }),
};
const result = await server.authentication.acquire({
  sourceId: "synthetic-auth",
  credential,
  forceRefresh: false, // 可选，默认为 false
  signal: lifetime.signal, // 可选的调用方取消信号
});
if (result.status === "available") {
  // 使用 result.value.key 发起后端请求；只向应用返回派生后的视图数据。
}
const removeListener = server.authentication.onChanged("synthetic-auth", () => {
  // 失效你自己的缓存视图数据。通知中不包含凭据。
});
```

`acquire()` 必须返回可用的凭据。需要时请续期，否则返回 `sign_in_required`。`expiresAt` 是可用凭据的 ISO UTC 时间戳，而不是刷新 token 的时间戳。缺少时间戳表示有效期未知。`status()` 不得把已知过期或被拒绝的凭据报告为已连接。主机在到达公布的过期时间时会移除已连接状态并重新检查状态；主机按需获取凭据，不会无限期在后台刷新空闲账号。

收到真实的厂商认证拒绝后，调用 `acquire({ ...request, forceRefresh: true })` 并最多重试该操作一次。认证来源必须重新验证或替换被拒绝的值，如果无法续期则返回需要重新登录。切勿在网络错误或 HTTP 5xx 后强制刷新。网络失败时请返回安全的 `error` 并保留已保存的登录状态。认证来源自行负责单飞（single-flight）续期与存储加锁，包括与其他进程的协调。

缺失或未加载的来源返回 `unavailable`。获取操作会响应调用方取消信号和来源生命周期。完成登录、断开连接和吊销后会自动重新检查状态。在这些操作之外检测到存储变更时，请调用注册句柄的 `changed()`。通知会使关联 Provider 的状态与目录失效，并告知服务端消费方；通知不会传递 token。

### 展示步骤与保存 {#present-steps-and-save}

`publish()` 会替换当前步骤。可发布用于浏览器跳转的 HTTP(S) URL、带有说明文字（指明是输入还是核对）的 `show_code` 操作，或同时发布两者。认证来源代码自行负责轮询、回调解析、state/PKCE 校验以及 token 交换。每个步骤最多包含八个操作；消息、标签、URL、验证码和说明的长度均受协议限制。步骤不能包含 HTML 或可执行操作。

使用 `requestInput()` 请求文本或隐藏输入。主机分配一个提示 ID，并只为该提示接受一次回答。连续提示会获得不同的 ID。替换步骤会拒绝上一个未完成的输入等待器；过期或重复的回答永远无法满足另一个提示。如果自动完成与手动输入产生竞态，请处理后备 promise 的拒绝错误。提示输入的值永远不会出现在观察快照或常规主机日志中。步骤的可选过期时间独立于凭据过期时间，也不能延长尝试的总截止时间。

先在暂存区准备并校验待保存的凭据，切勿提前覆盖旧登录。然后调用 `flow.commit(async () => { /* 原子写入暂存凭据 */ })`。该回调会在主机准许后于认证来源 worker 内部执行。在准许前取消会直接拒绝 commit，而不会执行回调。在最终保存阶段取消会返回 `too_late`；请完成原子保存。保存失败会导致尝试失败，并触发主机重新检查来源状态。

公开的保存确认超时并不代表保存已经停止。只要来源调用仍在执行中，新的登录、断开连接和吊销都会保持阻塞，且取消会返回 `too_late`。即使发生延迟完成，该次尝试仍保持失败状态；来源状态会反映实际已保存的登录。请等待操作结束，或重新加载认证来源插件以退役其 worker 后再重试。只要正在退役的 worker 仍有未完成的变更操作，就不能重新注册该来源 ID。派生子进程 worker 走正常的关闭/终止路径；内置进程内 worker 必须在关闭完成前让回调 settle。abort 信号永远无法证明写入已经停止。

保存期间发生进程崩溃会导致结果处于中断/未知状态，直到再次读取状态为止。跨崩溃不存在恰好一次的保证。在厂商签发凭据过程中取消仍可能留下未使用的远程凭据；本地取消不承诺远程吊销。请在轮询和其他来源逻辑中响应 flow 的 `signal`。

### 公开生命周期与所有权 {#public-lifecycle-and-ownership}

`PaseoApi.authentication` 提供以下受 `server_info.features.pluginAuthentication` 门控的安全生命周期方法：

| 方法                                     | 返回结果与权限                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| `listSources()`                          | `{ sources }`，需要 `daemon.read`；仅包含元数据与状态                  |
| `observeSources({ signal? })`            | 受管来源订阅，同上权限                                                 |
| `start(sourceId, methodId)`              | `{ attempt }`，需要 `daemon.manage`                                    |
| `observeAttempt(attemptId, { signal? })` | 受管尝试订阅，需要 `daemon.manage` 且匹配发起该尝试的 principal/client |
| `input(attemptId, promptId, value)`      | `{ attempt }`，同尝试权限                                              |
| `cancel(attemptId)`                      | `{ attempt, outcome }`，同尝试权限                                     |
| `disconnect(sourceId)`                   | 需要 `daemon.manage`；清除本地登录                                     |
| `revoke(sourceId)`                       | 需要 `daemon.manage`；仅当认证来源实现了 `revoke` 时提供               |

受管订阅提供 `ready`、`subscribe({ snapshot, update, error? })` 和 `release()`。它们会在重连后恢复最新的快照。来源更新使用 `authentication.sources.update`；尝试更新使用 `authentication.attempt.update`。对应的传输操作使用 `authentication.<operation>.request/response`，观察分别使用 `list_sources` 和 `observe_attempt`。这里没有任何公开的凭据获取 RPC、客户端获取方法或 MCP 凭据导出工具。

尝试快照包含 `id`、`sourceId`、`methodId`、`state` 和 `deadline`，以及当前的 `step`、可选的 `prompt` 或安全的 `error`。状态包括 `starting`、`waiting`、`finishing`、`succeeded`、`failed`、`cancelled` 和 `expired`。每个来源同一时间只能有一个活跃尝试。同一拥有者再次启动会返回同一尝试；其他拥有者会收到忙碌错误。观察验证挑战并提交回答需要原始的 principal 和 client ID，因此仅凭尝试 ID 无法获得访问权限。使用相同身份重连会保留该尝试；释放视图订阅不会取消它。

在进入最终保存前，尝试最长可持续十分钟；已准许的保存拥有三十秒确认窗口。无响应的保存会变为失败状态并提示检查来源状态，因为主机无法确定存储是否已提交。终态结果保留五分钟；已准许但超时的写入会保留尝试直至 settle，随后再保留五分钟。主机最多保留 100 条尝试记录。worker 卸载会中断进行中的尝试；daemon 重启会丢弃它们，之后认证来源会通过状态检查重新发现已保存的登录。

取消的结果为 `cancelled`、`too_late` 和 `terminal`。对终态尝试重复取消会返回其保留的结果。断开连接/吊销无法中断其他拥有者的活跃尝试或已准许的保存。吊销会先于本地断开执行远程请求；吊销失败时保留本地状态。请从你的认证来源暴露安全的失败消息，并保持本地断开连接可独立使用。

### Provider 关联与信任模型 {#provider-linkage-and-trust}

在 Provider 注册中添加可选元数据：

```ts
server.registerProvider({
  ...provider,
  authentication: {
    sourceId: "synthetic-auth",
    credentialType: "synthetic.example-key.v1", // 对于仅登录来源可省略。
  },
});
```

关联元数据仅用于在 Provider 配置中标识认证来源，并在其变更时使状态与目录失效。它本身不授予任何额外权限：每个服务端插件原本就已经拥有获取接口。Provider 必须在状态检查、目录查询和需要凭据的会话请求中通过同一接口获取凭据。Paseo 不会把凭据值注入到 Provider 的环境变量中。二进制文件、平台与配置可用性以及外部凭据覆盖仍由 Provider 自行管理。请单独标识生效的外部覆盖，避免认证来源状态误报它。

凭据获取返回的是快照。断开连接或吊销无法抹除已经交给消费方的副本，主机也不会停止正在运行的 Agent 或请求。每个消费方自行管理其请求或会话的生命周期，并在需要时重新获取。

插件是受信任的、非沙盒化的代码。获取凭据通过私有 worker IPC 进行，插件身份由主机分配。主机审计日志仅记录插件 ID、来源 ID、时间和结果，绝不记录凭据、提示回答、验证链接或验证码。受信任的插件理论上可以主动通过自身的文件、日志或 RPC 暴露凭据；类型 ID 与私有传输并不构成沙盒。请将凭据获取保留在后端代码中，并只向客户端界面返回派生数据。

## 入口与清理 {#entry-point-and-cleanup}

每个存在的入口都默认导出一个贡献函数，并返回清理函数。客户端入口接收 `PluginClientContext`；服务端入口接收 `PluginServerContext`。客户端注册方法返回幂等的移除函数，但标题栏按钮和 Composer 标签除外，它们返回 `{ update, remove }` 句柄。入口的清理函数会在 Paseo 移除剩余的注册之前运行。

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Main } from "./client/main";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "My plugin", Component: Main });
  return () => {};
}
```

清理函数可以是异步的。请释放插件创建的计时器、监听器、套接字和其他资源。重新加载、停用和移除会销毁受影响的插件安装。停止服务端插件还会关闭它的 daemon 会话并停止其子进程。客户端安装遵循[主机与生命周期](#hosts-and-lifecycle)中的规则，包括在暂时断开连接时保留安装。

### 服务端入口 {#server-entry}

**尚未发布的 API。** 发布插件前，请将 `requirements.paseo` 设置为首次包含 `server.dataDir`、`server.host` 和异步服务端入口的版本。

服务端入口可以是 `async` 函数。请在注册处理函数之前，在这里加载已保存的状态或打开数据库：

```ts
// index.server.ts
import { appendFile } from "node:fs/promises";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default async function contribute(server: PluginServerContext) {
  const log = path.join(server.dataDir, "starts.log");
  await appendFile(log, `${new Date().toISOString()} ${server.host.id}\n`);
  return () => {};
}
```

Paseo 会等返回的 Promise 完成后才认为插件已就绪。Promise 被拒绝，或结果不是清理函数时，插件加载失败。入口最多运行 30 秒，daemon 启动也会等它完成，因此请把耗时的网络操作放到后台执行。

`server.dataDir` 是插件在此 daemon 上的可写目录 `<PASEO_HOME>/plugin-data/<pluginId>`，在服务端入口运行之前就已存在。Paseo 从不删除它：重新加载、停用、更新和移除之后它都会保留，因此用相同插件 ID 重新安装时可以读到原有数据。

`server.host` 是运行该插件的 daemon 的 `{ id, label }`。`id` 与客户端代码读到的 `host.id` 相同。`label` 是 `paseo.hosts.list()` 报告的主机名称。每个应用都可以重命名自己保存的主机，因此客户端的 `host.label` 可能不同。

## 附件 {#attachments}

在服务端入口调用 `server.attachments.saveImage({ data, mimeType })`，或在 Provider 的 `connect(request)` 中调用 `request.attachments?.saveImage(...)`，可将原始栅格图片字节存入 Paseo 私有内容寻址附件目录（`<PASEO_HOME>/paseo-attachments/`）：

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default async function contribute(server: PluginServerContext) {
  // 传入原始 Uint8Array 字节；Paseo 会做哈希去重并原子写入（POSIX 权限 0600）。
  const saved = await server.attachments.saveImage({
    data: pngBytes,
    mimeType: "image/png",
  });
  // saved: { path: string; mimeType: string }
  return () => {};
}
```

- `data`：编码后的栅格图片 `Uint8Array` 字节（非空，最大 `128 MiB`），通过 worker IPC 直接按二进制传输，不经过 base64 编码。
- `mimeType`：受支持的栅格 MIME 类型（`image/png`、`image/jpeg`、`image/gif`、`image/webp`、`image/bmp`、`image/tiff`、`image/avif`、`image/heic`、`image/heif`、`image/x-icon`）。`image/svg+xml` 与非栅格类型会拒绝 Promise。
- 返回包含规范主机文件路径与归一化 MIME 类型的 `{ path, mimeType }`，可直接附加到 `tool_call` 条目的 `images` 字段（`ToolCallImage`）。

## 通知 {#notifications}

**需要 Paseo 0.18**。在服务端钩子、RPC 处理函数或后台监听器中调用 `server.notifications.send()`，或在 [Agent 工具](#attach-tools-to-agents) 中通过 `AgentToolContext` 的 `notifications.send()` 调用，可在用户当前活跃的桌面/Web 客户端上发送系统通知，或在用户离开时发送移动端推送通知。

```ts
// index.server.ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  const unhook = server.addHook("agent.turn.after", async ({ agent, outcome }) => {
    if (outcome.kind !== "failed" || agent.background) return;
    await server.notifications.send({
      title: agent.title ?? "Agent failed",
      body: outcome.error.message,
      key: `agent-failed:${agent.id}`,
      open: { type: "agent", agentId: agent.id },
      data: { agentId: agent.id },
    });
  });
  return () => unhook();
}
```

### 发送输入与限制 {#send-input-and-limits}

| 字段    | 必填 | 限制 / 行为                                                                                                |
| ------- | ---- | ---------------------------------------------------------------------------------------------------------- |
| `title` | 是   | 去除首尾空白后的非空字符串；超过 160 个字符时自动截断。                                                    |
| `body`  | 是   | 去除首尾空白的字符串；超过 500 个字符时自动截断。                                                          |
| `key`   | 否   | 去除首尾空白的字符串，1–128 个字符。同一作用域在过去 60 秒内已 `sent` 过相同 `key` 时返回 `deduplicated`。 |
| `open`  | 否   | 声明式点击目标（ID 最多 256 个字符，序列化后不超过 1,024 UTF-8 字节），在未由处理函数处理时用。            |
| `data`  | 否   | 序列化后不超过 1,024 UTF-8 字节的纯 JSON 对象，点击通知时传递给 `client.onNotificationOpen`。              |

声明式 `open` 目标无需客户端入口：

- `{ type: "agent", agentId: string }` 打开并聚焦该 Agent。若用户正在查看该 Agent，Paseo 会[抑制该通知](#suppressed-notifications)。
- `{ type: "workspace", workspaceId: string }` 打开该工作区。
- `{ type: "screen", screenId: string, params?: Record<string, string> }` 携带 URL 参数打开插件界面。

在多人共用的主机上，`open` 目标还决定谁会收到通知。带 `agent` 或 `workspace` 目标的通知只会发给能打开该目标的人。带 `screen` 目标或没有目标的通知，不会发给只能访问部分项目、工作区或文件夹的人。

去重和速率限制按作用域计算。带 `agent` 目标的通知计入该 Agent，其他通知计入你的插件。两个 Agent 可以发送相同的 `key`，一个 Agent 的突发发送也不会限制另一个 Agent。所有带 `agent` 目标的通知还共用一个总上限：突发容量 60，每秒补充 1 个。

`server.notifications.send()` 会解析为以下结果之一：

- `{ status: "sent", notificationId: string }`：daemon 已受理并进入投递流程。这不代表用户已收到：用户可能静音了该通知，或没有可接收的设备。
- `{ status: "suppressed", reason: "focused" }`：用户正在查看 `open` 指向的 Agent。
- `{ status: "deduplicated" }`：`key` 与同一作用域在过去 60 秒内发送的通知重复。
- `{ status: "rate_limited" }`：该作用域超出了令牌桶限制（突发容量 10，每 6 秒补充 1 个），或带 `agent` 目标的通知超出了共用总上限。

字段非法、`title` 为空，或 `open`/`data` 超过 1,024 UTF-8 字节会使返回的 Promise 被拒绝。用户可以在 **设置 → 通知** 中关闭全部插件通知或静音单个插件。

### 被抑制的通知 {#suppressed-notifications}

只有当 `open.type` 为 `"agent"`，且某个桌面或 Web 应用同时满足以下条件时，Paseo 才会抑制通知：

- 应用可见，并且聚焦在该 Agent 上。
- 用户在过去 3 分钟内在该应用中有过操作。

iOS 和 Android 应用不计入。被抑制的通知既不弹出系统通知，也不发送推送。它仍计入速率限制，但不会占用 `key`，因此用户移开视线后，同样的发送会正常投递。Paseo 不会替你重试。

### 在客户端处理通知点击 {#handle-notification-taps-on-the-client}

如需根据 `data` 自定义点击跳转逻辑，请在 `index.client.tsx` 中注册 `client.onNotificationOpen(handler)`：

```tsx
// index.client.tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  const unsub = client.onNotificationOpen(({ event, openScreen, navigation }) => {
    if (typeof event.data?.agentId === "string") {
      navigation.openAgent({ agentId: event.data.agentId, focusHost: true });
    } else {
      openScreen({
        screenId: "alert",
        params: { notificationId: event.notificationId },
      });
    }
  });
  return () => unsub();
}
```

处理函数接收 `PluginCommandCapabilities`（`paseo`、`rpc`、`openScreen`、`composers`、`openSettings`）、`navigation.openAgent`、`navigation.openWorkspace` 以及 `event: { type: "opened", notificationId, data }`。注册 `onNotificationOpen` 后，该处理函数会接管此插件的所有通知点击。通过通知点击冷启动应用时，Paseo 会等待目标主机的插件目录加载完成后再调用你的处理函数；若插件未注册处理函数、所有已注册处理函数均抛出错误，或目录未能在时限内加载完成，Paseo 会回退到通知的声明式 `open` 目标。完整示例见 `plugin-examples/notifications`。

## 钩子 {#hooks}

在 `index.server.ts` 中使用 `server.addHook(name, handler)`。钩子在插件启用时运行，即使没有连接的应用。`addHook` 从 Paseo 0.14 起可用；将 `requirements.paseo` 设置为你开发插件时使用的版本。

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  const remove = server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    env: { ...request.env, REGION: "eu" },
  }));
  return remove;
}
```

### 命名与等待 {#naming-and-timing}

名称遵循 `subject.operation.position`：主体、操作、`before` 或 `after`。名称标识生命周期中的位置；Paseo 是否等待由每个钩子决定，见下表。`workspace` 包括所有工作区，`worktree` 仅包括 git worktree。`terminal` 包括 Paseo 在工作区中启动的所有终端，`command` 包括 worktree 的 setup 和 teardown 命令。

- 等待型钩子结束后 Paseo 才继续。抛出错误、返回无效数据或超过 30 秒会让操作失败，错误包含 `Plugin <id> <hook> failed: …`。修改请求的钩子收到 `{ request }`，可以返回完整的替换请求或 `undefined`。
- [`workspace.archive.before`](#workspacearchivebefore) 是一个例外。它报告警告而不修改请求；失败会变成一条警告，而不会让归档失败。
- [决策钩子](#decision-hooks)是另一类例外。它们返回决策；除非插件是必需插件，否则失败会被忽略。
- 通知收到事件对象，返回 `Promise<void>`。Paseo 不等待；错误会记录在插件名下，原操作继续。`agent.turn.before` 是在轮次开始时发出的通知。

所有处理函数都必须为异步函数。轮次完成包括成功、失败和取消，请查看 `outcome`。权限完成包括待处理请求的所有处理结果，请查看 `resolution`。

创建 Agent 会发生一次，`agent.create.before` 修改已保存的配置。打开 Agent 指启动 Provider 进程，包括首次运行、daemon 重启后恢复、读取历史、导入外部会话和重新加载。`agent.open.before` 为每次启动提供临时的环境变量、指令、工具、MCP 服务器和启动包装。创建会打开 Agent；打开已有 Agent 不会创建它；关闭会结束运行中的实例。在应用中打开标签页不属于此操作。

`worktree.create.after` 在工作区注册前运行，随后是 `workspace.create.after`，两者都早于第一个 Agent 的 `agent.create.before` / `agent.open.before`。

#### 从等待型钩子提前返回 {#return-early-from-a-waiting-hook}

如果操作应立即继续，可以启动独立任务并返回：

```ts
server.addHook("worktree.create.after", async ({ worktree }) => {
  void warmCaches(worktree.path);
});
```

Paseo 只观察返回的 Promise，因此独立任务没有错误报告，也没有取消 `signal`。

#### 决策钩子 {#decision-hooks}

`agent.permission.before`、`agent.message.before`、`access.admit.before`、`access.policy.before` 和 `access.invitation.before` 对某个操作返回决策。返回 `undefined` 表示不改变它。Paseo 按插件 ID 顺序询问插件，任一插件返回 `deny` 即生效。

决策钩子**失败时放行**。当处理函数抛出错误、返回无效结果，或插件耗时超过 30 秒时，Paseo 把错误写入插件日志，忽略该插件对本次操作的所有决策，然后继续。对于[必需插件](#required-plugins)，这种失败按 `deny` 处理，因此请把执行策略的插件设为必需插件。

带有未知字段，或 `message` 超过 400 个字符的结果是无效的。

### 钩子一览 {#hook-list}

| 钩子                       | 等待 | 载荷                                                   | 可修改                                                                  |
| -------------------------- | ---- | ------------------------------------------------------ | ----------------------------------------------------------------------- |
| `workspace.create.before`  | 是   | `{ request }`                                          | 整个创建请求                                                            |
| `workspace.create.after`   | 否   | `{ workspace }`                                        |                                                                         |
| `workspace.archive.before` | 是   | `{ workspace }`                                        | 不修改；返回 `{ warnings }` 阻止非强制归档                              |
| `workspace.archive.after`  | 否   | `{ workspace }`                                        |                                                                         |
| `worktree.create.before`   | 是   | `{ request }`                                          | 创建选项和目标路径                                                      |
| `worktree.create.after`    | 是   | `{ worktree }`                                         | worktree 中的文件；抛出错误中止创建                                     |
| `agent.create.before`      | 是   | `{ request: { config, env?, metadata, workspaceId } }` | 除 `cwd` 外的已保存配置；`env`；`metadata`                              |
| `agent.create.after`       | 否   | `{ agent }`                                            |                                                                         |
| `agent.open.before`        | 是   | `{ request }`                                          | 仅用于启动的 `env`、`appendSystemPrompt`、`tools`、`mcpServers`、`wrap` |
| `agent.close.after`        | 否   | `{ agent }`                                            |                                                                         |
| `agent.archive.after`      | 否   | `{ agent, archivedAt }`                                |                                                                         |
| `agent.message.before`     | 是   | `{ request }`                                          | 不修改；返回[决策](#agentmessagebefore)                                 |
| `agent.turn.before`        | 否   | `{ agent, turnId }`                                    |                                                                         |
| `agent.turn.after`         | 否   | `{ agent, turnId, outcome }`                           |                                                                         |
| `agent.permission.before`  | 是   | `{ agent, request }`                                   | 不修改；返回[决策](#agentpermissionbefore)                              |
| `agent.permission.after`   | 否   | `{ agent, requestId, resolution }`                     |                                                                         |
| `terminal.create.before`   | 是   | `{ request }`                                          | `env`、`wrap`；抛出错误则拒绝                                           |
| `command.run.before`       | 是   | `{ request }`                                          | `env`、`wrap`；抛出错误则拒绝                                           |
| `access.admit.before`      | 是   | `{ request }`                                          | 不修改；返回可收窄会话权限的[决策](#accessadmitbefore)                  |
| `access.policy.before`     | 是   | `{ request }`                                          | 不修改；返回[决策](#accesspolicybefore)                                 |
| `access.invitation.before` | 是   | `{ request }`                                          | 不修改；返回[决策](#accessinvitationbefore)                             |

### 共享载荷 {#shared-payloads}

```ts
interface PluginHookAgent {
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  readonly background: boolean;
  metadata: Record<string, JsonValue>;
}

interface PluginHookWorkspace {
  id: string;
  projectId: string | null;
  cwd: string;
  name: string | null;
  archivedAt: string | null;
  readonly untrusted: boolean;
  metadata: Record<string, JsonValue>;
}

type PluginTurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string; code?: string } }
  | { kind: "canceled"; reason: string };
```

| 字段         | 结构 / 含义                                                                              |
| ------------ | ---------------------------------------------------------------------------------------- |
| `background` | [后台 Agent](#background-agents) 为 `true`                                               |
| `untrusted`  | 工作区或 worktree 来自不受信任的来源（例如 fork 变更请求）时为 `true`                    |
| `turnId`     | Provider 报告的 `string` 或 `null`；在会话恢复后仍保持唯一                               |
| `timeline`   | 已弃用，始终为 `[]`；通过 SDK 获取历史。                                                 |
| `request`    | SDK 的 `AgentPermissionRequest`；`kind` 为 `tool`、`plan`、`question`、`mode` 或 `other` |
| `resolution` | SDK 的 `AgentPermissionResponse`                                                         |
| `archivedAt` | 时间戳字符串                                                                             |

### 元数据 {#metadata}

Agent 和工作区带有 `metadata` 记录，用于保存插件数据。键是字符串，值可以是任意 JSON 值，Paseo 只保存、不读取任何键。给键加上插件 ID 前缀，避免不同插件冲突。标签仍是用于筛选和标记的字符串；结构化数据请用元数据。

可以在创建 Agent 或工作区时设置元数据，也可以之后修改。`null` 删除该键，其他值会替换该键的整个值：

```ts
const agent = await paseo.agents.create({
  config: { provider: "codex/gpt-5.5" },
  cwd: "/projects/shop",
  metadata: { "linear.issue": { id: "ENG-123" } },
});

agent.metadata; // { "linear.issue": { id: "ENG-123" } }
await agent.setMetadata({ "linear.issue": null });
await paseo.workspaces.ref(workspaceId).setMetadata({ "linear.issue": { id: "ENG-123" } });
```

元数据在 daemon 重启后仍然保留。所有钩子载荷都带有元数据：`workspace.create.before` 和 `agent.create.before` 收到调用方发送的元数据，`after` 钩子和 `agent.open.before` 收到已保存的元数据。主机版本过旧时，这些调用会抛出 “Update the host to use metadata.”。

### 启动包装 {#launch-wraps}

`agent.open.before`、`terminal.create.before` 和 `command.run.before` 可以返回 `wrap: [executable, ...args]`，即 `PluginLaunchWrap`。Paseo 随后以 `[...wrap, command, ...args]` 启动进程，例如在沙盒中运行：

```ts
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";

const sandbox: PluginLaunchWrap = ["/usr/local/bin/sandbox-run", "--profile", "agent"];
```

- 可执行文件必须是 daemon 主机上的绝对路径。Paseo 不经过 shell 运行它；Windows 的 `.cmd` 和 `.bat` 启动器例外，它们通过 cmd.exe 运行。每个元素保持为一个参数。
- 第一个返回包装的钩子选定包装。后面的钩子，无论属于同一插件还是之后的插件，可以省略 `wrap` 或返回相同的值。返回不同的值会让操作失败。
- 包装不会被保存。每次启动都会重新询问钩子。
- 不支持 `wrap` 的旧主机会拒绝该字段，操作失败，而不是不加包装地运行。
- 要让启动包装插件在启动失败或运行时崩溃时也保持 fail-closed，请在 **插件** 中该插件的页面上或使用 `paseo plugin require <id>` 将其设为[必需插件](#required-plugins)。

下面各钩子的章节说明其包装覆盖的范围。

### workspace.create.before {#workspacecreatebefore}

收到 `{ request }`，其中包含 `source`、可选的 `title`、可选的 `metadata` 和 `firstAgentContext`。可替换整个显式创建请求；抛出错误、无效返回或超时会让创建失败。已有工作区和目录查找、导入不受影响。

#### 选择工作区隔离方式 {#choose-workspace-isolation}

```ts
server.addHook("workspace.create.before", async ({ request }) => {
  if (request.source.kind !== "directory") {
    return request;
  }

  return {
    ...request,
    source: {
      kind: "worktree",
      cwd: request.source.path,
      action: "branch-off",
    },
  };
});
```

**结果**：显式的目录创建请求会变成 worktree 请求。已有的工作区以及目录查找/导入操作不受影响。

### workspace.create.after {#workspacecreateafter}

工作区记录创建且目录可用后触发，收到 `{ workspace }`。

```ts
server.addHook("workspace.create.after", async ({ workspace }) => {
  console.log(workspace);
});
```

### workspace.archive.before {#workspacearchivebefore}

报告归档工作区会销毁或中断、且恢复后无法找回的内容，例如正在运行的预览或未保存的导出。钩子收到 `{ workspace }`，返回 `{ warnings }` 或 `undefined`。

```ts
import type { PluginArchiveWarning } from "@getpaseo/plugin/server";

server.addHook("workspace.archive.before", async ({ workspace }, { signal }) => {
  const preview = await findPreview(workspace.cwd, { signal });
  if (!preview) return;
  const warning: PluginArchiveWarning = {
    code: "preview.live",
    message: `Preview ${preview.url} is live and will be shut down.`,
  };
  return { warnings: [warning] };
});
```

任何警告都会阻止归档，且不做任何更改。用户会看到原样显示的每条 `message` 和你的插件名称，再决定是否仍要归档。`code` 是你自己可选的标识，Paseo 不读取它。

- **何时运行。** 在应用、CLI、MCP、定时任务、自动归档和 SDK 发起非强制归档之前运行；客户端预览归档以先显示警告时也会运行。预览之后没有归档，被阻止的归档也一样。只有归档真正发生时才会触发 `workspace.archive.after`。
- **不要做任何更改。** 预览和真正归档的载荷相同，处理函数无法区分两者。请在 `workspace.archive.after` 中清理。
- **强制归档会跳过它。** 用户仍要归档（`force: true`）时，Paseo 不调用此钩子。
- **插件并行运行。** 每个插件有 30 秒。归档被取消或时间用完时，Paseo 会中止 `signal`。
- **失败即警告。** 抛出错误、返回无效结果或超时都会变成一条带有你插件名称的 `check_failed` 警告，归档会一直被阻止，直到用户强制归档。出错的插件可以推迟归档，但不能阻止归档。

### workspace.archive.after {#workspacearchiveafter}

归档状态保存后触发，收到 `{ workspace }`；worktree 清理可能尚未完成。

```ts
server.addHook("workspace.archive.after", async ({ workspace }) => {
  console.log(workspace);
});
```

### worktree.create.before {#worktreecreatebefore}

为新 worktree 选择路径和创建选项。通过应用、CLI、MCP 或创建 Agent 新建 worktree 时，Paseo 在 `git worktree add` 之前等待此钩子。钩子收到 `{ request }`，返回完整的替换请求，或返回 `undefined` 保持原值。抛出错误、返回无效数据或超过 30 秒会终止创建，错误包含插件和钩子名称。

```ts
import { basename, dirname, join } from "node:path";

server.addHook("worktree.create.before", async ({ request }) => ({
  ...request,
  path: join(
    dirname(request.sourceCheckout),
    `${basename(request.sourceCheckout)}.${request.branch.replaceAll("/", "-")}`,
  ),
}));
```

源检出目录为 `/home/me/src/paseo`、分支为 `feature/x` 时，目标为 `/home/me/src/paseo.feature-x`。完整插件见 [worktree-placement 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktree-placement)。

| 请求字段                                  | 含义                                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `kind`                                    | `branch-off`、`checkout-branch`、`checkout-change-request` 或 `checkout-github-pr`                                     |
| `branch`                                  | 请求的本地分支名称                                                                                                     |
| `baseRef`                                 | branch-off 的起始引用；变更请求的比较基准；`checkout-branch` 不含此字段。要从引用创建分支，返回 `kind: "branch-off"`。 |
| `slug`                                    | 规范化的 worktree 名称                                                                                                 |
| `path`                                    | 绝对目标路径，初始值为已处理现有路径后缀的默认位置                                                                     |
| `repoRoot`                                | 只读，主仓库根目录                                                                                                     |
| `sourceCheckout`                          | 只读，源检出根目录，也支持从另一个 worktree 发起创建                                                                   |
| `forge`、`changeRequestNumber`、`headRef` | 变更请求检出标识；旧版 GitHub 检出用 `githubPrNumber` 代替 `forge` 和 `changeRequestNumber`                            |
| `headRepositoryOwner`、`headRepository`   | 可选的源仓库信息；`headRepository` 仅用于变更请求检出                                                                  |
| `checkoutRefs`                            | 可选的获取源：`{ remoteName?: string, remoteRef: string }[]`                                                           |
| `pushRemoteUrl`、`trackOriginHead`        | 可选的推送目标和跟踪策略                                                                                               |

返回 `path` 后，`slug` 仅用于 branch-off 分支命名；CLI 使用路径的最后一级目录名查找 worktree。

除 `repoRoot` 和 `sourceCheckout` 外，所有字段都可以修改。返回所选 `kind` 的全部必填字段。Paseo 在钩子之后解析 Git 源计划，因此钩子可以在获取引用之前修改分支和基准，而 Git 之后仍可能选择唯一的最终分支名称。

Paseo 解析父目录中的符号链接并验证返回的路径。路径必须为绝对路径且不存在，不能是文件系统根目录、用户主目录、仓库根目录、`.git` 目录内的路径或仓库的祖先目录。目标已存在时创建失败，Paseo 不会为插件选择的路径添加后缀。插件应让 Paseo 创建目录。

顺序：`worktree.create.before` → worktree 管理器 `create`（或 `git worktree add`）→ `worktree.create.after` → 注册工作区。若要将 `git worktree add`、移除和恢复委托给 Worktrunk 等外部工具，请使用 `server.registerWorktreeManager()` 注册 [worktree 管理器](#worktree-managers)，而不是在 `worktree.create.before` 中创建目录。恢复缺失的 worktree 时使用记录的原路径，不运行创建钩子，并在对应管理器提供可选 `restore` 处理函数时委托给它。

### worktree.create.after {#worktreecreateafter}

新的 git worktree 在磁盘上创建后，Paseo 会等待此钩子，然后才注册工作区、运行 setup、打开终端或启动 Agent。收到 `{ worktree: { path, branch, sourceCheckout, untrusted } }`，分别是 worktree 绝对路径、分支名、来源 checkout 目录，以及该 worktree 是否来自不受信任的来源（例如 fork 变更请求）。此时还没有工作区 id。无需返回数据，直接写入 worktree 即可。当 `worktree.untrusted` 为 `true` 时，跳过复制密钥或运行仓库内定义的自动化逻辑。抛出错误或超过 30 秒会中止创建并删除新 worktree。

此钩子覆盖新建分支、检出分支和检出 PR。恢复缺失的已归档 worktree 使用独立路径，不触发此钩子。

```ts
import { copyFile } from "node:fs/promises";

server.addHook("worktree.create.after", async ({ worktree }) => {
  if (worktree.untrusted) return;
  await copyFile(`${worktree.sourceCheckout}/.env`, `${worktree.path}/.env`);
});
```

### terminal.create.before {#terminalcreatebefore}

Paseo 在工作区中启动终端之前等待此钩子：

- 应用中的 **新建终端** 和终端配置，以及通过 CLI、SDK 和插件创建的终端
- Agent 通过 Paseo 工具打开的终端
- 运行 `paseo.json` 脚本、服务和 worktree 终端的终端

钩子收到 `{ request }`，返回替换请求，或返回 `undefined` 保持原值。只能修改 `env` 和 `wrap`。抛出错误会拒绝创建终端，请求方收到 `Plugin <id> terminal.create.before failed: …`。

```ts
server.addHook("terminal.create.before", async ({ request }) => {
  if (!sandboxed.has(request.workspaceId)) return;
  return { ...request, wrap: ["/usr/local/bin/sandbox-run", "--profile", "terminal"] };
});
```

| 请求字段          | 含义                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId`     | 只读，终端所属的工作区                                                                                                                         |
| `cwd`             | 只读，终端的起始目录                                                                                                                           |
| `source`          | 只读。`agent`：Agent 的 Paseo 工具。`script`：`paseo.json` 脚本或服务。`worktree`：`paseo.json` worktree 终端。`client`：应用、CLI、SDK 或插件 |
| `name`            | 只读，标签页名称，没有时为 null                                                                                                                |
| `input`           | 只读。对于 `script` 和 `worktree`，是 shell 启动后 Paseo 输入的命令；其他情况为 null                                                           |
| `command`、`args` | 只读，要运行的程序及其参数。启动默认 shell 时 `command` 为 null                                                                                |
| `env`             | Paseo 添加到终端环境中的变量                                                                                                                   |
| `wrap`            | 可选的[启动包装](#launch-wraps)。Paseo 启动 `[...wrap, command, ...args]`；没有 `command` 时，把默认 shell 放在包装之后                        |

脚本、服务和 worktree 终端先启动默认 shell，再向其中输入命令，所以 shell 的包装也覆盖它们运行的命令。被包装的 shell 启动时没有 Paseo 的 shell 集成，所以被包装的 `paseo.json` 脚本不会报告其命令何时结束。daemon 重启后仍在运行的终端会被接管，不会重新创建，也不会再次触发此钩子。插件在此钩子中创建终端时，该终端同样会触发此钩子。

### command.run.before {#commandrunbefore}

Paseo 在运行每条 `paseo.json` worktree `setup` 和 `teardown` 命令之前，以及每次运行 `paseo.json` 或 daemon 配置中的 `servicePorts.portScript` 之前等待此钩子。钩子收到 `{ request }`，返回替换请求，或返回 `undefined` 保持原值。只能修改 `env` 和 `wrap`。抛出错误会拒绝该命令：setup 停止并报告插件的错误，teardown 停止并保留 worktree 目录，与命令失败时相同，服务则不会启动。

```ts
const profiles: Record<string, string> = { setup: "setup", teardown: "teardown", port: "port" };

server.addHook("command.run.before", async ({ request }) => {
  // 插件不认识的 purpose 仍在沙箱中运行。
  const profile = profiles[request.purpose] ?? "restricted";
  return { ...request, wrap: ["/usr/local/bin/sandbox-run", "--profile", profile] };
});
```

后续 Paseo 版本可能增加新的 `purpose` 值。遇到插件不认识的值时，请包装或拒绝该命令：返回 `undefined` 会让命令在没有你的包装的情况下运行。

**`port` 尚未发布。** Paseo 0.22.3 及更早版本在主机上直接运行端口脚本，不经过此钩子。发布依赖包装端口脚本的插件之前，请把 [`requirements.paseo`](#requirements) 设为增加 `port` 的版本。

| 请求字段      | 含义                                                                                                                                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId` | 只读，所属工作区；按路径归档 worktree 且没有工作区记录时为 null                                                                                                              |
| `cwd`         | 只读，命令的运行目录                                                                                                                                                         |
| `purpose`     | 只读，`setup`、`teardown` 或 `port`。`port` 表示运行 `servicePorts.portScript`                                                                                               |
| `command`     | 只读，配置中的命令：setup 和 teardown 在 macOS 和 Linux 上用 `bash -c` 运行，在 Windows 上用 PowerShell 或 `cmd.exe` 运行；`portScript` 不经过 shell 直接执行                |
| `env`         | Paseo 在 daemon 环境之上添加的变量：`PASEO_SOURCE_CHECKOUT_PATH`、`PASEO_WORKTREE_PATH`、`PASEO_BRANCH_NAME` 等，或[端口脚本的变量](/docs/worktrees#dynamic-port-allocation) |
| `wrap`        | 可选的[启动包装](#launch-wraps)。Paseo 在包装之后启动 shell：在 macOS 和 Linux 上是 `[...wrap, "bash", "-c", command]`。端口脚本以 `[...wrap, command, ...args]` 启动        |

setup 在工作区注册并发出 `workspace.create.after` 之后开始，与第一个 Agent 同时运行。setup 再次运行时，例如在 setup 被阻止的 worktree 上点击 **运行设置**，每条命令都会再次触发此钩子。teardown 在 worktree 上最后一个工作区归档时运行，在 Paseo 删除目录之前。服务启动时，端口脚本为工作区中每个尚无端口的服务各运行一次，已停止的服务再次启动时也会再次运行，早于服务的终端及其 `terminal.create.before`。

### agent.create.before {#agentcreatebefore}

收到 `{ request: { config, env?, metadata, workspaceId } }`。配置和 `metadata` 的修改会保存，即使插件以后被停用或移除；`env` 只用于首次启动，不会保存。不能修改 `config.cwd` 和 `workspaceId`。抛出错误、无效返回或超时会让创建失败。

`workspaceId` 是创建 Agent 的工作区，没有时为 null。请用它而不是 `config.cwd` 来确定工作区：多个工作区可以共用一个目录，Agent 也可能在一个工作区中创建，而目录位于另一个工作区内。

**`agent.create.before.config`** 使用 `AgentSessionConfig`：

| 字段                         | 约束                                                     |
| ---------------------------- | -------------------------------------------------------- |
| `provider`, `model`          | 独立的字段；修改 Provider 可能需要同时修改模型/模式/选项 |
| `modeId`, `thinkingOptionId` | 特定于 Provider 的选择                                   |
| `title`, `systemPrompt`      | Agent 配置                                               |
| `providerOptions`            | Provider 选项，包括速度和自动批准的选择                  |
| `mcpServers`, `toolPolicy`   | MCP 配置和[工具策略](/docs/reference/sdk#tool-policy)    |
| `cwd`                        | 不能修改                                                 |

#### 修改已保存的配置 {#change-saved-configuration}

在 `contribute(server)` 中添加这个回调，为新的 Codex Agent 设置已保存的选项：

```ts
server.addHook("agent.create.before", async ({ request }) => {
  if (request.config.provider !== "codex") {
    return request;
  }

  return {
    ...request,
    config: {
      ...request.config,
      providerOptions: {
        ...request.config.providerOptions,
        sandbox_mode: "workspace-write",
        approval_policy: "on-request",
      },
    },
  };
});
```

| 输入                                        | 结果                |
| ------------------------------------------- | ------------------- |
| `providerOptions.sandbox_mode: "read-only"` | `"workspace-write"` |
| `providerOptions.web_search: "disabled"`    | 由展开运算保留      |

所选的 Provider 会校验 `providerOptions`。显式的 Codex 沙盒和批准选项会覆盖它的模式预设。

### agent.create.after {#agentcreateafter}

常规创建完成后触发，收到 `{ agent }`；导入和恢复不会触发。

```ts
server.addHook("agent.create.after", async ({ agent }) => {
  console.log(agent);
});
```

### agent.open.before {#agentopenbefore}

收到 `{ request }`，只能修改 `env`、`appendSystemPrompt`、`tools`、`mcpServers` 和 `wrap`，修改只用于此次启动。其他字段只读。抛出错误、无效返回或超时会让打开操作失败。

不要 await 对正在打开的 Agent 的写入，例如 `setMetadata`。该写入要等打开完成，而打开在等你的钩子，结果钩子超时，打开失败。启动写入但不要 await，它会在打开完成后立即执行：

```ts
server.addHook("agent.open.before", async ({ request }, { paseo }) => {
  void paseo.agents
    .ref(request.agentId)
    .setMetadata({ "my.plugin": { openedBy: "hook" } })
    .catch((error) => console.error(error));
});
```

**`agent.open.before` 请求示例：**

```json
{
  "agentId": "agent-123",
  "workspaceId": "workspace-456",
  "provider": "codex",
  "cwd": "/projects/shop",
  "title": "Workspace notes",
  "background": false,
  "labels": { "notes/enabled": "true" },
  "metadata": { "linear.issue": { "id": "ENG-123" } },
  "capabilities": {
    "tools": true,
    "disabledTools": [],
    "appendSystemPrompt": true,
    "mcpServers": true
  },
  "tools": [],
  "mcpServers": {},
  "reason": "resume",
  "purpose": "interactive",
  "env": { "COMPANY_ENV": "development" }
}
```

| 字段           | 取值                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId`  | 字符串或 `null`                                                                                                                                                                                                                                                                                                                                                                                    |
| `title`        | 只读字符串或 `null`；创建时使用创建请求的标题，恢复时使用已保存的标题。                                                                                                                                                                                                                                                                                                                            |
| `background`   | 只读；[后台 Agent](#background-agents) 为 `true`。在创建时确定。                                                                                                                                                                                                                                                                                                                                   |
| `labels`       | 只读的字符串映射；创建时使用创建请求的标签，恢复时使用已保存的标签。                                                                                                                                                                                                                                                                                                                               |
| `metadata`     | 只读的 JSON 映射；Agent 上已保存的[元数据](#metadata)。                                                                                                                                                                                                                                                                                                                                            |
| `capabilities` | 只读的 `PluginSessionOpenCapabilities`（`tools`、`disabledTools`、`appendSystemPrompt`、`mcpServers`）。返回值省略时保持不变。当 `purpose` 为 `"history"` 时，`tools`、`appendSystemPrompt` 和 `mcpServers` 均为 `false`；对于 ACP Provider，HTTP MCP 支持会在 Agent 连接后才最终确定；对于插件 Provider，`appendSystemPrompt` 表示 Paseo 会传入 `config.systemPrompt`，但是否应用由插件自行决定。 |
| `tools`        | 可编辑的 `AgentToolDefinition[]`，仅包含此插件的工具。参阅[为 Agent 附加工具](#attach-tools-to-agents)。                                                                                                                                                                                                                                                                                           |
| `mcpServers`   | 可编辑的服务器映射，仅用于启动且仅包含本插件的条目。参阅[注入 MCP 服务器](#inject-mcp-servers)。                                                                                                                                                                                                                                                                                                   |
| `reason`       | `create`、`resume`、`refresh`、`import`                                                                                                                                                                                                                                                                                                                                                            |
| `purpose`      | `interactive`、`history`                                                                                                                                                                                                                                                                                                                                                                           |
| `env`          | 启动覆盖映射；不包括 daemon 继承的环境变量。替换整个映射即可添加、替换或移除覆盖项。                                                                                                                                                                                                                                                                                                               |
| `wrap`         | 可选的[启动包装](#launch-wraps)，用它启动 harness。参阅[通过启动包装运行 harness](#run-the-harness-behind-a-launch-wrap)。                                                                                                                                                                                                                                                                         |

#### 通过启动包装运行 harness {#run-the-harness-behind-a-launch-wrap}

返回[启动包装](#launch-wraps)，让 Provider 的 harness 以 `[...wrap, command, ...args]` 启动：

```ts
server.addHook("agent.open.before", async ({ request }) => ({
  ...request,
  wrap: ["/usr/local/bin/sandbox-run", "--profile", "agent"],
}));
```

- Provider 快照条目中 `launchWrap: true` 的 Provider 会应用包装。所有内置 Provider 和所有自定义 ACP Provider 都支持。插件 Provider 声明支持后也会应用包装，例如 Muse Code 和 Antigravity 等 ACP 插件 Provider。在 `agent.create.before` 中用 `paseo.providers.snapshot()` 读取该字段，并在那里选择 Provider。为其他 Provider 返回包装会让打开失败，包装绝不会被丢弃。
- 读取历史的打开也保留包装。
- 带包装的 OpenCode 会话会获得自己的 OpenCode 服务器，该服务器在包装之后启动。配置为使用现有服务器的 OpenCode Provider 无法启动服务器，因此带包装的打开会失败。
- harness 不一定在 Agent 的目录中启动。Codex 在 daemon 的目录中启动它，OpenCode 在 Paseo 主目录下的 `opencode-home` 目录中启动其服务器。两者都通过各自的协议发送会话目录。如果启动器需要该目录，把 `request.cwd` 放进包装的参数中。
- 在包装内保持系统临时目录可见。Paseo 在启动 Pi 之前把 Pi 扩展写入该目录，Claude Code 也把工具输出写入该目录。如果启动器用一个空的私有目录遮住它，这些会话就会失败。
- 包装覆盖 Paseo 为会话启动的进程：harness、Paseo 为 Agent 托管的 stdio MCP 服务器，以及 ACP Agent 请求 Paseo 运行的终端。Paseo 的主机终端工具、Provider 可用性和目录探测以及草稿发现都在包装之外运行。

#### 在每次打开会话时追加指令 {#append-instructions-on-every-session-opening}

```ts
server.addHook("agent.open.before", async ({ request }) => ({
  ...request,
  appendSystemPrompt: [...(request.appendSystemPrompt ?? []), "Follow the team engineering guide."],
}));
```

插件指令按插件顺序追加在已保存的 Agent 提示词和 daemon 指令之后。指令不会保存到 Agent 配置中，读取历史时也会忽略这些指令。插件数据更改后，重新加载插件以在下次重新打开会话时应用新指令。正在运行的轮次会继续。移除指令不会删除对话历史。内部 Agent 也会收到这些指令。ACP 适配器不会向 Provider 发送系统指令。插件 Provider 会收到组合后的提示词，但需要自行应用。

更新 Codex 指令需要 Codex 0.121.0 或更新版本，且 app server 报告的版本必须可识别。版本显示为 `0.0.0` 的源码构建需要换用带版本号的构建。Paseo 会向现有会话添加当前指令快照；之前的快照仍保留在对话中。更新期间发生崩溃或回退会话时，快照可能重复。

#### 在每次打开会话时注入环境变量 {#inject-environment-variables-on-every-session-opening}

```ts
server.addHook("agent.open.before", async ({ request }) => {
  return {
    ...request,
    env: {
      ...request.env,
      COMPANY_ENV: "development",
    },
  };
});
```

会话打开时的环境变量覆盖项会在每次打开时重新计算。`agent.create.before.env` 只作用于首次启动，不会写入 Agent 的已保存配置。

#### 注入 MCP 服务器 {#inject-mcp-servers}

需要将服务器保存为 Agent 配置的一部分时，使用 `agent.create.before.config.mcpServers`。
插件拥有的服务器使用下面的回调，在 `contribute(server)` 中添加，并把占位 URL 替换为你的 MCP 端点：

```ts
server.addHook("agent.open.before", async ({ request }) => {
  if (request.provider !== "codex" || request.background) return;

  return {
    ...request,
    mcpServers: {
      ...request.mcpServers,
      company: { type: "http", url: "https://tools.example.com/mcp" },
    },
  };
});
```

`request.mcpServers` 使用与 `AgentSessionConfig.mcpServers` 相同的服务器配置。
每个插件的映射从空开始，只在该插件自己的回调之间累积，不包含 Agent 已保存的服务器或其他插件的服务器。
替换映射即可添加、替换或移除本插件的条目；返回 `undefined` 会保持不变。
Paseo 按插件 ID 顺序合并各插件的最终映射。

名称与已保存的服务器、Paseo 内部的 `paseo` 服务器或其他插件的服务器冲突时，会话打开失败，错误会指出服务器名称及双方来源。
不支持 MCP 的 Provider 会报 `does not support MCP servers` 错误，并指出插件名称。
`purpose: "history"` 的会话打开会忽略这些服务器。安装、停用和重新加载插件后，现有 Agent
通过[会话重新打开行为](#attach-tools-to-agents)获取变化。

#### 为 Agent 附加工具 {#attach-tools-to-agents}

在 `index.server.ts` 中定义工具，并在 `server.addHook("agent.open.before", async handler)` 中附加它。
此示例只向带有 `notes/enabled: "true"` 标签的 Agent 提供 `append_workspace_note`：

```ts
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";

const appendWorkspaceNote = defineAgentTool({
  name: "append_workspace_note",
  description: "Append a note to AGENT_NOTES.md in this agent's working directory.",
  input: z.object({ note: z.string().min(1).describe("Note to append") }),
  async execute({ note }, { agent, signal }) {
    const notePath = path.join(agent.cwd, "AGENT_NOTES.md");
    await writeFile(notePath, `${note}\n`, { encoding: "utf8", flag: "a", signal });
    return {
      text: `Saved note to ${notePath}`,
      structuredContent: { path: notePath },
    };
  },
});

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.labels["notes/enabled"] !== "true") return;
    return { ...request, tools: [...request.tools, appendWorkspaceNote] };
  });
  return () => {};
}
```

通过 SDK 创建 Agent 时设置标签：

```ts
const agent = await paseo.agents.create({
  config: { provider: "codex/gpt-5.4" },
  cwd: "/projects/shop",
  labels: { "notes/enabled": "true" },
});
```

使用会话打开请求中的字段选择 Agent：

| 选择依据   | 回调中的条件                                 |
| ---------- | -------------------------------------------- |
| 标签       | `request.labels["notes/enabled"] === "true"` |
| Provider   | `request.provider === "codex"`               |
| 工作区     | `request.workspaceId === "workspace-456"`    |
| 单个 Agent | `request.agentId === chosenAgentId`          |
| 后台 Agent | `request.background`                         |

每个插件的 `request.tools` 都从空数组开始。同一插件中的后续回调会看到前面回调返回的工具；
替换数组即可添加或移除工具。返回 `undefined` 会保留请求。`purpose: "history"` 时会忽略工具。

从 `@getpaseo/plugin/server` 导入 `defineAgentTool`、`AgentToolDefinition`、`AgentToolContext`
和 `AgentToolResult`。辅助函数会根据 Zod schema 推断验证后的输入类型：

```ts
declare function defineAgentTool<Input extends z.ZodType>(tool: {
  name: string;
  title?: string;
  description: string;
  input: Input;
  execute(
    input: z.output<Input>,
    context: AgentToolContext,
  ): AgentToolResult | Promise<AgentToolResult>;
}): AgentToolDefinition;

interface AgentToolResult {
  text?: string;
  structuredContent?: unknown;
  isError?: boolean;
}
```

| 执行 context    | 值                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------- |
| `agent`         | 发起调用的 Agent，以 `PluginHookAgent` 表示，包括 `id`、`workspaceId`、`provider`、`cwd` 和 `title` |
| `paseo`         | 已连接到此 daemon 的 SDK                                                                            |
| `notifications` | `PluginNotifications` 句柄（`notifications.send(...)`），用于向用户发送通知                         |
| `signal`        | 此次工具调用的中止信号；请把它传给文件操作或外部请求                                                |

`execute` 在插件进程中运行。闭包和原始 Zod schema 保留在该进程中；只有工具元数据和调用的
输入、结果会跨进程传递。Paseo 在调用 `execute` 前验证输入。无效输入会将 schema 问题返回给
Agent。抛出的错误会转换为 `{ isError: true, text: message }`，插件继续运行。取消调用或关闭
其传输连接会中止 `signal` 并丢弃结果。工具调用最长运行 10 分钟，与钩子的 30 秒超时分开。
关闭或重新打开 Agent 会话会移除旧定义。

在 `text` 中返回模型可见的文本。`structuredContent` 必须可序列化为 JSON；省略 `text` 时，
Paseo 会将该值格式化为供模型读取的文本。设置 `isError: true` 可报告工具错误。

Paseo 通过 Agent 工具传输提供附加的工具，按 Provider 的支持情况使用 MCP 或原生注册。
同一份定义和回调适用于这两种方式。附加的工具遵循[与 Paseo 工具相同的限制](/docs/mcp#limit-paseo-tools-by-provider)。
只有该 Agent 能看到这些工具。

名称必须匹配 `/^[a-z][a-z0-9_]*$/`，且不超过 64 个字符。如果名称与同一 Agent 的 Paseo
工具或另一插件的工具冲突，会话打开会失败，并指出双方。一个插件内的重复名称也会导致
会话打开失败。回调未选中的 Agent 不受影响。

| 变更                                                  | Agent 何时收到变更                                                                                                                                                                                                                                                    |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 启动、停止或重新加载声明了 `agent.open.before` 的插件 | 已打开的会话会标记为过期。每个会话在下一次空闲提示词前重新打开；正在运行的轮次会继续，不会被中断；Provider 子 Agent、后台 shell 和 monitor 会先运行结束。如果 Provider 无法确认可以安全停止运行时，本次提示词会继续使用现有会话。重新打开后的下一条提示词复用该会话。 |
| 修改回调选择的 Agent                                  | 编辑此示例后运行 `paseo plugin reload agent-tools`，然后在 Agent 空闲时发送提示词。                                                                                                                                                                                   |
| 立即应用                                              | 调用 `await paseo.agents.ref(id).reload({ requestId: "reload-notes" })`。`requestId` 可选。这会重新打开 Provider 会话，以 `reason: "refresh"` 再次运行钩子，并中断正在运行的轮次。                                                                                    |
| 读取当前快照                                          | 调用 `await paseo.agents.ref(id).refresh()`。这只读取状态，不会重新打开会话。                                                                                                                                                                                         |

如果自动重新打开失败，触发它的提示词会返回该错误。参阅
[完整 agent-tools 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-tools)。

### agent.close.after {#agentcloseafter}

运行中的 Agent 实例关闭后触发，收到 `{ agent }`。

```ts
server.addHook("agent.close.after", async ({ agent }) => {
  console.log(agent);
});
```

### agent.archive.after {#agentarchiveafter}

归档状态保存后触发，收到 `{ agent, archivedAt }`；运行时清理可能尚未完成。

```ts
server.addHook("agent.archive.after", async ({ agent, archivedAt }) => {
  console.log(agent, archivedAt);
});
```

### agent.message.before {#agentmessagebefore}

在 Paseo 发送提示或将其排队之前拒绝它。收到 `{ request }`：

```ts
interface PluginAgentMessageBeforeRequest {
  readonly agent: {
    readonly id: string;
    readonly workspaceId: string | null;
    readonly provider: string;
    readonly cwd: string;
    readonly title: string | null;
  };
  readonly text: string;
  readonly source: "user" | "agent" | "queue";
  readonly activeTurnBehavior?: string;
  readonly messageId?: string;
}
```

代表某个 Agent 发送的提示，`source` 为 `"agent"`；用户以 `queue` 活动轮次行为发送的提示为 `"queue"`，无论当时是否有轮次在运行；其他情况为 `"user"`。`text` 不包含图片和附件。对于新 Agent 的初始提示，钩子在 Agent 存在之前运行。

返回 `PluginAccessPolicyDecision`：`{ type: "allow" }`、`{ type: "deny", message? }` 或 `undefined`。`deny` 会拒绝该提示，发送方收到你的 `message`（未提供时为 `Message blocked by policy`）。发送方不能依赖 `policy_denied` 错误码：向已有 Agent 发送被拒绝时只返回这条消息。失败时遵循[决策钩子](#decision-hooks)规则。

```ts
server.addHook("agent.message.before", async ({ request }) => {
  if (request.text.includes("PRIVATE KEY")) {
    return { type: "deny", message: "Remove the private key from the prompt." };
  }
});
```

此钩子覆盖通过 daemon API 发送的提示，应用、CLI 和 SDK 都使用该 API。以下情况**不会**运行此钩子：Agent 用 Paseo 工具向同一主机上的 Agent 发送提示、定时任务运行，以及语音输入。

### agent.turn.before {#agentturnbefore}

实时轮次开始后触发，收到 `{ agent, turnId }`。历史重放不会触发。

```ts
server.addHook("agent.turn.before", async ({ agent, turnId }) => {
  console.log(agent, turnId);
});
```

### agent.turn.after {#agentturnafter}

实时轮次完成、失败或取消后触发，收到 `{ agent, turnId, outcome }`。`outcome.kind` 为 `completed`、`failed` 或 `canceled`。载荷不含历史。下面的示例用 `refetch({ direction: "tail", limit: 1, wholeTurns: true })` 读取最近的输出。每页时间线都有大小上限（最多 200 条记录和 512 KiB），因此超长轮次可能跨页；如果需要完整的一轮，请遍历 `agent.timeline.pages({ wholeTurns: true })`，或用每页的 `startCursor` 继续请求 `before` 页，直到读到本轮开头或历史记录末尾。只保留 `turnId` 等于 `event.turnId` 的条目：如果在读取前已有新一轮开始（例如另一个插件发送的后续消息），最近一轮就不再是本轮。此时过滤后的列表为空；`event.turnId` 为 `null` 时也为空。基于旧版 SDK 构建、仍读取 `event.timeline` 的插件只会拿到空数组。

#### 在轮次结束时发送后续消息 {#send-a-follow-up-when-a-turn-ends}

把 [server/inspect.ts](https://github.com/getpaseo/paseo/blob/main/plugin-examples/lifecycle-actions/server/inspect.ts) 复制到你的插件中。该辅助文件从 `@getpaseo/protocol/agent-types` 导入类型；请把与 daemon 版本相同的 `@getpaseo/protocol` 加入开发依赖，并在加载插件之前安装它们。`latestOutputText` 会拼接最近一条用户消息之后的文本片段。

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { latestOutputText } from "./server/inspect";

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.turn.after", async (event, context) => {
    if (event.outcome.kind === "canceled") {
      return;
    }

    const agent = context.paseo.agents.ref(event.agent.id);
    const page = await agent.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const turn = page.entries.filter((entry) => entry.turnId === event.turnId);
    const text = latestOutputText(turn.map(({ item }) => item));
    if (/out of credits/i.test(text)) {
      await agent.send("Try again.");
    }
  });

  return () => {};
}
```

```text
Turn ends: "out of credits"
  → plugin sends "Try again."
  → a new turn starts
```

这会用现有的 SDK 发送一条新消息。持续匹配会不断发送后续消息；需要时请在插件中添加次数限制或延迟。附件和工具的效果不会被重放。

### agent.permission.before {#agentpermissionbefore}

Agent 请求权限或提出问题时触发。Paseo 会等此钩子结束，然后才向用户显示请求。收到 `{ agent, request }`；`request` 为 `AgentPermissionRequest`。返回 `PluginAgentPermissionDecision`：

Agent 的[工具策略](/docs/reference/sdk#tool-policy)最先作答。被它批准或拒绝的请求不会到达此钩子，因此即使是必需插件也无法拦截预先批准的工具。

```ts
type PluginAgentPermissionDecision =
  | { readonly type: "passthrough" }
  | { readonly type: "allow" }
  | { readonly type: "deny"; readonly message?: string }
  | void;
```

| 决策                         | 结果                                      |
| ---------------------------- | ----------------------------------------- |
| `allow`                      | Paseo 批准请求，不向用户显示              |
| `deny`                       | Paseo 以 `message` 拒绝请求，不向用户显示 |
| `passthrough` 或 `undefined` | 请求保持待处理，留给用户                  |

处理函数意见不一致时，`deny` 优先于 `allow`，`allow` 优先于 `passthrough` 和 `undefined`。失败时遵循[决策钩子](#decision-hooks)规则。如果 Provider 拒绝接受该回应，请求保持待处理，留给用户。

插件注册此钩子后，Agent 的父级要等一小段宽限期（约 20 秒）后才会收到待处理请求的通知。返回 `passthrough` 并在此时间内回应请求的插件，可以避免父级收到过时通知。

#### 回应权限请求 {#answer-a-permission-request}

使用同一个[辅助文件](https://github.com/getpaseo/paseo/blob/main/plugin-examples/lifecycle-actions/server/inspect.ts)中的 `shellCommand`：

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { shellCommand } from "./server/inspect";

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.permission.before", async ({ request }) => {
    const command = shellCommand(request);
    if (command === null) {
      return;
    }

    if (/\brm\s+-rf\b/.test(command)) {
      return { type: "deny", message: "Recursive deletion is blocked." };
    }

    if (command.trim() === "git status") {
      return { type: "allow" };
    }
  });

  return () => {};
}
```

| 请求           | 结果                 |
| -------------- | -------------------- |
| `rm -rf build` | 拒绝                 |
| `git status`   | 批准                 |
| 其他命令或请求 | 保持待处理，留给用户 |

这个正则表达式只是一个示例策略，而不是 shell 解析器。权限请求也可能是问题、计划和模式变更；请求权限不会结束当前轮次。

如果要稍后回应（例如等外部审批通过后），请返回 `passthrough`，并在钩子返回之后调用 `context.paseo.agents.ref(agent.id).respondToPermission(...)`。不要在钩子内部调用它：钩子返回之前请求尚未进入待处理状态，因此用户仍可能收到一个你已经回应过的请求的通知。

### agent.permission.after {#agentpermissionafter}

待处理请求得到回应或清除后触发，收到 `{ agent, requestId, resolution }`；`resolution` 为 `AgentPermissionResponse`。如果 `agent.permission.before` 通过返回 `allow` 或 `deny` 回应了请求，则不会触发此钩子。

```ts
server.addHook("agent.permission.after", async ({ agent, requestId, resolution }) => {
  console.log(agent, requestId, resolution);
});
```

### access.admit.before {#accessadmitbefore}

客户端通过认证之后、获得访问权限之前运行，包括重新连接和 HTTP 请求。对于通过仅所有者可打开的 daemon 本地套接字建立的连接，以及插件自己的 SDK 会话，不会运行。

收到 `{ request }`，其中包含 `authMethod`、`transport`、`sessionId?`、`credentialId`、`resumed`、`permissions`、`scope?`、`expiresAt?` 和 `sessionMetadata?`。返回 `PluginAccessAdmitDecision`：

| 决策                                                                    | 结果                           |
| ----------------------------------------------------------------------- | ------------------------------ |
| `{ type: "allow", permissions?, scope?, expiresAt?, sessionMetadata? }` | 按这些限制接纳客户端           |
| `{ type: "deny", reason?, message?, action? }`                          | 拒绝客户端；后续的钩子不再运行 |
| `undefined`                                                             | 不改变                         |

- 插件按插件 ID 顺序逐个运行，每个插件看到的是经前面插件收窄后的请求。
- `permissions` 和 `scope` 只能收窄会话的访问范围。
- `expiresAt` 为 ISO 8601 时间戳，取最早的值。
- `sessionMetadata` 做浅合并。
- `action` 为 `{ type: "open_url", url, label? }`。除非 URL 是 `http:` 或 `https:`，否则 Paseo 会丢弃它。
- `reason` 最多 64 个字符。

失败时遵循[决策钩子](#decision-hooks)规则。

### access.policy.before {#accesspolicybefore}

在 daemon 应用客户端对访问策略或 daemon 密码的修改之前运行。收到 `{ request }`：

- `{ kind: "policy", previousMode, mode, previousRelayRequiresAuth, relayRequiresAuth }`
- `{ kind: "password", action: "set" | "clear" }`

返回 `PluginAccessPolicyDecision`：`{ type: "allow" }`、`{ type: "deny", message? }` 或 `undefined`。`deny` 阻止这次修改。失败时遵循[决策钩子](#decision-hooks)规则。

### access.invitation.before {#accessinvitationbefore}

在 daemon 创建或兑换访问邀请之前运行。收到 `{ request }`：

- `{ kind: "create", targetKind, targetAccountId?, targetLabel?, targetPermissions?, expiresInMs? }`
- `{ kind: "redeem", targetKind, targetAccountId }`

`targetKind` 为 `"existing_account"` 或 `"new_account"`。返回值与上面的 `PluginAccessPolicyDecision` 相同。`deny` 阻止该操作，被拒绝的兑换不会消耗邀请。失败时遵循[决策钩子](#decision-hooks)规则。

### 后台 Agent {#background-agents}

Agent 钩子不包括 daemon 的私有临时辅助 Agent。后台 Agent 和后台工作区中的 Agent 使用相同钩子。

[后台 Agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent) 是不出现在标签页、列表和提醒中的辅助 Agent。对后台 Agent，每个钩子的 `agent.background` 以及 `agent.open.before` 请求的 `background` 都为 `true`，无需额外查询即可跳过它：

```ts
server.addHook("agent.turn.after", async ({ agent }) => {
  if (agent.background) return; // A helper reports to the agent that created it.
  await notifyTeam(agent);
});
```

`background` 在创建 Agent 时确定，钩子无法修改。在后台工作区中创建但没有传 `background: true` 的 Agent 读取到 `false`。早于 0.16.0 的主机不发送该字段，读取结果为 `undefined`。

### 顺序与返回值 {#ordering-and-returned-values}

```text
Creation request
  → agent.create.before hooks (plugin-ID order; registration order within each plugin)
  → resolve defaults and validate provider configuration
  → derive launch configuration with Paseo runtime tools and daemon prompt
  → agent.open.before hooks (same ordering; env and plugin-local tools and MCP servers)
  → set PASEO_AGENT_ID, PASEO_AGENT_CWD, and PASEO_WORKSPACE_ID when the agent has a workspace
  → open provider session and save agent configuration
```

| 回调返回                                                | 下一个回调收到                    |
| ------------------------------------------------------- | --------------------------------- |
| `{ ...request, env: { ...request.env, REGION: "eu" } }` | 之前的请求，添加或替换了 `REGION` |
| `{ ...request, env: { REGION: "eu" } }`                 | 之前的请求，整个覆盖映射被替换    |
| `undefined`                                             | 未改变的请求                      |
| 抛出错误或返回无效数据                                  | 操作失败；后面的回调不会运行      |

没有自动的深度合并。`env` 在插件之间累积；`tools` 和 `mcpServers` 只在同一插件的回调之间累积。
返回替换的映射或数组会替换该范围内之前的值。

### context 与清理 {#context-and-cleanup}

| 契约                       | 行为                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `context.paseo`            | 已连接到此 daemon 的现有 SDK                                                                             |
| `context.signal`           | 在调用超时或插件停止时中止；请把它传给外部请求                                                           |
| 输入数据                   | 分离的快照；通过返回的请求或 SDK 命令改变状态                                                            |
| 注册结果                   | 幂等的移除函数，例如 `const remove = server.addHook(...); remove();`                                     |
| 重新加载、停用、移除、关闭 | 移除剩余的注册                                                                                           |
| 未知的钩子名称             | 注册失败                                                                                                 |
| 钩子超时                   | 30 秒；会中止 signal。事件处理函数会记录一条错误；各等待型钩子的行为见[命名与等待](#naming-and-timing)。 |
| 事件处理函数出错           | 记录在插件名下；原操作继续进行                                                                           |
| 事件投递                   | 实时、尽力而为；没有重放、持久化或自动重试                                                               |
| 事件并发                   | 不同的事件可能重叠；不保证回调完成的顺序                                                                 |

### 完整示例 {#complete-examples}

| 插件                                                                                                   | 包含                                                                                                               |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| [lifecycle-logger](https://github.com/getpaseo/paseo/tree/main/plugin-examples/lifecycle-logger)       | Agent、工作区、worktree、终端和命令钩子；隐去环境变量值的 JSON 日志                                                |
| [lifecycle-actions](https://github.com/getpaseo/paseo/tree/main/plugin-examples/lifecycle-actions)     | 后续消息、权限（在钩子内部回应；请改为[返回决策](#agentpermissionbefore)）、环境变量、切换 Provider、选择 worktree |
| [agent-configuration](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-configuration) | MCP 注入以及 Codex 沙盒/批准选项                                                                                   |
| [agent-tools](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-tools)                 | 按标签选择 Agent，并在插件进程中执行文件操作的工具                                                                 |
| [worktrunk](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktrunk)                     | worktree 管理器（`create`、`remove`、`restore`）与 Agent 活动标记                                                  |

用 `paseo plugin logs lifecycle-logger` 或主机的 `daemon.log` 读取 logger 的输出。

### 已重命名的钩子 {#renamed-hooks}

旧注册方法已弃用，会在 2027-04-30 之后移除。现有插件继续按原来的方式运行。同一插件中混合使用新旧注册方法时，处理函数按注册顺序运行。`addHook` 只接受新名称。

| 旧注册方式                                         | 新注册方式                                                |
| -------------------------------------------------- | --------------------------------------------------------- |
| `server.before("workspace.create", handler)`       | `server.addHook("workspace.create.before", asyncHandler)` |
| `server.on("workspace.created", handler)`          | `server.addHook("workspace.create.after", asyncHandler)`  |
| `server.on("workspace.archived", handler)`         | `server.addHook("workspace.archive.after", asyncHandler)` |
| `server.before("agent.create", handler)`           | `server.addHook("agent.create.before", asyncHandler)`     |
| `server.on("agent.created", handler)`              | `server.addHook("agent.create.after", asyncHandler)`      |
| `server.before("agent.session_open", handler)`     | `server.addHook("agent.open.before", asyncHandler)`       |
| `server.on("agent.closed", handler)`               | `server.addHook("agent.close.after", asyncHandler)`       |
| `server.on("agent.archived", handler)`             | `server.addHook("agent.archive.after", asyncHandler)`     |
| `server.on("agent.turn_started", handler)`         | `server.addHook("agent.turn.before", asyncHandler)`       |
| `server.on("agent.turn_ended", handler)`           | `server.addHook("agent.turn.after", asyncHandler)`        |
| `server.on("agent.permission_requested", handler)` | `server.addHook("agent.permission.before", asyncHandler)` |
| `server.on("agent.permission_resolved", handler)`  | `server.addHook("agent.permission.after", asyncHandler)`  |

## 侧边栏视图 {#sidebar-views}

`addSidebarView({ id, title, description?, Component })` 注册可替换侧边栏内容区域的视图，并返回清理函数。用户在设置的侧边栏页面中选择视图；注册不会激活它。视图属性、基于引用的查询与操作、设备状态和主题令牌见[构建侧边栏视图](/docs/plugins/sidebar-views)。

`client.sidebarView`（`PluginSidebarViewController`）允许插件检查并切换自己已注册的侧边栏视图以及 `"default"`：

- `isActive(viewId)`：当该视图（或 `"default"`）当前处于激活状态时返回 `true`；不属于当前插件安装的视图 ID 始终返回 `false`。
- `select(viewId)`：切换到当前插件已注册的 `viewId`（或 `"default"`）。传入未归属当前插件的视图 ID 会拒绝并保持当前视图不变。
- `selectDefault()`：恢复为 `"default"`。
- `toggle(viewId)`：若 `viewId` 未激活则激活它，若已激活则切回 `"default"`。
- `subscribe(listener)`：在激活的侧边栏视图选择变化时通知回调并返回清理函数；插件停止时 Paseo 也会自动清理订阅。

```ts
const stop = client.addSidebarView({
  id: "agents",
  title: "Agents",
  Component: AgentsView,
});

const unsub = client.sidebarView.subscribe(() => {
  if (client.sidebarView.isActive("agents")) {
    // 响应视图激活。
  }
});

await client.sidebarView.toggle("agents");
```

## 界面和侧边栏项 {#screens-and-sidebar-items}

界面是一整页的插件 UI。侧边栏项是 Paseo 在侧边栏顶部或底部渲染的组件；按下它时做什么由它决定。先注册界面，再注册一个打开它的项：

`client/main.tsx`：

```tsx
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";

export function Main({ theme, host, layout }: PluginScreenProps) {
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
      },
      title: { color: theme.colors.foreground },
      detail: { color: theme.colors.foregroundMuted },
    }),
    [theme, layout.compact],
  );
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>{host.label}</Text>
      <Text style={styles.detail}>{layout.platform}</Text>
    </View>
  );
}
```

`index.client.tsx`：

```tsx
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Main } from "./client/main";

function MainItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Blocks"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "My plugin", Component: Main });
  client.addSidebarHeaderItem({ id: "main", title: "My plugin", Component: MainItem });
  return () => {};
}
```

`PluginScreenProps` 包含：

| 字段         | 含义                                                                                                                                                                                                                                                                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `theme`      | 当前 Paseo 主题的带类型 `PluginTheme` 颜色和字体大小令牌。                                                                                                                                                                                                                             |
| `host`       | 所选主机的 `id` 和显示用的 `label`。                                                                                                                                                                                                                                                   |
| `layout`     | `compact` 以及 `ios`、`android` 或 `web` 平台。                                                                                                                                                                                                                                        |
| `params`     | 打开界面时传入的参数，键和值都是字符串。没有参数时为 `{}`。                                                                                                                                                                                                                            |
| `openScreen` | 在该界面所属主机上打开此插件的某个界面：`{ screenId, params? }`。未知的界面 ID 会抛出错误。需要高于 0.19.1 的 Paseo 应用；请在 [`requirements.app`](#requirements) 中声明应用版本要求，或在旧版应用上先检查 `typeof openScreen === "function"`。                                       |
| `navigation` | 可选的客户端导航。`openAgent({ agentId, serverId? })` 和 `openWorkspace({ workspaceId, serverId? })` 在 `serverId` 上打开目标，省略时在所选主机上打开。`openBrowser({ url, workspaceId, serverId? })` 仅在 Electron 上可用；见[链接和浏览器](#external-links-and-workspace-browsers)。 |

路由、标题栏、关闭操作、主机选择器、错误边界和 query client 由 Paseo 负责。界面主体由插件负责。

`addScreen({ id, title, Component })` 注册一个界面。`title` 是界面标题栏的[显示文本](#runtime-translations)，也可以是接收界面参数并返回显示文本的函数。参数或语言变化时，该函数会再次运行。无效标题和空字符串标题会被拒绝。如果标题函数抛出错误或解析为空字符串，会改为显示界面 ID；界面仍然会渲染。

`openScreen({ screenId, params })` 以参数打开一个界面，例如机器人界面要显示的那个机器人。参数保存在界面 URL 的查询字符串中，因此重新加载、前进后退以及指向该界面的链接都会保留它们。任何字符串键都可以；值必须是字符串，其他类型会抛出错误。用其他参数打开同一个界面会显示新的参数。

### 侧边栏项 {#sidebar-items}

`addSidebarHeaderItem` 在侧边栏顶部的列表中添加一行。`addSidebarFooterItem` 在底部添加一行，位于 **添加 project** 和底部图标行之间。`addSidebarFooterIcon` 向该图标行添加一个紧凑的图标操作。三者都接受 `{ id, title, Component }` 并返回一个清理函数。`title` 是该项在 **设置 → 侧边栏** 中的标签（用户在那里重新排序和隐藏各项）。

使用来自 `@getpaseo/plugin/client/ui` 的 `SidebarFooterIcon` 渲染底部图标。每个 `addSidebarFooterIcon` 注册项应只渲染单个 `SidebarFooterIcon`（或 `null`），以对应底栏中的单个图标位；返回 `null` 仍会保留该槽位（以及溢出菜单中的对应占位），不再需要时请调用注册返回的清理函数释放槽位。传入任意一种[图标](#icons)形式的 `icon`、回调 `onPress`，以及可选的 `label`（覆盖提示框、无障碍标签和菜单标签；默认使用本地化后的 `title`）、`active` 和 `badge: { text, tone?, accessibilityLabel? }`（`tone` 为 `"default" | "accent" | "warning" | "danger"`，默认 `"accent"`；`accessibilityLabel` 默认使用 `text`）。在手机上该操作出现在侧边栏的“更多”菜单中；在宽布局中图标行空间不足时，核心图标会优先保留，插件图标按从右到左的顺序移入溢出菜单。如果插件面向旧版客户端，可在注册前检查 `!client.addSidebarFooterIcon` 并保留顶部或底部行作为回退。

当插件安装在多台主机上时，侧边栏项按应用当前显示的界面所属的主机渲染。不在任何主机的界面上时，它使用最近一次在该插件的某个界面中选择的主机，或最近一次从它的某个项打开的主机，否则使用第一台主机。

`Component` 接收 `PluginSidebarItemProps`：

| 字段                      | 含义                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------- |
| `theme`, `host`, `layout` | 与 `PluginScreenProps` 中相同。                                                               |
| `navigation`              | 与 `PluginScreenProps` 中相同。打开目标会关闭该项的弹出框和紧凑布局的侧边栏。旧版应用不传入。 |
| `currentScreen`           | 在该项所属主机上打开的、此插件的界面的 `{ screenId, params }`，没有时为 `null`。              |
| `openScreen(input)`       | 打开此插件的某个界面：`{ screenId, params? }`。未知的界面 ID 会抛出错误。                     |
| `openPopover(Content)`    | 在宽布局中把 `Content` 锚定在被按下的行旁边打开，在紧凑布局中以底部面板打开。                 |

`Content` 接收 `theme`、`host`、`layout`、`navigation`、`close()` 和 `openScreen(input)`。打开界面、agent、工作区或浏览器都会关闭弹出框。

弹出框向插件组件提供受边界约束的原始画布，宿主不添加外层滚动容器或外边距（宽布局下 `minWidth: 280`、`maxWidth: 420`、`maxHeight: 440`；紧凑布局下为最大高度占屏幕 80% 并由宿主处理底部安全区留空的底部面板）。请自行设置内边距，并使用来自 `@getpaseo/plugin/client/ui` 的 `<ScrollView>` 或 `<FlatList>` 包裹可滚动主体（例如 `<View style={{ flex: 1, minHeight: 0 }}><Header /><ScrollView style={{ flex: 1 }}>...</ScrollView><Footer /></View>`），同一套布局在桌面弹出框与移动端底部面板中表现一致。

用 `@getpaseo/plugin/client/ui` 中的侧边栏组件渲染该项：

| 组件                | 属性与行为                                                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SidebarRow`        | 必填 `onPress`；可选 `icon`（任意一种[图标](#icons)形式）、`label`、`active`、`trailing`、`id`。占满整行宽度。`trailing` 渲染在行的可按区域旁边，因此其中的按钮可以单独按下；按下其中其他位置则相当于按下该行。`id` 用于在测试 ID 中区分同一项的多行。 |
| `SidebarFooterIcon` | 必填 `icon`（任意一种[图标](#icons)形式）和 `onPress`；可选 `label`、`active`、`badge: { text, tone?, accessibilityLabel? }`。在底部图标行中渲染图标按钮，在溢出或手机“更多”面板中渲染为菜单项。                                                       |
| `SidebarSeparator`  | 没有属性。侧边栏的分隔线，放在各组行之间。                                                                                                                                                                                                             |

弹出框锚定在被按下的那一行，无论按下的是行本身还是它的 `trailing` 内容，因此每行的“More”按钮会在它自己的行旁边打开弹出框。

```tsx
import type { PluginSidebarItemProps, PluginPopoverProps } from "@getpaseo/plugin/client";
import { SidebarFooterIcon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "react-native";

function SyncDetails({ theme, close, openScreen }: PluginPopoverProps) {
  return (
    <Pressable style={{ padding: 12 }} onPress={() => openScreen({ screenId: "sync" })}>
      <Text style={{ color: theme.colors.foreground }}>Open sync history</Text>
    </Pressable>
  );
}

function SyncItem({ openPopover }: PluginSidebarItemProps) {
  return <SidebarRow icon="RefreshCw" onPress={() => openPopover(SyncDetails)} />;
}

function InboxScreen({ theme }: { theme: PluginSidebarItemProps["theme"] }) {
  return <Text style={{ color: theme.colors.foreground }}>Inbox</Text>;
}

function InboxIcon({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarFooterIcon
      icon="Inbox"
      active={currentScreen?.screenId === "inbox"}
      badge={{ text: "3", tone: "warning" }}
      onPress={() => openScreen({ screenId: "inbox" })}
    />
  );
}

client.addScreen({ id: "inbox", title: "Inbox", Component: InboxScreen });
client.addSidebarFooterItem({ id: "sync", title: "Sync", Component: SyncItem });
client.addSidebarFooterIcon({ id: "inbox", title: "Inbox", Component: InboxIcon });
```

抛出错误的项不会渲染任何内容；侧边栏的其余部分继续正常工作。

#### 一个项中的多行 {#several-rows-in-one-item}

项的 `Component` 可以返回 fragment、数组或 `null`，因此一个项可以渲染一个在运行时变化的列表。设置中只列出该项一次，它作为一个整体移动和隐藏。下面这个项为每个机器人显示一行，并以机器人 ID 作为参数打开该机器人的界面：

```tsx
import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow, SidebarSeparator } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { botName, useBots } from "./client/bots";

function BotScreen({ theme, params }: PluginScreenProps) {
  return <Text style={{ color: theme.colors.foreground }}>Bot {params.botId}</Text>;
}

function BotsItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const bots = useBots();
  const openBotId = currentScreen?.screenId === "bot" ? currentScreen.params.botId : null;
  return (
    <>
      <SidebarSeparator />
      {bots.map((bot) => (
        <SidebarRow
          key={bot.id}
          id={bot.id}
          icon="Bot"
          label={bot.name}
          active={bot.id === openBotId}
          onPress={() => openScreen({ screenId: "bot", params: { botId: bot.id } })}
        />
      ))}
    </>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "bot",
    title: (params) => botName(params.botId) ?? "Bot",
    Component: BotScreen,
  });
  client.addSidebarHeaderItem({ id: "bots", title: "Bots", Component: BotsItem });
  return () => {};
}
```

#### 在运行时添加和移除项 {#add-and-remove-items-at-runtime}

`addSidebarHeaderItem`、`addSidebarFooterItem` 和 `addSidebarFooterIcon` 在入口返回之后仍然可用。它们各自返回一个移除函数；项会在不重新加载的情况下出现和消失：

```tsx
let removeAlerts: (() => void) | null = null;

function showAlerts(client: PluginClientContext) {
  removeAlerts ??= client.addSidebarFooterItem({
    id: "alerts",
    title: "Alerts",
    Component: AlertsItem,
  });
}

function hideAlerts() {
  removeAlerts?.();
  removeAlerts = null;
}
```

### 工作区行徽章项 {#workspace-row-badge-items}

`addWorkspaceRowBadgeItem({ id, title, icon, Component })` 在侧边栏每个工作区标题下方的那一行中添加一项，位于该行自带的各项（主机、拉取请求、检查、服务、标签）之后。`title` 和 `icon` 用于标注该项在侧边栏 **Show** 菜单中的开关，插件开关位于分隔线下方的独立分组中。各项默认可见。

`Component` 为插件所在主机上的每个工作区行渲染一次，并接收 `PluginWorkspaceRowBadgeItemProps`：`theme`、`host`、`layout` 和 `workspaceId`。渲染 `@getpaseo/plugin/client/ui` 中的 `WorkspaceRowBadge`；工作区没有需要说明的内容时返回 `null`：

| 属性                 | 含义                                                                  |
| -------------------- | --------------------------------------------------------------------- |
| `icon`               | 可选。任意[图标](#icons)形式，以该行的图标尺寸绘制。                  |
| `label`              | 可选。一个简短的词。既没有 `icon` 也没有 `label` 的徽章不绘制。       |
| `tone`               | `"muted"`（默认）、`"success"`、`"warning"`、`"danger"` 或 `"info"`。 |
| `accessibilityLabel` | 默认为 `label`，其次是该项的 `title`。                                |

该行用与自带各项相同的间距排列你的徽章，返回 `null` 不会留下空隙。可以渲染任意数量的徽章。每一行都会渲染该组件，所以请在各行之间共享一次查询，而不是为每个工作区单独获取：插件的 React Query 客户端由它在某台主机上的所有组件共享。

```tsx
import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";

function ReviewState({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const list = useRpc(reviewStates);
  const { data } = useQuery({
    queryKey: ["review-states"],
    queryFn: () => list({}),
    refetchInterval: 5000,
  });
  const state = data?.[workspaceId];
  if (!state) return null;
  return <WorkspaceRowBadge icon="Eye" label={state.label} tone="warning" />;
}

client.addWorkspaceRowBadgeItem({
  id: "review",
  title: "Review",
  icon: "Eye",
  Component: ReviewState,
});
```

早于此 API 的应用没有 `addWorkspaceRowBadgeItem`；调用前请先检查它是否存在。

参见[工作区行徽章示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/workspace-row-badges)。

## 宿主 UI {#host-ui}

在客户端代码中从 `@getpaseo/plugin/client/ui` 导入由 Paseo 提供的 UI。下面的示例会打开一个受控的弹窗、渲染一个宿主图标，并用 toast 确认操作：

```tsx
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

export function IssueActions({ theme }: PluginSurfaceProps) {
  const [open, setOpen] = useState(false);
  const toast = useToast();

  function saveIssue() {
    toast.show("Issue saved", { variant: "success" });
    setOpen(false);
  }

  return (
    <View>
      <Pressable accessibilityRole="button" onPress={() => setOpen(true)}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Pencil" size={18} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground }}>Edit issue</Text>
        </View>
      </Pressable>

      <Modal
        title="Edit issue"
        icon={<Icon name="Pencil" size={18} color={theme.colors.foreground} />}
        open={open}
        onOpenChange={setOpen}
      >
        <Modal.Content>
          <Pressable accessibilityRole="button" onPress={saveIssue}>
            <Text style={{ color: theme.colors.foreground }}>Save</Text>
          </Pressable>
        </Modal.Content>
      </Modal>
    </View>
  );
}
```

### Markdown {#markdown}

从 `@getpaseo/plugin/client/ui` 导入 `Markdown`，即可在网页、iOS 和 Android 上
使用 Paseo 的 Markdown 样式渲染字符串：

```tsx
import { Markdown } from "@getpaseo/plugin/client/ui";

<Markdown>{"## Review\n\nThe checks **passed**."}</Markdown>;
```

| 属性        | 类型                     | 含义                                                     |
| ----------- | ------------------------ | -------------------------------------------------------- |
| `children`  | `string`                 | Markdown 内容。更新它会渲染新内容；`""` 不渲染任何内容。 |
| `workspace` | `WorkspaceRef \| string` | 可选。内容所属的工作区。                                 |

宿主提供主题、文本选择、代码块、表格、图表和链接处理。
当所在界面提供工作区上下文时，工作区文件链接和图片会使用该上下文。主机的
[Markdown 匹配器](#markdown-matchers)也作用于它。

相对文件链接、相对图片以及 `#12` 这类代码托管引用需要依据某个工作区解析。在工作区内部（例如工作区面板中），
`Markdown` 使用当前工作区。在插件屏幕、设置屏幕或侧边栏项目中，或者需要使用另一个工作区时，请传入
`workspace`。字符串表示插件所在宿主上的工作区 ID；`WorkspaceRef` 可以指向另一个宿主。

```tsx
import { Markdown } from "@getpaseo/plugin/client/ui";

export function Summary({ workspaceId }: { workspaceId: string }) {
  return (
    <Markdown workspace={workspaceId}>
      {"Fixes #12 in [the parser](src/parser.ts:42).\n\n![Timings](docs/timings.png)"}
    </Markdown>
  );
}
```

传入 `workspace` 后，点击文件链接会在该工作区中打开文件，并关闭 Markdown 所在的弹出框、弹窗或紧凑布局下的
侧边栏。宿主上不存在的工作区不会解析任何内容。`workspace` 需要高于 0.22.4 的 Paseo 应用；旧版应用会忽略它，
如果插件依赖这些链接，请设置 [`requirements.app`](#requirements)。

组件不添加页面内边距或滚动容器。需要时请在外层使用布局或滚动视图。
内容获取以及加载和错误状态由插件负责。

### Agent 对话 {#agent-chat}

从 `@getpaseo/plugin/client/ui` 导入 `AgentChat`，即可在屏幕、面板或弹窗中按 Agent 标签页的样子显示
Agent 的对话，但不带标签页的标题栏。下面的屏幕左侧列出 Agent，右侧通过一个简单的消息框与选中的 Agent 对话：

```tsx
import { AgentChat } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { AgentList } from "./agent-list";

export function Overseer() {
  const [agentId, setAgentId] = useState<string | null>(null);
  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      <AgentList selected={agentId} onSelect={setAgentId} />
      {agentId ? <AgentChat agentId={agentId} composer={{ controls: "none" }} /> : null}
    </View>
  );
}
```

| 属性       | 默认值                  | 含义                                                      |
| ---------- | ----------------------- | --------------------------------------------------------- |
| `agentId`  | 必填                    | 要显示的 Agent。                                          |
| `hostId`   | 当前插件安装所在的主机  | Agent 所在的主机。                                        |
| `composer` | Agent 标签页的 composer | `false` 显示不带 composer 的对话；对象用于配置 composer。 |
| `testID`   | 无                      | 对话根节点的测试标识。                                    |

`composer` 接受：

| 字段          | 取值                       | 含义                                                                                                                                                                    |
| ------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `controls`    | `"all"`（默认）或 `"none"` | `"all"` 是 Agent 标签页的 composer。`"none"` 只保留输入框和发送按钮：没有模型、模式或思考控件，无法添加文件（按钮、粘贴或拖放均不可），也没有语音、自动补全或用量显示。 |
| `placeholder` | 字符串                     | 替换输入框的占位文字。                                                                                                                                                  |

对话由宿主提供：你的插件和其他插件贡献的[时间线条目](#timeline-items)、向上滚动时加载的更早历史、
流式输出、权限、回退，以及加载、错误和已归档状态。组件会填满父容器，不添加标题；composer 位于底部，
并在屏幕键盘弹出时移到键盘上方。在紧凑布局中请让它占满整个屏幕，就像示例中列表和对话轮流显示那样。

与 Agent 标签页不同的行为：

- **权限与提问。** 无论是否有 composer，用户都可以直接在对话中回答。
- **需要关注。** 带 composer 的对话在显示时会清除 Agent 的关注状态，与获得焦点的标签页相同。
  不带 composer 的对话从不清除，这样一页预览不会掩盖需要用户处理的 Agent。
- **键盘。** 同一屏幕上有多个对话时，用户最后点按或输入的那个对话处理 Escape（中断）和发送，
  与工作区中获得焦点的窗格相同。
- **斜杠文本。** 使用 `controls: "none"` 时，用户输入的所有内容（包括 `/exit` 和 `/clear`）都会原样发送给 Agent。
  使用标签页的 composer 时，`/exit` 会归档 Agent，`/clear` 会归档 Agent 并在其工作区中打开一个新草稿，这会离开你的屏幕。
- **草稿。** 对话编辑的是 Agent 自己的草稿，与其标签页显示的是同一份。用户在标签页中附加的文件
  仍留在该草稿中：使用 `controls: "none"` 时，它们显示在输入框上方，可以在那里移除，并会随消息一起发送。
- **没有胶囊轨道。** 任务、子 Agent 和[Composer 胶囊](#composer-pills)会打开工作区的标签页和面板，
  因此对话不显示它们。

当 Agent 同时在标签页或多个对话中打开时，不会产生额外开销：Paseo 对每个 Agent 只保持一个实时订阅。

早于此 API 的应用没有 `AgentChat`，该导出为 undefined。请先检查它是否存在，否则回退到 Agent 的标签页：

```tsx
{
  typeof AgentChat === "function" ? (
    <AgentChat agentId={agentId} composer={{ controls: "none" }} />
  ) : (
    <Button title="Open agent" onPress={() => navigation?.openAgent({ agentId })} />
  );
}
```

可运行的 [Agent 对话示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-chat)
可在消息框、标签页的 composer 和不带 composer 的对话之间切换。

### Modal {#modal}

`Modal` 在紧凑布局中使用底部面板，否则使用居中的对话框。`open` 状态由插件负责。

| 属性           | 类型                      | 是否必填 | 行为                             |
| -------------- | ------------------------- | -------- | -------------------------------- |
| `title`        | `string`                  | 是       | 为弹窗及其可见的标题栏提供标签。 |
| `icon`         | `ReactNode`               | 否       | 渲染在标题栏中标题的前面。       |
| `open`         | `boolean`                 | 是       | 为 `true` 时显示弹窗内容。       |
| `onOpenChange` | `(open: boolean) => void` | 是       | 用户关闭弹窗时收到 `false`。     |
| `children`     | `ReactNode`               | 是       | 包含 `Modal.Content`。           |

`Modal.Content` 负责宿主渲染的标题栏下方的主体：

| 属性                    | 类型                   | 默认值             | 行为                                                                     |
| ----------------------- | ---------------------- | ------------------ | ------------------------------------------------------------------------ |
| `children`              | `ReactNode`            | 必填               | 标题栏下方的主体内容。                                                   |
| `style`                 | `StyleProp<ViewStyle>` | —                  | 为整个主体视口（包括空白区域）设置样式。用于背景。                       |
| `contentContainerStyle` | `StyleProp<ViewStyle>` | 内边距 24，间距 16 | 覆盖内容布局。要让行贴边显示，请设置 `padding: 0, gap: 0`。              |
| `scrollable`            | `boolean`              | `true`             | 由宿主滚动主体。如果主体高度受限并使用你自己的滚动容器，请设为 `false`。 |

普通的 `Modal.Content` 已经带有内边距并且可以滚动。除非你想要再缩进一层，否则不要再添加一个带内边距的包装。主体样式不会影响宿主的标题栏、拖动手柄和关闭控件。在紧凑的原生布局中，宿主会在底部预留安全区域空间；把内容的内边距设为零只会去掉装饰性的缩进，而不会去掉这部分空间。键盘的避让是单独处理的。

使用 `scrollable={false}` 时，主体会填满底部面板的可用高度，居中对话框则使用可用高度的 85%。请在你的列表上使用 `flex: 1, minHeight: 0`。默认可滚动的对话框在宽布局中保持与内容一样的大小。呈现方式取决于窗口尺寸，包括较窄的桌面窗口和较宽的平板。

关闭按钮、背景遮罩、平台的返回操作、Web 上的 Escape 键以及紧凑布局下底部面板的手势都会关闭弹窗。关闭时会调用 `onOpenChange(false)`；插件必须更新 `open` 才能关闭它。

弹窗的子元素保留插件的运行时 context。`usePaseo`、`useRpc`、`useWorkspace` 和 `useAgent` 在其中都可以使用。

### ContextMenu 与 DropdownMenu {#contextmenu-and-dropdownmenu}

从 `@getpaseo/plugin/client/ui` 导入 `ContextMenu` 和 `DropdownMenu`，无需编写平台分支即可在浏览器、Electron、原生 GPUI 桌面客户端、iOS 和 Android 上呈现声明式菜单。

- `ContextMenu` 在宽屏桌面布局中右键打开跟随光标定位的弹出菜单，在紧凑布局中打开底部面板（触摸原生端支持长按）。
- `DropdownMenu` 在宽屏桌面布局中点击打开锚定到触发元素的弹出菜单，在紧凑布局中打开底部面板。

传入惰性 `items` 构建函数（`() => readonly MenuEntry[]`）。Paseo 只在菜单打开时调用 `items()`，关闭状态的行不会产生任何额外分配。菜单打开期间，Paseo 严格按 `id` 标识行和子菜单，并通过最新条目派发 `onPress`，后台更新不会重置子菜单导航。

在行的 `ContextMenu` 和末尾 `DropdownMenu` 之间共享同一个 `getItems` 构建函数：

```tsx
import { usePaseo, useWorkspace, type WorkspaceRef } from "@getpaseo/plugin/client";
import {
  ContextMenu,
  DropdownMenu,
  Icon,
  useToast,
  type MenuEntry,
} from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

function WorkspaceRow({ reference }: { reference: WorkspaceRef }) {
  const workspace = useWorkspace(reference);
  const paseo = usePaseo();
  const toast = useToast();
  if (!workspace) return null;

  const title = workspace.title ?? workspace.name;
  const getItems = (): readonly MenuEntry[] => [
    {
      kind: "item",
      id: "pin",
      title: workspace.pinnedAt ? "Unpin" : "Pin",
      icon: "Pin",
      checked: Boolean(workspace.pinnedAt),
      onPress: async () => {
        await paseo.workspaces.ref(reference).setPinned(!workspace.pinnedAt);
      },
    },
    {
      kind: "menu",
      id: "labels",
      title: "Labels",
      icon: "Tag",
      items: ["Inbox", "Later"].map((label) => ({
        kind: "item",
        id: `label-${label}`,
        title: label,
        checked: workspace.labels.includes(label),
        onPress: async () => {
          const assigned = !workspace.labels.includes(label);
          await paseo.workspaces.ref(reference).setLabel(label, { assigned });
          toast.show(assigned ? `Added "${label}"` : `Removed "${label}"`, { variant: "success" });
        },
      })),
    },
    { kind: "separator", id: "sep-danger" },
    {
      kind: "item",
      id: "archive",
      title: "Archive",
      icon: "Archive",
      tone: "danger",
      onPress: async () => {
        const result = await paseo.workspaces.ref(reference).archive();
        if (!result.archivedAt) {
          toast.error(result.error ?? `Could not archive "${title}"`);
        }
      },
    },
  ];

  return (
    <ContextMenu title={title} items={getItems}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Text style={{ flex: 1 }}>{title}</Text>
        <DropdownMenu title={title} items={getItems}>
          <Pressable accessibilityRole="button" accessibilityLabel={`Actions for ${title}`}>
            <Icon name="Ellipsis" size={14} />
          </Pressable>
        </DropdownMenu>
      </View>
    </ContextMenu>
  );
}
```

`ContextMenu` 和 `DropdownMenu` 接受相同的属性：

| 属性       | 类型                         | 是否必填 | 行为                                         |
| ---------- | ---------------------------- | -------- | -------------------------------------------- |
| `title`    | `string`                     | 否       | 紧凑底部面板的标题栏文本；宽屏弹出菜单忽略。 |
| `items`    | `() => readonly MenuEntry[]` | 是       | 仅在菜单打开时调用的惰性构建函数。           |
| `disabled` | `boolean`                    | 否       | 为 `true` 时禁止打开菜单。                   |
| `children` | `ReactNode`                  | 是       | 触发元素内容。                               |

每个 `MenuEntry` 是以下四种可辨识联合之一：

| `kind`        | 字段                                                                                                         | 行为                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `"item"`      | `id`、`title`、`onPress()`，可选 `icon`、`tone`（`"default" \| "danger"`）、`checked`、`disabled`、`visible` | 操作行；`onPress` 抛错或 Promise 拒绝会显示错误提示。 |
| `"menu"`      | `id`、`title`、`items: readonly MenuEntry[]`，可选 `icon`、`disabled`、`visible`                             | 嵌套子菜单（宽屏展开浮层，紧凑面板切换子页）。        |
| `"label"`     | `id`、`title`                                                                                                | 非交互分组标题。                                      |
| `"separator"` | `id`                                                                                                         | 分隔线；首尾及相邻分隔线会自动合并清理。              |

当 `items()` 返回空数组（或过滤后无可见条目）时，菜单不会打开。自定义图标组件和菜单操作在桌面弹出菜单和紧凑底部面板中都保留完整的插件运行时 context（`usePaseo`、`useToast`、`useSettings`、`useRpc`）。

### 滚动 {#scrolling}

当 React Native 的滚动组件会与 Paseo 的手势冲突时，请从 `@getpaseo/plugin/client/ui` 导入 `ScrollView` 和 `FlatList`。它们接受 React Native 的属性和 ref。

- **所有水平滚动区域**，无论位于哪个界面：标签页、标签条、宽表格、代码。设置 `horizontal` 后，从列表上开始的横向滑动会滚动列表。在手机上，它不会打开或关闭侧边面板；在底部面板中，它不会拖动底部面板。在 iOS 和 Android 上，`react-native` 的水平滚动组件可能会把这次滑动让给侧边面板。
- **弹窗或弹出框中的所有滚动区域。** 在紧凑布局的底部面板中，列表与底部面板共享拖动手势，详见下文。弹出框没有宿主滚动包装，因此请用 `<ScrollView>` 或 `<FlatList>`（在 `<View style={{ flex: 1, minHeight: 0 }}>` 容器内设置 `style={{ flex: 1 }}`）包裹可滚动主体；它们在桌面弹出框中渲染普通滚动容器，在紧凑底部面板中渲染适配面板手势的滚动容器。

在弹窗和弹出框之外，垂直滚动区域无论从哪里导入，行为都相同。不要直接导入底部面板库或手势库。

只使用一个垂直滚动的所有者：要么是默认的弹窗主体，要么是你自己的、配合 `scrollable={false}` 使用的列表。在默认可滚动主体中嵌套一个固定高度的垂直列表，可能会在 Android 上与底部面板争夺手势。水平滚动可以与宿主的垂直主体共存。

默认主体和 SDK 列表都共享原生底部面板的手势：先向上拖动展开，再开始滚动；在列表顶部向下拖动会收起或关闭面板。`scrollable={false}` 会移除宿主的滚动容器，但不会改变这些手势。在使用 `scrollToEnd` 等列表方法之前，请先展开底部面板；在面板达到最大高度之前，它会锁定列表的偏移量。

```tsx
import { FlatList, Modal } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";

// Inside your controlled Modal:
<Modal.Content
  scrollable={false}
  style={{ backgroundColor: theme.colors.surface1 }}
  contentContainerStyle={{ padding: 0, gap: 0 }}
>
  <FlatList
    style={{ flex: 1, minHeight: 0 }}
    data={items}
    keyExtractor={(item) => item.id}
    renderItem={({ item }) => (
      <Text style={{ padding: 16, color: theme.colors.foreground }}>{item.title}</Text>
    )}
  />
</Modal.Content>;
```

对于水平标签页，请把 `<ScrollView horizontal style={{ flexGrow: 0 }}>…</ScrollView>` 放在默认的 `Modal.Content` 中。让内容的垂直滚动仍由宿主负责。

### 复制和粘贴 {#copy-and-paste}

`copyText(text): Promise<void>` 写入运行应用的设备的剪贴板。请在用户操作中调用它，并在报告成功之前 await 它。如果平台拒绝复制或剪贴板不可用，它会 reject；浏览器权限和安全上下文要求仍然适用。

```tsx
import { copyText, useToast } from "@getpaseo/plugin/client/ui";

// Inside your component:
const toast = useToast();
async function copyResult() {
  try {
    await copyText(result);
    toast.show("Copied", { variant: "success" });
  } catch {
    toast.error("Could not copy. Select the text and use Copy.");
  }
}
```

以编程方式复制和原生文本选择是两种不同的交互。使用 `<Text selectable>` 支持长按选择和系统的复制。弹窗表单请从 `@getpaseo/plugin/client/ui` 导入 `TextInput`。它接受 React Native 的输入属性和 ref，支持系统粘贴，并向原生底部面板注册焦点，以便键盘能把表单顶上来。在底部面板之外，它使用普通的输入框。普通的 React Native 输入框也支持粘贴，但不会向底部面板注册焦点；键盘可能会遮住它。系统粘贴不需要任何读取剪贴板的 API。不要在原生插件中使用 DOM 剪贴板代码，也不要使用 `react-native` 中已弃用的 `Clipboard` 导出。

可运行的[弹窗 UI 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/modal-ui)包含一个带内边距的表单、全宽的行、一个虚拟化列表、水平标签页和一个支持复制/粘贴的输入框。

### Toast {#toasts}

`useToast()` 返回两个方法：

| 方法                      | 行为                                                         |
| ------------------------- | ------------------------------------------------------------ |
| `show(message, options?)` | 显示一个 toast，除非提供了 `durationMs`，否则持续 2,200 ms。 |
| `error(message)`          | 显示一个错误 toast，持续 3,200 ms。                          |

`show` 接受以下选项：

| 选项         | 类型                                                       | 默认值      |
| ------------ | ---------------------------------------------------------- | ----------- |
| `variant`    | `"default" \| "info" \| "success" \| "warning" \| "error"` | `"default"` |
| `durationMs` | `number`                                                   | `2200`      |

显示另一个 toast 会替换当前可见的 toast。空消息会被忽略。

### 图标 {#icons}

每个贡献的 `icon` 字段都接受以下三种形式之一，类型为 `@getpaseo/plugin/client` 中的 `PluginIcon`：

| 形式        | 示例                        | 适用场景                                        |
| ----------- | --------------------------- | ----------------------------------------------- |
| Lucide 名称 | `icon: "Scan"`              | 任意 [Lucide 图标](https://lucide.dev/icons/)。 |
| 内联 SVG    | `icon: { svg: reviewIcon }` | 品牌标志，或 Lucide 中没有的图标。              |
| 组件        | `icon: ReviewBadge`         | 随状态变化的图标，例如计数器。                  |

附件来源接受 Lucide 名称或内联 SVG（`PluginSerializableIcon`），因为每个附加的条目都会保存其来源的图标。

Paseo 在贡献注册时校验图标。未知的 Lucide 名称或违反规则的 SVG 会导致插件加载失败，并给出原因：

```text
Workspace panel review has an invalid icon: script elements are not allowed
```

Paseo 按界面的图标尺寸绘制内联 SVG，并把界面的图标颜色作为 `currentColor` 传入。用 `currentColor` 绘制即可跟随主题；固定的填充色会保持原样。

组件会收到 `PluginIconProps`，即 `{ size, color }`，并在该尺寸内渲染。头部按钮和 Composer 胶囊传入的是 [`PluginButtonIconProps`](#custom-icons-and-popover-content)。

#### SVG 规则 {#svg-rules}

内联 SVG、Provider 图标和用量来源图标遵循相同的规则：

- 只有一个 `<svg>` 文档，大小不超过 64 KiB。
- 不含 `<script>`、`<style>` 或 `<foreignObject>` 元素。
- 不含 `onclick` 这类事件处理属性，也不含 `javascript:` URL。
- `href` 和 `xlink:href` 只能指向同一文档中的片段，例如 `#mark`。

#### 提供 SVG 标记 {#ship-svg-markup}

把标记放在一个客户端模块中：

```ts
// client/icons.ts
export const reviewIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
  <path d="M4 4h16v16H4z" />
</svg>`;
```

或者把一个 `.svg` 文件放进 `client/` 并导入它。插件编译器会把文件的标记打包为字符串。声明一次该模块，让 TypeScript 接受这个导入：

```ts
// client/svg.d.ts
declare module "*.svg" {
  const markup: string;
  export default markup;
}
```

```ts
// index.client.tsx
import reviewIcon from "./client/review.svg";

client.addWorkspacePanel({ id: "review", title: "Review", icon: { svg: reviewIcon } /* … */ });
```

#### 渲染图标 {#render-an-icon}

`@getpaseo/plugin/client/ui` 中的 `Icon` 用于在你自己的 UI 中绘制图标。插件包不导入 `lucide-react-native` 或 `react-native-svg`。

| 属性    | 类型         | 是否必填                | 行为                                                       |
| ------- | ------------ | ----------------------- | ---------------------------------------------------------- |
| `name`  | `string`     | `name` 或 `icon` 二选一 | Lucide 图标名称。                                          |
| `icon`  | `PluginIcon` | `name` 或 `icon` 二选一 | 上文任意一种图标形式。                                     |
| `size`  | `number`     | 否                      | 图标的宽度和高度。默认为 24。                              |
| `color` | `string`     | 否                      | 图标颜色，也是 SVG 的 `currentColor`。请使用插件主题令牌。 |

未知的名称或违反规则的 SVG 不会渲染任何内容。

`ProviderIcon` 用于渲染内置、目录或插件提供的 Agent Provider 图标。省略 `hostId` 时，默认使用当前插件安装所在的宿主；跨宿主渲染（例如在侧边栏视图中）时请显式传入 `hostId`。

```tsx
<ProviderIcon provider="codex" size={18} color={theme.colors.foreground} />
<ProviderIcon provider="codex" hostId={host.id} size={18} color={theme.colors.foreground} />
```

| 属性       | 类型     | 是否必填 | 行为                                                       |
| ---------- | -------- | -------- | ---------------------------------------------------------- |
| `provider` | `string` | 是       | Provider ID，例如 `codex`、`claude` 或 `cursor`。          |
| `hostId`   | `string` | 否       | 目标宿主 ID。默认使用当前插件安装所在的宿主。              |
| `size`     | `number` | 否       | 图标的宽度和高度。默认为 24。                              |
| `color`    | `string` | 否       | 图标颜色，也是 SVG 的 `currentColor`。请使用插件主题令牌。 |

未知的 Provider 会渲染 Paseo 的标准 Provider 回退图标。

`ProjectIcon` 用于渲染项目配置的图标或其确定性首字母占位符。请与 `ProviderIcon` 一同从 `@getpaseo/plugin/client/ui` 导入。

```tsx
<ProjectIcon project={project} size={18} />
```

| 属性          | 类型         | 是否必填 | 行为                                                           |
| ------------- | ------------ | -------- | -------------------------------------------------------------- |
| `project`     | `ProjectRef` | 是       | 目标项目引用（包含 `hostId` 与 `id`，从 Paseo 宿主状态解析）。 |
| `size`        | `number`     | 否       | 图标的宽度和高度（单位 px）。默认为 16。                       |
| `displayName` | `string`     | 否       | 首字母占位符的回退名称。默认使用宿主上的项目名称。             |
| `testID`      | `string`     | 否       | 透传给图标容器的可选测试标识符。                               |

## 聊天底部栏项 {#chat-footer-items}

`client.addChatFooterItem({ id, Component })` 会在插件所在主机上每个可交互的滚动聊天底部注册一个按 Agent 渲染的组件，并返回一个清理函数。适用于随对话一起滚动、而不是固定悬停在 Composer 上方的实时 Agent 状态、后续提示或操作卡片。

`Component` 接收 `PluginChatFooterItemProps`：

| 字段                      | 含义                                                                    |
| ------------------------- | ----------------------------------------------------------------------- |
| `theme`、`host`、`layout` | 同 `PluginScreenProps`。                                                |
| `agentId`                 | 当前对话的 Agent ID。                                                   |
| `workspaceId`             | 该 Agent 的工作区。此处没有工作区时以及旧版应用上为 `undefined`。       |
| `navigation`              | 同 `PluginScreenProps`。旧版应用不传入。                                |
| `openScreen(input)`       | 打开此插件的某个界面：`{ screenId, params? }`。未知界面 ID 会抛出错误。 |

宿主为每一项提供与聊天列等宽的原始受限画布，不施加横向内边距或卡片外框。请自行设置间距和样式，或在无需显示时返回 `null`（返回 `null` 会完整保留空聊天提示）。

插件底部栏项按注册顺序渲染在 Paseo 的回合状态行、待处理权限卡片和 Composer 底部留白之前，从而让 Paseo 自身的审批操作始终最贴近 Composer。每一项都运行在独立的错误边界内；某一项抛出错误不会影响其他插件或聊天内容。可交互的 Agent 标签页、弹窗面板和 `<AgentChat />` 嵌入视图都会渲染底部栏项，只读子 Agent 视图则会省略它们。

请在组件内部通过 `useAgent(agentId, selector)` 或插件 RPC 与订阅读取响应式状态。早于此 API 的应用没有 `addChatFooterItem`，调用前请使用 `if (!client.addChatFooterItem) return () => {};`（或返回之前的清理函数）进行保护。不要使用带 `else` 分支的 `typeof client.addChatFooterItem === "function"`，因为 `PluginClientContext` 上的 `addChatFooterItem` 是必填属性，TypeScript 会把该 `else` 分支收窄为 `never`：

```tsx
import {
  useAgent,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";

function DetailsScreen({ theme, params }: PluginScreenProps) {
  return (
    <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>Agent {params.agentId ?? "unknown"}</Text>
    </View>
  );
}

function AgentFooter({ agentId, theme, openScreen }: PluginChatFooterItemProps) {
  const status = useAgent(agentId, (agent) => agent.status);
  if (status !== "running") return null;

  return (
    <View
      style={{
        marginTop: 8,
        padding: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Pressable onPress={() => openScreen({ screenId: "details", params: { agentId } })}>
        <Text style={{ color: theme.colors.foreground }}>Agent is running. View details</Text>
      </Pressable>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "details",
    title: "Agent details",
    Component: DetailsScreen,
  });
  if (!client.addChatFooterItem) return stopScreen;
  const stopFooter = client.addChatFooterItem({
    id: "run-status",
    Component: AgentFooter,
  });
  return () => {
    stopFooter();
    stopScreen();
  };
}
```

## 用户消息操作 {#user-message-actions}

`client.addUserMessageAction(contribution)` 会在用户发送的每条消息下方的操作行中添加一个图标按钮，位于时间与 Paseo 自带按钮之间，并返回一个清理函数。适用于用户对自己的消息执行的操作：编辑、重新发送、加书签或复制到别处。

```tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  // Apps older than this API have no addUserMessageAction.
  if (!client.addUserMessageAction) return () => {};
  return client.addUserMessageAction({
    id: "use-again",
    title: "Use this text again",
    icon: "CornerDownLeft",
    isVisible: ({ message }) => message.text.trim() !== "",
    async onPress({ agent, message, composers }) {
      const composer = composers({ agentId: agent.id })[0];
      if (!composer) throw new Error("This chat has no message box here.");
      composer.insertText(message.text);
      await composer.focus();
    },
  });
}
```

| 字段        | 含义                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`        | 在此插件的消息操作中保持唯一。                                                                                                |
| `title`     | 按钮的提示文字和无障碍名称。                                                                                                  |
| `icon`      | Lucide 图标名称或内联 SVG。                                                                                                   |
| `isVisible` | 可选。操作行显示时调用，接收 `{ agentId, message }`。返回 `false` 则不在该消息上显示按钮。请保持快速，且不要在其中使用 Hook。 |
| `onPress`   | 接收 Agent 命令上下文和 `message`。操作行保持显示期间，返回的 Promise 完成之前按钮处于禁用状态。抛出的错误会以 toast 显示。   |

`message` 是一个 `PluginUserMessage`：

| 字段              | 含义                                                            |
| ----------------- | --------------------------------------------------------------- |
| `messageId`       | 该消息在 Agent 时间线中的 ID。                                  |
| `clientMessageId` | 发送方赋予的 ID。导入的历史记录中没有。                         |
| `text`、`sentAt`  | 该行显示的内容。                                                |
| `fileNames`       | 随消息发送的图片和文件的名称。没有时为空数组。                  |
| `author`          | 宿主记录的发送账户 `{ accountId, label }`。宿主没有记录时为空。 |

这些按钮适用于所有提供商。在桌面端，指针悬停在消息上时按钮随操作行出现。在手机等触屏设备上操作行始终显示，按钮也始终显示。操作行隐藏的消息不会运行你的插件代码，因此很长的聊天也没有额外开销。

在桌面端，指针离开消息后操作行会隐藏，再次悬停时按钮会重新创建。因此较慢的操作在第一次尚未完成时可能被再次点击。如果某个操作不能重复执行，请在插件中自行防护。

来自其他 Agent 的消息、仍在发送的消息以及没有 ID 的消息不会显示按钮。按钮先按插件顺序、再按注册顺序排列。

## 时间线条目 {#timeline-items}

插件可以用自己的数据和 React Native 渲染器替换 Agent 时间线中的条目。两项注册都是客户端贡献。Paseo 在构建渲染模型时应用转换器，包括每一次实时的流式更新。

```tsx
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text } from "react-native";
import { z } from "zod";

const schema = z.object({ label: z.string() });

function Card({ item, theme }: PluginTimelineItemProps<z.output<typeof schema>>) {
  return <Text style={{ color: theme.colors.foreground }}>{item.data.label}</Text>;
}

export default function contribute(client: PluginClientContext) {
  client.addTimelineTransformer({
    id: "command-card",
    query: { itemType: "tool_call" },
    transform({ item, phase }) {
      return {
        items: [
          {
            type: "plugin",
            kind: "command-card",
            version: 1,
            data: { label: item.name, phase },
          },
        ],
      };
    },
  });
  client.addTimelineRenderer({
    kind: "command-card",
    version: 1,
    schema,
    Component: Card,
  });
  return () => {};
}
```

`query.itemType` 是稳定的、粗粒度的选择器。Paseo 从不把 `"plugin"` 条目传给转换器。请在 `transform` 中检查所选的条目，以识别特定的 Provider 或工具。返回 `undefined` 会保留原条目。返回 `items` 会替换它；空数组会移除它。条目的 `data` 必须兼容 JSON。对于实时的助手消息、运行中的工具调用和加载中的推理，`phase` 输入为 `"streaming"`；对于已提交或已获取的消息以及已完成的工具或推理，它为 `"complete"`。助手和推理回调在每次更新时都会收到完整的累计文本，包括段落分隔符。Paseo 会在拆分原生 Markdown 或在 Overview 中对工具分组之前调用转换器。被认领的助手消息在整个流式过程中始终是同一个来源条目；如果最初的文本不足以识别它，请在可以识别之前返回 `undefined`。每个替换项都可以设置一个可选的、插件内部的 `id`；否则 Paseo 使用它在该来源条目输出中的索引。

`user_message` 条目在 `images` 中列出它的图片，不包含其他附件。在发送图片的客户端上，重新加载历史记录之前，图片的 `path` 为 `""`；未知的 `fileName` 或 `size` 为 `""` 或 `0`。没有图片的提示词不带 `images`，因此请用 `item.images?.length` 判断；打开图片之前先检查 `path`。

渲染器接收 `agentId`、`workspaceId`、`item`、`timestamp`、`theme`、`host`、`layout`、`navigation` 和 `openScreen`。`workspaceId` 是该 Agent 的工作区，此处没有工作区时为 `undefined`。`openScreen({ screenId, params? })` 打开此插件的某个界面；未知的界面 ID 会抛出错误。旧版应用不会传入 `workspaceId`、`navigation` 或 `openScreen`，缺少它们时请隐藏依赖它们的操作。Paseo 在渲染之前用注册的 schema 校验 `item.data`。请让转换器保持同步且确定。Paseo 按来源条目的引用缓存结果，并从来源行推导替换项的标识，因此对某个流式条目的更新不会重新挂载它的渲染器。要让纯文本像 Paseo 的助手行那样逐步显示，请渲染 `@getpaseo/plugin/client/ui` 中的 `<StreamedText text={item.data.text} phase={item.data.phase} />`。它接受 React Native `Text` 的属性（包括 `style`），默认使用助手消息的字体排版和前景色。完成后会立即显示全文；流式输出期间由宿主控制显示节奏。需要 Paseo 0.13 或更高版本。

当查询同时匹配原始消息时，聊天查找（Ctrl 或 Cmd+F）会在替换行中查找并高亮文本。宿主会在原始提示词文本或去掉 Markdown 语法的助手回复中搜索，然后由应用在你的渲染器绘制的文本中统计匹配。只由你的渲染器添加的文本不会被单独索引。匹配不会跨越渲染出的块，查找会跳过按钮、图标以及任何带有 `aria-hidden="true"` 的内容。查找只在 Web 和桌面应用中可用。

### 从 daemon 追加时间线行 {#append-a-timeline-row-from-the-daemon}

服务端处理函数可以向标准历史记录中添加一行由插件拥有的内容：

```ts
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

async function publishReview(agentId: string, { paseo }: PluginHandlerContext) {
  await paseo.agents.ref(agentId).timeline.append({
    type: "plugin",
    id: "review",
    kind: "review-result",
    version: 1,
    data: { verdict: "ready" },
  });
}
```

| 字段      | 类型       | 是否必填 | 行为                                         |
| --------- | ---------- | -------- | -------------------------------------------- |
| `type`    | `"plugin"` | 是       | 选择插件时间线变体。                         |
| `id`      | `string`   | 是       | 稳定的、插件内部的标识。复用它会替换旧的行。 |
| `kind`    | `string`   | 是       | 选择已注册的渲染器。                         |
| `version` | 正整数     | 是       | 选择渲染器契约的版本。                       |
| `data`    | 兼容 JSON  | 是       | 渲染器负载，JSON 序列化后最多 64 KiB。       |

daemon 会根据发起调用的插件会话写入 `pluginId`，并拒绝来自非插件会话的此 RPC。该行会实时出现，在时间线重新获取后依然保留，并且对于同一插件和 `id` 只保留最新的值。如果它的渲染器缺失，Paseo 会显示现有的“不可用”行。

`kind` 以小写字母开头，只包含小写字母、数字或连字符，与 `addTimelineRenderer` 使用的规则相同。daemon 会拒绝其他任何 `kind`。daemon 会拒绝超过限制的 `data`，而不是截断它。支持此操作的 daemon 会声明 `server_info.features.pluginTimelineItems`。

## 代码块渲染器 {#code-block-renderers}

`client.addCodeBlockRenderer({ id, languages, render })` 用你的元素替换普通代码块，绘制围栏代码块。适合画出来比纯文本更易读的内容，例如表格、图表或卡片。它返回一个清理函数。

下面的插件把 `checklist` 代码块变成用户可以勾选的行：

```tsx
// index.client.tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

function Checklist({ items, color }: { items: string[]; color: string }) {
  const [done, setDone] = useState<ReadonlySet<number>>(new Set());
  const toggle = (index: number) => {
    const next = new Set(done);
    if (!next.delete(index)) next.add(index);
    setDone(next);
  };
  return (
    <View style={{ gap: 8 }}>
      {items.map((item, index) => (
        <Pressable
          key={index}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: done.has(index) }}
          onPress={() => toggle(index)}
        >
          <Text style={{ color }}>
            {done.has(index) ? "☑" : "☐"} {item}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  if (!client.addCodeBlockRenderer) return () => {};
  return client.addCodeBlockRenderer({
    id: "checklist",
    languages: ["checklist"],
    render({ code, phase, theme }) {
      if (phase === "streaming") return null;
      const items = code.split("\n").filter((line) => line.trim() !== "");
      if (items.length === 0) return null;
      return <Checklist items={items} color={theme.colors.foreground} />;
    },
  });
}
```

| 字段        | 含义                                                                                      |
| ----------- | ----------------------------------------------------------------------------------------- |
| `id`        | 在你插件的代码块渲染器中唯一。以小写字母开头，之后可用小写字母、数字和连字符。            |
| `languages` | 要绘制的围栏语言，即开头反引号或波浪号后的第一个单词。不区分大小写。                      |
| `render`    | 返回要显示的元素；返回 `null` 或 `undefined` 则不处理该代码块。同步执行，不能是 `async`。 |

`render` 是普通函数，不是组件。不要在其中调用 hooks。返回一个组件（例如 `<Checklist />`），在组件里调用 hooks。Paseo 可能为同一个代码块多次调用 `render`，所以它应当快速且没有副作用。

`render` 接收 `PluginCodeBlockRenderInput`：

| 字段                      | 含义                                                                              |
| ------------------------- | --------------------------------------------------------------------------------- |
| `code`                    | 两行围栏之间的文本。                                                              |
| `language`                | 代码块的语言（小写）。一个渲染器可以处理多种语言。                                |
| `phase`                   | 该代码块仍在写入时为 `"streaming"`，否则为 `"complete"`。                         |
| `closed`                  | Markdown 中是否有闭合围栏的那一行。                                               |
| `messagePhase`            | 代码块所在的消息写完且文本不再继续出现之前为 `"streaming"`，之后为 `"complete"`。 |
| `context`                 | Markdown 显示在哪里。见下表。                                                     |
| `theme`、`host`、`layout` | 与 `PluginScreenProps` 相同。                                                     |

`phase` 和 `closed` 针对单个代码块，`messagePhase` 针对整条消息：

| 代码块的状态                     | `phase`       | `closed` | `messagePhase` |
| -------------------------------- | ------------- | -------- | -------------- |
| 仍在写入                         | `"streaming"` | `false`  | `"streaming"`  |
| 已闭合，Agent 仍在写它下面的内容 | `"complete"`  | `true`   | `"streaming"`  |
| 已闭合，消息已写完               | `"complete"`  | `true`   | `"complete"`   |
| 没有闭合行，消息已写完           | `"complete"`  | `false`  | `"complete"`   |

如果某个操作应当在整条回复之后进行（例如提交表单），请等 `messagePhase` 变为 `"complete"` 再提供它。Paseo 可能会截短很长的消息，此时即使其余内容没有显示，`messagePhase` 也是 `"complete"`。代码块可能被截断时，先检查 `closed` 再处理。在不流式写入的 Markdown（例如文件预览）中，`messagePhase` 始终为 `"complete"`。

`context` 决定你能拿到哪些 ID：

| `context`     | ID                       | 代码块所在位置                                                   |
| ------------- | ------------------------ | ---------------------------------------------------------------- |
| `"agent"`     | `workspaceId`、`agentId` | Agent 的对话（包括计划和提问）、Agent 面板以及输入框弹出层。     |
| `"workspace"` | `workspaceId`            | 工作区内的其他内容，例如文件预览、PR 评论和只读的子 Agent 对话。 |
| `"global"`    | 无                       | 工作区之外的 Markdown，例如你的某个页面。                        |

读取 ID 之前先检查 `context`：

```tsx
render(input) {
  if (input.context !== "agent") return null;
  return <AgentCard agentId={input.agentId} source={input.code} />;
}
```

渲染器作用于其插件所在主机的 Markdown：对话、计划卡片和提问卡片、文件预览、PR 评论，以及插件界面中的 [`<Markdown>`](#markdown)。它不作用于 Paseo 的更新日志，也不作用于插件库中的 README。

当多个渲染器声明了同一种语言时，Paseo 按插件 ID、再按注册顺序依次询问，使用第一个返回的元素。`mermaid` 渲染器优先于 Paseo 自带的图表；返回 `null` 可保留图表。`math` 代码块始终绘制为公式，渲染器无法接管。

出错时用户仍能看到代码：

- 如果 `render` 返回 `null` 或 `undefined`，或抛出异常，Paseo 会询问下一个渲染器，最后显示普通代码块。
- 如果你的组件在渲染时抛出异常，Paseo 显示普通代码块。当代码块或其消息的阶段变化，或插件重新加载时，会再次尝试你的元素。

你的元素占满 Markdown 列宽，外层没有内边距或卡片。在 Web 和桌面端跨越它复制选区时，复制的是原始代码块。在 iOS 和 Android 上，文本选区会在你的元素处中断。

组件状态不会保存。回复仍在写入时以及回复结束时，Paseo 都可能重新挂载代码块，状态随之重置。

早于此 API 的应用没有 `addCodeBlockRenderer`，请像示例那样先检查。[代码块渲染器示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/code-block-renderers)把 `csv` 和 `tsv` 代码块绘制为可排序的表格。

## 主题与布局 {#theme-and-layout}

插件 UI 运行在桌面、浏览器、iOS 和 Android 上，适用于每一个 Paseo 主题。`theme` 是由当前宿主主题映射而来的带类型 `PluginTheme`。颜色和间距必须来自这些属性。写死的颜色和没有样式的 `Text` 会在宿主主题变化时出问题。

当 `theme` 或 `layout.compact` 变化时，请重新创建样式。`theme.fontSize` 提供 `PluginFontSizes` 令牌（`sm`、`base`、`lg`、`xl`、`"2xl"`、`"3xl"`、`"4xl"`、`content` 与 `code`），会随 设置 > 外观 中的界面、内容与代码字号设置响应式缩放。由于在较旧的 Paseo 应用中 `theme.fontSize` 为可选字段，请提供数值回退（例如 `theme.fontSize?.base ?? 14`）。

`theme.appearance` 表示当前主题是 `"light"` 还是 `"dark"`，[贡献的主题](#contribute-a-theme)同样适用。用它选择颜色令牌无法表达的内容，例如浅色或深色图片。旧版应用不会传入它。

| 键                              | 必须用于           | 用于                            |
| ------------------------------- | ------------------ | ------------------------------- |
| `theme.colors.foreground`       | 每个主要的 `Text`  | 标题和正文                      |
| `theme.colors.foregroundMuted`  | 次要的 `Text`      | 标签和辅助文字                  |
| `theme.colors.surface0`         | 根视图             | 面板背景                        |
| `theme.colors.surface1`         | 凸起的表面         | 卡片和面板                      |
| `theme.colors.surface2`         | 控件表面           | 输入框和次要控件                |
| `theme.colors.border`           | 表面边界           | 边框和分隔线                    |
| `theme.colors.accent`           | 主要操作的填充     | 按钮和选中状态                  |
| `theme.colors.accentForeground` | 强调色填充上的文字 | 按钮标签                        |
| `theme.colors.statusSuccess`    | 成功反馈           | 成功消息和指示器                |
| `theme.colors.statusWarning`    | 警告反馈           | 警告消息和指示器                |
| `theme.colors.statusDanger`     | 失败文字           | 错误消息和破坏性操作的文字      |
| `theme.fontSize?.sm`            | 小号标签           | 说明文字与紧凑元数据            |
| `theme.fontSize?.base`          | 正文字号           | 默认标签、列表项与按钮          |
| `theme.fontSize?.lg`            | 子标题             | 分区标题                        |
| `theme.fontSize?.xl`            | 界面标题           | 面板与界面标题                  |
| `theme.fontSize?.["2xl"]`       | 大号标题           | 大号分区标题                    |
| `theme.fontSize?.["3xl"]`       | 醒目标题           | 超大号标题                      |
| `theme.fontSize?.["4xl"]`       | 主视觉数值         | 大号指标或主视觉标题            |
| `theme.fontSize?.content`       | 阅读正文           | 随“内容”字号设置缩放            |
| `theme.fontSize?.code`          | 等宽代码块         | 随“代码”字号设置缩放            |
| `layout.compact`                | 内边距和堆叠       | 在移动端和较窄的窗口中为 `true` |
| `layout.platform`               | 特定于平台的行为   | `ios`、`android` 或 `web`       |

不要写死 `#000`、`#fff` 或 React Native 的默认文字颜色。主要文字使用 `foreground`。标签使用 `foregroundMuted`。当 `layout.compact` 为 true 时，收紧内边距。

工作区面板和 Agent 面板接收同样的 `theme`、`layout` 以及可选的 `navigation` 字段。

## 贡献主题 {#contribute-a-theme}

`addTheme` 向 **设置 → 外观** 添加一个浅色或深色主题，按其 `name` 列在内置主题之下。主题是数据，因此不需要组件文件：

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  client.addTheme({
    id: "mocha",
    name: "Catppuccin Mocha",
    appearance: "dark",
    colors: {
      background: "#1e1e2e",
      foreground: "#cdd6f4",
      raised: "#313244",
      control: "#45475a",
      border: "#45475a",
      accent: "#cba6f7",
      mutedForeground: "#a6adc8",
      ring: "#6c7086",
      sidebar: "#181825",
      sidebarHover: "#313244",
      sidebarSelected: "#45475a",
      surface3: "#45475a",
      surface4: "#585b70",
      foregroundExtraMuted: "#7f849c",
    },
  });
  return () => {};
}
```

每种颜色都是十六进制字符串；其他格式会导致加载失败。Paseo 会把调色板扩展为内置深色主题所使用的完整令牌集合，因此贡献的主题无需逐一列出，就能覆盖面板、菜单、diff、状态颜色和终端。

| 颜色                   | 用作                                                            |
| ---------------------- | --------------------------------------------------------------- |
| `background`           | 应用、工作区和终端的背景                                        |
| `foreground`           | 主要文字、终端前景色和光标                                      |
| `raised`               | 卡片和弹出框                                                    |
| `control`              | 输入框、次要填充，以及未设置 `sidebar` 时浅色主题的侧边栏       |
| `border`               | 边框                                                            |
| `accent`               | 按钮、选中和焦点。可选；省略时使用 `foreground`。               |
| `mutedForeground`      | 次要文字                                                        |
| `ring`                 | Web 上的键盘焦点轮廓，以及终端的亮黑色                          |
| `sidebar`              | 侧边栏背景。可选；深色主题默认为 `background`，浅色为 `control` |
| `sidebarHover`         | 可选的侧边栏行悬停背景                                          |
| `sidebarSelected`      | 可选的侧边栏行选中背景                                          |
| `surface3`             | 可选的消息气泡、次要按钮和芯片中性填充                          |
| `surface4`             | 可选的轨道和其他状态的较强中性填充                              |
| `foregroundExtraMuted` | 可选的三级文字颜色，包括侧边栏时间戳                            |

可选覆盖颜色按原值使用。省略的状态、填充和三级文字颜色分别由调色板推导。覆盖颜色时，请确保它与对应的背景或文字有足够对比度。

`sidebar` 和以上五个覆盖颜色需要 Paseo 0.16.0 或更高版本。较旧的应用会拒绝包含未知颜色的主题，该插件的其他贡献也会随之加载失败，因此使用其中任何一个时请提高 `requirements.paseo`。

`appearance` 为 `"light"` 或 `"dark"`。Paseo 用它选择对应的表面、状态、diff、语法高亮、终端和阴影的推导方式。

同一时间只有一个贡献的主题处于启用状态。选择一个主题会保存这项选择；如果之后插件被停用或移除，Paseo 会退回到默认主题，而不会让应用失去配色。

主题需要一个支持它们的宿主。在 `addTheme` 之前发布的客户端无法执行该客户端入口，并会报告 `client.addTheme is not a function`。请更新客户端。

## 设置界面 {#settings-screens}

在 `index.client.tsx` 中用 `client.addSettingsScreen({ id, title, icon, Component })` 注册一个组件。之后，**插件** 中该插件的页面会内联显示你的第一个界面。注册多个界面时，设置页面会按注册顺序为每个界面显示一个标签页，使用其 `title` 和 `icon`；只有一个界面时不显示标签页。页面标题显示 manifest 中的 `name`；没有 `name` 时显示插件 ID，且从不包含界面标题。`id` 在同一次安装中唯一；`icon` 可以是任意一种[图标](#icons)形式。注册返回一个幂等的移除函数，插件销毁时会移除剩余的界面。

调用 `client.openSettings(id)` 或 Command Center 回调中的 `openSettings(id)` 可以打开你自己的某个界面。即使多台主机安装了同一个插件，每次安装也有各自的值和路由。

该组件接收 `PluginSurfaceProps`。旧版应用不会向设置界面传入 `navigation`，缺少它时请隐藏依赖它的操作。标题栏、返回导航、安全区域、滚动以及居中的设置栏由 Paseo 负责。紧凑的窗口会推入一个全屏的详情页；较宽的窗口会保留设置侧边栏。请在这个框架内用 React Native 组件渲染内容。被停用或移除的插件会留下一个“不可用”界面，其返回导航仍然可用。

### 具名 UI 组件 {#named-ui-components}

从 `@getpaseo/plugin/client/ui` 导入设置组件。它们可以配合你自己的状态和 RPC 使用；不需要表单包装或存储绑定。

```tsx
import { useState } from "react";
import { SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";

export function DisplaySettings() {
  const [visible, setVisible] = useState(true);
  return (
    <SettingsSection title="Display">
      <SettingsCard>
        <SettingsSwitch label="Show metadata" value={visible} onValueChange={setVisible} />
      </SettingsCard>
    </SettingsSection>
  );
}
```

| 组件              | 属性与行为                                                                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `SettingsSection` | 必填 `title`、`children`；可选 `info` 提示、`trailing` 内容、`testID`。负责分区的间距和标题。                                |
| `SettingsCard`    | `children`，可选 `testID`。负责卡片表面以及直接子元素之间的分隔线。请为映射生成的行提供稳定的 React key。                    |
| `SettingsRow`     | 必填 `label`；可选 `hint`、`error`、`children`、`testID`。用于包裹任何自定义控件或内容。                                     |
| `SettingsSwitch`  | 行属性，外加必填的 `value: boolean`、`onValueChange`；可选 `disabled`。                                                      |
| `SettingsSelect`  | 行属性，外加必填的字符串 `value`、`options: { label, value }[]`、`onValueChange`；可选 `disabled`。使用 Paseo 的自适应菜单。 |
| `SettingsInput`   | 行属性，外加必填的 `onChangeText`；可选 `initialValue`、`placeholder`、`disabled`、`secureTextEntry`、`ref`。                |
| `SettingsAction`  | 行属性，外加必填的 `actionLabel`、`onPress`；可选 `disabled`。                                                               |

`SettingsInput` 负责正在编辑中的文本。`initialValue` 在挂载时为它提供初始值。它的 ref 提供 `focus()`、`blur()`、`getText()` 和 `replaceText(text)`，用于显式的编程式修改。在用户保存之前，请把草稿文本保留在持久化值之外。自定义的预览和控件可以放在这些组件旁边或内部。

### 持久化的值 {#persisted-values}

在 `shared/` 中定义一个设置文档：

```ts
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const preferences = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  schema: z.object({ showMetadata: z.boolean().default(true) }),
});
```

在 `index.server.ts` 中、返回清理函数之前注册它。返回的句柄让服务端代码可以读取该文档并响应变化。使用自己数据的界面可以只保留在客户端。

```ts
export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);

  settings.subscribe((next) => {
    if (next.status === "ready") {
      console.log("Settings changed", next.revision);
    }
  });

  return () => {};
}
```

| 定义字段                       | 契约                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `id`                           | 匹配 `[a-z][a-z0-9_-]*` 的小写标识符；在同一次安装中唯一。                                                              |
| `scope`                        | 必填 `"host"` 或 `"device"`。主机文档由授权客户端共享。设备文档以插件安装和设置 ID 为键保存在当前设备上，用于布局偏好。 |
| `version`                      | 必填的正整数，描述 schema 的版本，与写入修订号无关。                                                                    |
| `schema`                       | JSON 值的 Zod schema。请提供默认值，使解析 `{}` 能得到一份完整的文档。                                                  |
| `migrate(values, fromVersion)` | 可选的同步或异步函数，从较旧的存储版本转换。它的输出必须通过当前的 schema。                                             |

在任何贡献的组件中调用 `useSettings(preferences)`。它返回一个可区分的状态：

| `status`  | 可用的数据                                     |
| --------- | ---------------------------------------------- |
| `loading` | 读取尚未完成；不要把默认值当作已保存的值渲染。 |
| `ready`   | 带类型的 `values` 和一个不透明的 `revision`。  |
| `invalid` | `error` 和 `revision`；存储的数据会被保留。    |
| `error`   | 读取或连接产生的 `error`。                     |

服务端句柄提供 `read()` 和 `subscribe()`。`read()` 返回与客户端 hook 相同的 `ready` 或
`invalid` 状态，包括不透明的修订号。`subscribe()` 返回一个清理函数，并在每次成功保存、重置或迁移之后
收到新的 `ready` 状态。无效的写入和修订冲突不会通知订阅者。监听器的失败只会被记录，不会把已提交的写入
变成保存失败。

```ts
const current = await settings.read();
if (current.status === "ready") {
  // Use current.values and current.revision.
}
```

每种状态还提供 `saving`、`saveError` 以及以下操作：

- `save(values, revision): Promise<boolean>` 校验并保存一份完整的文档。校验失败、冲突或传输失败时，
  它返回 `false` 并设置 `saveError`；它不会抛出错误。
- `reset(): Promise<boolean>` 使用 hook 加载的修订号，显式地把文档替换为 schema 默认值。它可以用来
  从无效的存储数据中恢复。
- `reload(): Promise<void>` 清除保存错误并重新读取。草稿由你的组件负责；重新加载不会自动丢弃这份草稿。

对于即时生效的开关，把 `{ ...settings.values, showMetadata }` 和 `settings.revision` 传给 `save`。
对于草稿编辑器，在打开时同时记下值和修订号。在保存成功或用户放弃草稿之前，一直保留这个修订号。过期的
修订号会让保存被拒绝，草稿和更新后的已保存值都会被保留。

写入是原子的，并在主机上校验。已连接的客户端无需重新加载插件就能收到更新。这些值在 daemon 重启、插件
重新加载、停用和更新之后依然保留。移除一次安装会删除它的设置。重新安装同一个 ID 会从默认值开始。

缺失的文档使用 schema 默认值。无效的数据、失败的迁移以及不受支持的更新版本会产生 `invalid`，而不会
悄悄重置文件。成功的迁移只会持久化一次新版本。这些文档是普通的主机端 JSON，而不是凭据保险库。
设置相关的 RPC 使用现有的 `daemon.manage` 权限来执行插件。

完整的[设置示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/settings)
包含即时生效的控件、带校验的草稿编辑器、自定义内容以及 Command Center 导航。

## 工作区面板 {#workspace-panels}

使用 `addWorkspacePanel` 注册工作区面板，使用 `addAgentPanel` 注册 Agent 面板。
两者与[文件面板](#file-panels)使用相同的面板契约。

`client/review.tsx`：

```tsx
import { type PluginAgentPanelProps, useAgent, useWorkspace } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";

export function ReviewPanel({ theme, layout, workspaceId, params }: PluginAgentPanelProps) {
  const workspaceName = useWorkspace(workspaceId, (workspace) => workspace.name);
  const agent = useAgent(params.agentId, ({ id, title }) => ({ id, title }));
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
      },
      title: { color: theme.colors.foreground },
      detail: { color: theme.colors.foregroundMuted },
    }),
    [theme, layout.compact],
  );
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>{workspaceName}</Text>
      <Text style={styles.detail}>{agent?.title ?? agent?.id}</Text>
    </View>
  );
}
```

`index.client.tsx`：

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ReviewPanel } from "./client/review";

export default function contribute(client: PluginClientContext) {
  client.addAgentPanel({
    id: "review",
    title: "Review",
    icon: "Scan",
    locations: ["workspace", "explorer"],
    Component: ReviewPanel,
  });
  return () => {};
}
```

`addWorkspacePanel` 和 `addAgentPanel` 的字段：

| 字段        | 是否必填 | 含义                                                                                                                          |
| ----------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`        | 是       | 插件内部的面板 ID。                                                                                                           |
| `title`     | 是       | 工作区标签页的标题。                                                                                                          |
| `icon`      | 是       | Lucide 名称、`{ svg }` 或组件。参见[图标](#icons)。                                                                           |
| `locations` | 否       | `workspace` 和/或 `explorer`。默认为 `workspace`。                                                                            |
| `minWidth`  | 否       | 在桌面端 Explorer 中显示时的最小宽度（像素，必须为正有限数）。在移动端浮层中忽略，并受主工作区至少保留 360px 宽度的上限约束。 |
| `params`    | 否       | 用于验证扁平 `string \| number \| undefined` 调用方输入的 Zod schema（`addAgentPanel` 由宿主自动附加 `agentId`）。            |
| `identity`  | 否       | `(params) => string` 合并键函数。相同键复用同一标签页；省略时按工作区（或按 `agentId`）只保留一个标签页。                     |
| `Component` | 是       | 接收 `PluginWorkspacePanelProps<Params>` 或 `PluginAgentPanelProps<ExtraParams>` 的 React Native 组件。                       |

每个面板都接收 `PluginPanelProps<Params>`，包含 `theme`、`host`、`layout`、`navigation`、`openScreen`、
`workspaceId`、只读的 `params`、`revision` 和 `tab`：

- **`params`** 是调用方传入的只读输入和重定向提示，由面板的 `params` schema 验证。工作区面板默认为空对象 `{}`；Agent 面板始终在任意 schema 字段之外包含必填的 `agentId: string`。如果面板的 `params` schema 拒绝 `{}`，它不会出现在无参标签页启动器中。
- **`identity(params)`** 控制标签页合并。省略时，工作区面板每个工作区保留一个标签页，Agent 面板每个 `agentId` 保留一个标签页。提供时，相同键的打开会合并到同一标签页，不同键会打开独立标签页；未包含在 `identity(params)` 中的参数仅作为重定向提示。
- **`revision`** 每次通过 `workspaceLayout.open`（`"reveal"` 或 `"background"`）向同一标签页传递或重发 params 时都会递增，即使值与上次相同。
- **`tab.state`** 是面板自身拥有的持久化不透明 JSON（不能通过 `workspaceLayout.open` 传入），在原地更新 `params`、`revision` 递增和应用重载后仍会保留。`tab.id` 是该标签页在[工作区布局](#workspace-layout)中的 ID。它需要 Paseo 0.19.0 或更高版本。
- **`openScreen({ screenId, params })`** 在该面板所属主机上打开此插件的某个界面，未知的界面 ID 会抛出错误；面板上的 `openScreen` 需要高于 0.19.1 的 Paseo 应用，请在 [`requirements.app`](#requirements) 中声明应用版本要求，或在旧版应用上先检查 `typeof openScreen === "function"`。

```tsx
const prParams = z.object({
  prNumber: z.number(),
  commentId: z.string().optional(), // excluded from identity -> retargeting hint
});

client.addWorkspacePanel({
  id: "pr",
  title: "Pull Request",
  icon: "GitPullRequest",
  params: prParams,
  identity: (p) => String(p.prNumber),
  Component({ params, revision, tab }) {
    // params is Readonly<{ prNumber: number; commentId?: string }>
    return null;
  },
});
```

`tab.setModified(boolean)` 标记未保存的更改，并在关闭前询问。`tab.setTitle(title)` 在面板挂载期间覆盖该标签页的标题；传入 `null` 或 `""` 可恢复为面板的静态 `title`（如需兼容旧版应用，请使用 `tab.setTitle?.(title)`）。`tab.state` 是由面板定义的持久化
JSON，初始为 `undefined`；`tab.setState(value)` 替换整个值。每个标签页拥有独立状态。
Paseo 只保存状态，不解释其内容。用 `useTabState(tab, schema, defaultState)` 验证它：

```tsx
const schema = z.object({ view: z.enum(["preview", "source"]) });
const [state, setState] = useTabState(tab, schema, { view: "preview" });
// Missing or invalid persisted state returns the default.
// In an event handler, call setState({ view: "source" }).
```

从 `@getpaseo/plugin/client` 导入 `useTabState`，从 `zod` 导入 `z`。setter 替换整个 JSON 值。
标签页恢复和应用重新加载后，状态仍然保留。

`tab.state` 的值变化时，`tab` 是一个新对象，因此读取 `tab.state` 的组件会在改变该值的写入之后重新渲染。写入与当前原始类型状态相等的值则不会。`tab.setModified`、`tab.setTitle` 和 `tab.setState` 始终保持不变，因此你可以解构它们（`const { setTitle } = tab`），并将它们列入 effect 的依赖项，而不会在状态写入时重新运行 effect。

统一属性、`addAgentPanel` 和 `useTabState` 需要 Paseo 0.13.0 或更高版本。

**已弃用，将在 2027-04-23 之后移除**：0.12 面板的 `context` 和顶层 `agentId` 属性、
`addWorkspacePanel({ context: "workspace" })` 以及 `addWorkspacePanel({ context: "agent" })`
仍然有效。省略工作区的 `context`，用 `addAgentPanel` 注册 Agent 面板，并读取 `params.agentId`。

用 `useWorkspace(workspaceId, selector)` 和 `useAgent(params.agentId, selector)` 读取缓存的状态。selector 是必填的。Paseo 对它的结果做浅比较，因此选择 `{ name, status }` 时，无关字段的变化不会触发重新渲染。在一次调用中选择组件渲染的所有字段；不要选择整个快照。

当记录不可用时，两个 hook 都返回 `null`。否则它们会针对规范化的客户端状态同步运行。快照 DTO 及其嵌套值都是深度只读的，并在运行时被冻结。不要调用插件 RPC 来获取当前的工作区或 Agent。可选的或特定于厂商的补充数据，请在组件渲染之后再获取。

工作区快照字段：

| 字段                 | 类型                                                                           |
| -------------------- | ------------------------------------------------------------------------------ |
| `id`                 | `string`                                                                       |
| `projectId`          | `string \| null`                                                               |
| `projectDisplayName` | `string \| null`                                                               |
| `projectRootPath`    | `string \| null`                                                               |
| `directory`          | `string`                                                                       |
| `projectKind`        | `"git" \| "non_git" \| "directory" \| null`                                    |
| `kind`               | `"directory" \| "local_checkout" \| "checkout" \| "worktree"`                  |
| `name`               | `string`                                                                       |
| `title`              | `string \| null`                                                               |
| `status`             | `"needs_input" \| "failed" \| "running" \| "waiting" \| "attention" \| "done"` |
| `statusEnteredAt`    | ISO 时间戳或 `null`                                                            |
| `archivingAt`        | ISO 时间戳或 `null`                                                            |
| `diffStat`           | `{ additions: number; deletions: number } \| null`                             |
| `parentWorkspace`    | `WorkspaceRef \| null`                                                         |
| `metadata`           | `Readonly<Record<string, JsonValue>>`                                          |

工作区可以不属于任何项目。此时它的 `project` 引用和 `project*` 字段为 `null`。

Agent 快照字段：

| 字段                 | 类型                                                           |
| -------------------- | -------------------------------------------------------------- |
| `id`                 | `string`                                                       |
| `workspaceId`        | `string`                                                       |
| `provider`           | `string`                                                       |
| `status`             | `"initializing" \| "idle" \| "running" \| "error" \| "closed"` |
| `backgroundWork`     | `{ count: number }`                                            |
| `background`         | `boolean`                                                      |
| `createdAt`          | ISO 时间戳                                                     |
| `updatedAt`          | ISO 时间戳                                                     |
| `lastActivityAt`     | ISO 时间戳                                                     |
| `title`              | `string \| null`                                               |
| `cwd`                | `string`                                                       |
| `model`              | `string \| null`                                               |
| `currentModeId`      | `string \| null`                                               |
| `thinkingOptionId`   | `string \| null`                                               |
| `requiresAttention`  | `boolean`                                                      |
| `attentionReason`    | `"finished" \| "error" \| "permission" \| null`                |
| `parentAgentId`      | `string \| null`                                               |
| `labels`             | `Record<string, string>`                                       |
| `metadata`           | `Readonly<Record<string, JsonValue>>`                          |
| `lastUsage`          | `Readonly<AgentUsage> \| null`                                 |
| `sessionMetrics`     | `readonly Readonly<AgentMetric>[]`                             |
| `pendingPermissions` | `readonly AgentPermissionRequest[]`，每一层都只读              |

`backgroundWork.count` 是 Agent 在回合结束后仍在运行的 shell 和监视器数量，没有时为 `0`。Agent 可能处于 `idle` 且 `attentionReason: "finished"`，同时这些工作仍在运行，因此请按插件的需要组合这些字段：

```tsx
const busy = useAgent(
  agentId,
  (agent) => agent.status === "running" || agent.backgroundWork.count > 0,
);
if (busy === null) return null; // Agent 不可用。
```

要列出或停止这些工作本身，使用 [`paseo.agents.ref(id).backgroundWork`](/docs/reference/sdk#agent-handle)。

[后台 Agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent) 的 `background` 为 `true`，它是不出现在标签页、列表和提醒中的辅助 Agent，在创建时确定。后台工作区中的 Agent 除非本身以后台 Agent 创建，否则 `background` 为 `false`；要判断工作区，读取工作区自己的 `background`。`backgroundWork` 和 `background` 需要 Paseo 0.16.0 或更高版本。

`lastUsage` 是 Provider 最近一次报告的令牌、费用和上下文窗口数值。Provider 报告之前为 `null`，其中每个数值都是可选的。`sessionMetrics` 是 Provider 自己的 `{ label, value, tone? }` 行，已按显示格式处理好。`pendingPermissions` 是等待回应的请求，用 [`paseo.agents.ref(id).respondToPermission`](/docs/reference/sdk#agent-handle) 回应。没有内容时两个列表都为空。待处理的请求是冻结的，排序或回传其中的列表前请先复制，例如 `updatedPermissions: [...request.suggestions]`。接收单个请求的辅助函数可将参数类型写为 `PluginAgentSnapshot["pendingPermissions"][number]`，它同样接受 `AgentPermissionRequest`。这三个字段需要高于 0.22.4 的 Paseo 应用；旧版应用不会提供它们，请设置 [`requirements.app`](#requirements)，或用 `?.` 读取。`AgentUsage`、`AgentMetric`、`AgentMetricTone`、`AgentPermissionRequest` 和 `AgentPermissionResponse` 从 `@getpaseo/plugin` 导入。

标签页的焦点、拆分、关闭、持久化、查询状态、API/RPC Provider 以及渲染错误边界都由 Paseo 负责。如果恢复的标签页所对应的插件、面板、上下文、工作区或 Agent 不可用，该标签页会保持打开并显示“不可用”消息，而不会让工作区崩溃。

## 工作区布局 {#workspace-layout}

插件通过 `PluginWorkspaceLayout` 句柄读取并编排本客户端上某个工作区的窗格和标签页。编排不等于导航：
任何方法都不会改变用户所在的屏幕。要在编排之后显示该工作区，请在组件中调用
`navigation.openWorkspace({ workspaceId })`。需要 Paseo 0.19.0 或更高版本。

| 你所在的位置                                   | 如何获得句柄                                       |
| ---------------------------------------------- | -------------------------------------------------- |
| 组件                                           | `useWorkspaceLayout(workspaceId)`                  |
| 工作区或 Agent 命令（Command Center 或斜杠）   | 上下文中的 `workspaceLayout`，已绑定到 `workspace` |
| 其他客户端代码，例如标题栏按钮或 Composer 标签 | `client.workspaceLayout(workspaceId)`              |

对同一个工作区，它们返回同一个句柄。

这个命令把 Agent 的聊天打开在左侧，把审查面板打开在右侧：

```ts
client.addCommandCenterItem({
  id: "review-layout",
  title: "Review layout",
  icon: "Columns2",
  context: "agent",
  onSelect({ workspaceLayout, agent }) {
    const chat = workspaceLayout.open({ panelId: "paseo/agent", params: { agentId: agent.id } });
    workspaceLayout.open(
      { panelId: "review", params: { agentId: agent.id } },
      {
        // 手机把聊天显示在工作区上方时，`paneId` 为 null，此时没有可分屏的窗格。
        placement: chat.paneId
          ? { type: "split", paneId: chat.paneId, side: "right", size: 0.4 }
          : undefined,
      },
    );
  },
});
```

[工作区布局示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/workspace-layout)
包含这个命令、一个 `/aside` 斜杠命令，以及一个跟随当前焦点文件的大纲面板。

### 打开和编排标签页 {#open-and-arrange-tabs}

| 方法                                      | 效果                                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `open(target, options?)`                  | 打开一个已注册的面板，并返回 `{ tabId, paneId }`。                                       |
| `focus(tabId)`                            | 显示并聚焦一个已打开的标签页。                                                           |
| `close(tabId)`                            | 执行该标签页关闭按钮的操作。                                                             |
| `move(tabId, placement)`                  | 移动一个已打开的标签页，并返回 `{ tabId, paneId }`。移入隐藏的 Explorer 后它仍保持隐藏。 |
| `closePane(paneId)`                       | 关闭一个主窗格及其标签页，或隐藏 Explorer。只剩一个主窗格时不做任何事。                  |
| `explorer.show()`、`.hide()`、`.toggle()` | 显示或隐藏 Explorer。                                                                    |

`close` 和 `closePane` 会询问与关闭按钮相同的问题，并产生相同的效果。例如，关闭终端标签页会终止该终端。
当没有标签页或窗格使用该 ID 时，`focus`、`close` 和 `closePane` 不做任何事。

`target` 是 `{ panelId, params? }`。`params` 必须是键为字符串、值为 `string`、有限 `number` 或
`undefined` 的扁平对象（会按面板注册的 Zod schema 验证；无效 params 会抛出
`Panel "<id>" does not accept these params`）。默认情况下 `open` 执行显示（reveal）：如果同一面板、
同一 `identity` 键的标签页已经打开，Paseo 就在原处聚焦它、原地更新它的 `params`、保留 `tab.state` 并递增
`revision`。`placement` 只决定尚未打开的标签页放在哪里。要移动已打开的标签页，请调用 `move`。

| `placement`                              | 标签页放在哪里                                                                                                                                              |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ type: "focused" }`                    | 默认值：获得焦点的窗格；如果面板不允许放在那里，则放到面板的第一个位置。                                                                                    |
| `{ type: "pane", paneId }`               | 指定的窗格。                                                                                                                                                |
| `{ type: "beside" }`                     | 侧边窗格。Paseo 在首次使用时创建它。                                                                                                                        |
| `{ type: "split", paneId, side, size? }` | 在 `paneId` 的 `left`、`right`、`top` 或 `bottom` 新建窗格。`size` 是它在 `paneId` 原有空间中占的比例，0.1 到 0.9。省略 `size` 时，大小与在界面中分屏相同。 |
| `{ type: "explorer" }`                   | Explorer。                                                                                                                                                  |

| `intent`       | 效果                                                                                 |
| -------------- | ------------------------------------------------------------------------------------ |
| `"reveal"`     | 默认值。复用已打开的标签页，显示并聚焦它。                                           |
| `"background"` | 复用或新增标签页，不抢占焦点。                                                       |
| `"new"`        | 新增一个标签页。对 Agent、终端、浏览器、Changes 和 Files，其行为与 `"reveal"` 相同。 |

当面板未注册、面板拒绝 params、面板不允许该位置、窗格不存在，或窗格无法继续拆分时，`open` 会抛出错误。
对于相同的位置错误以及未打开的标签页，`move` 会抛出错误。你自己的面板在入口函数返回之后才完成注册，
因此请在回调或组件中调用 `open`。

当本客户端在插件所在主机上不认识该工作区时，所有会改变布局的方法都会抛出
`PluginWorkspaceUnavailableError`，包括该主机的工作区尚未加载完成的时候。

### 面板 ID {#panel-ids}

面板 ID 是 `<pluginId>/<panelId>`。不带前缀的 ID 表示你自己的面板。读取时总是返回完整形式。未提供
`params` schema 时，工作区面板接受 `{}`，Agent 面板接受 `{ agentId }`；提供 `params` 时，面板接受该
schema 的扁平字段（Agent 面板同时包含 `agentId`）。

Paseo 自带的面板使用 `paseo` 命名空间：

| 面板 ID              | 显示内容             | Params                           | 位置                |
| -------------------- | -------------------- | -------------------------------- | ------------------- |
| `paseo/agent`        | Agent 的聊天         | `{ agentId }`                    | workspace、explorer |
| `paseo/subagent`     | Provider 的 subagent | `{ parentAgentId, subagentId }`  | workspace、explorer |
| `paseo/terminal`     | 终端                 | `{ terminalId }`                 | workspace、explorer |
| `paseo/browser`      | 浏览器标签页         | `{ browserId }`                  | workspace           |
| `paseo/file`         | 文件                 | `{ path, lineStart?, lineEnd? }` | workspace、explorer |
| `paseo/diff`         | 工作区 diff          | 无                               | workspace、explorer |
| `paseo/commit-diff`  | 单个提交的 diff      | `{ sha }`                        | workspace、explorer |
| `paseo/pull-request` | 工作区的 PR          | 无                               | workspace、explorer |
| `paseo/changes`      | Changes 树           | 无                               | explorer            |
| `paseo/files`        | 文件树               | `{ reveal? }`                    | explorer            |

- `path` 相对于工作区目录，或者是绝对路径。`lineEnd` 需要同时提供 `lineStart`，且不能小于它。
- `reveal` 是工作区内要展开并选中的路径。它是相对路径，且不含 `..`。读取时不会返回它。
- `paseo/new_tab`、`paseo/draft` 和 `paseo/setup` 会出现在读取结果中。`open` 无法打开它们。

### 读取布局 {#read-the-layout}

`get()` 返回当前状态：

| 字段            | 含义                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `panes`         | 按阅读顺序排列的可见窗格：`{ id, kind, tabIds, activeTabId }`。`kind` 是 `main` 或 `explorer`。Explorer 仅在显示时列出。 |
| `tabs`          | 所有已打开的标签页，包括隐藏 Explorer 中的标签页：`{ id, paneId, panelId, params, locations, title, modified }`。        |
| `focusedPaneId` | 获得焦点的主窗格。Explorer 从不获得焦点；要了解它显示的内容，请读取它的 `activeTabId`。                                  |
| `focusedTabId`  | 焦点窗格的当前标签页，或手机上覆盖在工作区之上显示的标签页。                                                             |
| `explorer`      | `{ visible }`。                                                                                                          |

对于本客户端不认识的工作区，`get()` 返回空列表、`null` ID 和隐藏的 Explorer。在布局发生变化之前，`get()` 返回同一个对象。
`subscribe(listener)` 在布局变化后调用 `listener({ type: "changed" })`，并返回取消订阅函数。插件停止时，Paseo
会释放尚存的订阅。

在组件中，给 `useWorkspaceLayout` 传一个选择器。当选中的内容变化时（浅比较），组件重新渲染：

```tsx
const path = useWorkspaceLayout(workspaceId, (state) => {
  const focused = state.tabs.find((tab) => tab.id === state.focusedTabId);
  return focused?.panelId === "paseo/file" ? String(focused.params.path) : null;
});
```

面板通过 `tab.id` 找到自己的标签页，例如 `workspaceLayout.close(tab.id)`。

### 手机和触屏平板 {#phones-and-touch-tablets}

手机和触屏平板只显示一个主窗格，因此 `pane`、`beside` 和 `split` 都指这个窗格。同一份代码无需判断即可在所有布局上运行。

在手机上：

- 打开到主窗格的文件、subagent 或子 Agent 聊天会覆盖在工作区之上显示。它的 `paneId` 是 `null`。
- Explorer 覆盖整个屏幕。整个应用只有一个 Explorer 浮层和一个 Agent 列表，它们覆盖在屏幕上的那个工作区之上。

对不在屏幕上的工作区，布局命令只改变该工作区的布局，不会打开或关闭屏幕上的任何内容。标签页仍会在该工作区内被选中。`close`
和 `closePane` 仍会像 UI 一样先询问用户。

- 在手机上调用 `navigation.openWorkspace` 之后，Explorer 处于关闭状态，你打开的标签页已在其中被选中。请在工作区显示到屏幕上之后再调用
  `explorer.show()`，例如在用户于该工作区运行的命令中调用。
- 在手机上，`get().explorer.visible` 反映的是整个应用唯一的浮层，与屏幕上是哪个工作区无关。

### 编排你创建的内容 {#arrange-what-you-create}

先创建全部内容。然后在布局调用之间不插入任何 `await` 地进行编排，这样用户无法在中途改变布局。

```ts
async onSelect({ paseo, workspace, workspaceLayout }) {
  const ref = paseo.workspaces.ref(workspace.id);
  const [agent, terminal] = await Promise.all([
    ref.agents.create({ config: { provider: "codex/gpt-5.5" }, prompt: "Run the tests" }),
    ref.terminals.create({ name: "tests" }),
  ]);
  workspaceLayout.open({ panelId: "paseo/agent", params: { agentId: agent.id } });
  const tests = workspaceLayout.open({ panelId: "paseo/terminal", params: { terminalId: terminal.id } });
  workspaceLayout.move(tests.tabId, { type: "beside" });
},
```

对于新终端和没有父级的新 Agent，Paseo 会自行添加标签页。这可能发生在你的 `open` 运行之前，而 `open` 会让已打开的标签页留在原处。
要把这样的标签页放到指定位置，请调用 `move`。用 `parent` 创建的子 Agent 不会自动获得标签页。

## 文件面板 {#file-panels}

注册一个组件，把文件渲染为文件标签页的主体。组件会收到所选主机上该文件的句柄，远程主机也一样。由组件读取文件、显示自己的加载状态，并在用户编辑时写回文件。面板报告有未保存更改时，标签页会显示一个圆点。

```tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { PdfPanel } from "./client/pdf-panel";

export default function contribute(client: PluginClientContext) {
  return client.addFilePanel({
    id: "pdf",
    title: "PDF",
    icon: "FileText",
    files: { extensions: ["pdf"] },
    Component: PdfPanel,
  });
}
```

`addFilePanel` 接收一个 `PluginFilePanelContribution`，并返回一个幂等的清理函数。客户端入口被卸载时，Paseo 也会移除该注册。

| 字段        | 必填 | 含义                                                                                                                          |
| ----------- | ---- | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`        | 是   | 插件内唯一的 ID，匹配 `^[a-z][a-z0-9-]*$`。                                                                                   |
| `title`     | 是   | 显示在选择器、**打开方式…** 菜单和 **设置 → 聊天与面板 → 文件** 中的非空标签。                                                |
| `icon`      | 是   | Lucide 名称、`{ svg }` 或组件。参见[图标](#icons)。                                                                           |
| `files`     | 是   | `{ extensions: readonly string[]; filenames?: readonly string[] }`。                                                          |
| `minWidth`  | 否   | 在桌面端 Explorer 中显示时的最小宽度（像素，必须为正有限数）。在移动端浮层中忽略，并受主工作区至少保留 360px 宽度的上限约束。 |
| `Component` | 是   | 接收 `PluginFilePanelProps` 的组件。                                                                                          |

扩展名不带前导点，匹配时不区分大小写。文件名按完整的 basename 匹配，区分大小写。选择器不包含路径、glob 或通配符。只按文件名选择时，请使用 `extensions: []`。至少需要一个扩展名或文件名。

### 文件面板属性 {#file-panel-props}

`PluginFilePanelProps` 包含[主题和布局](#theme-and-layout)中介绍的通用属性 `theme`、`host`、`layout` 和可选的 `navigation`，另外还有：

| 属性          | 类型                                     | 含义                                                                                                                                                                                                                                             |
| ------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workspaceId` | `string`                                 | 包含该文件标签页的工作区。                                                                                                                                                                                                                       |
| `params`      | `PluginFilePanelParams`                  | 打开请求提供的只读 `path`、`lineStart?` 和 `lineEnd?`。                                                                                                                                                                                          |
| `revision`    | `number`                                 | 每次向该标签页重新发送 params 时递增，即使是同一行。                                                                                                                                                                                             |
| `file`        | `PluginFile`                             | 从 `params.path` 解析的文件能力；标签页显示该文件期间保持不变。                                                                                                                                                                                  |
| `tab`         | `PluginTab`                              | `setModified`、`setTitle`、持久化的自定义 `state` 和 `setState`。参见[工作区面板](#workspace-panels)。                                                                                                                                           |
| `openScreen`  | `(input: PluginOpenScreenInput) => void` | 在该面板所属主机上打开此插件的某个界面：`{ screenId, params? }`。未知的界面 ID 会抛出错误。需要高于 0.19.1 的 Paseo 应用；请在 [`requirements.app`](#requirements) 中声明应用版本要求，或在旧版应用上先检查 `typeof openScreen === "function"`。 |

Paseo 在知道文件存在及其大小后就会挂载你的面板，不会先读取文件。`file` 对象保持不变，它的 stat 字段保存 Paseo 已知的最新版本。请在渲染时读取这些字段；它们变化时不会重新渲染你的面板。面板要通过 `watch` 监听器，或 `useFileText`、`useFileBytes`、`useFileUrl` 引起的重新渲染，得知它们已变化：

| 成员                             | 含义                                                                          |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `path`、`name`、`extension`      | 主机上的绝对路径、basename，以及不带点的小写扩展名（没有时为 `""`）。         |
| `size`、`modifiedAt`、`mimeType` | 以字节计的大小、修改时间戳，以及主机报告的 MIME 类型。                        |
| `readText()`                     | 以 UTF-8 读取文件。字节顺序标记（BOM）会被去掉，并由 `writeText` 写回。       |
| `readBytes()`                    | 读取文件的字节。                                                              |
| `url()`                          | 当前字节的本地 `blob:`（Web）或 `file:`（原生）URL，供 `DocumentFrame` 使用。 |
| `writeText(text, options?)`      | 如果文件在磁盘上自该句柄上次读取或写入后没有变化，则以 UTF-8 写入文本。       |
| `writeBytes(bytes, options?)`    | 与上面相同，但写入字节。                                                      |
| `watch(listener)`                | 用 `PluginFileEvent` 调用 `listener(event)`；返回取消订阅函数。               |

`PluginFileEvent` 是 `{ type: "changed" }` 或 `{ type: "deleted" }`。请根据 `type` 分支处理；以后的版本可能会增加字段。文件被删除时，你的面板保持挂载。`watch` 会在一次读取确认文件已不存在后报告 `{ type: "deleted" }`，因此某个程序删除文件后又写回时，只会报告 `{ type: "changed" }`。被删除的文件重新出现时，会报告 `{ type: "changed" }`。

如果文件在该句柄上次读取或写入后在磁盘上发生了变化，写入会以 `PluginFileConflictError` reject。传入 `{ force: true }` 可以强制写入。文件已不存在时，无论是否传入 `force`，写入都会以 `PluginFileDeletedError` reject。句柄自己的写入不会通知它的监听器。`url()` 返回的 URL 由 Paseo 管理：在更新版本的 URL 解析完成或标签页关闭之前，它一直有效。不要用 `file.path` 拼接 daemon URL；daemon 在远程时，本地 URL 同样可用。

### 读取文件 {#read-the-file}

大多数面板通过 hook 读取文件。每个 hook 在挂载时读取，在文件于磁盘上变化时重新读取，并在重新读取期间保留当前值：

| Hook                 | 就绪状态                                 |
| -------------------- | ---------------------------------------- |
| `useFileText(file)`  | `{ status: "ready", text: string }`      |
| `useFileBytes(file)` | `{ status: "ready", bytes: Uint8Array }` |
| `useFileUrl(file)`   | `{ status: "ready", url: string }`       |

在第一次读取之前，每个 hook 还会返回 `{ status: "loading" }`；读取失败时返回 `{ status: "error", error }`。文件已删除时，`error` 是 `PluginFileDeletedError`。在内容显示到屏幕上之前，请显示 `@getpaseo/plugin/client/ui` 中的 `Loading`；它会填满面板，所以可以把它渲染在仍在布局的内容之上。

```tsx
import { type PluginFilePanelProps, useFileUrl } from "@getpaseo/plugin/client";
import { DocumentFrame, Loading } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";

export function PdfPanel({ file, theme }: PluginFilePanelProps) {
  const url = useFileUrl(file);
  if (url.status === "loading") return <Loading />;
  if (url.status === "error") {
    return <Text style={{ color: theme.colors.statusDanger }}>{url.error.message}</Text>;
  }
  return <DocumentFrame url={url.url} testID="pdf-panel" />;
}
```

### 编辑文件 {#edit-the-file}

hook 的重新读取会采用磁盘上的版本，因此下一次写入会覆盖那里发生的任何变化。持有未保存编辑的面板应只用 `readText()` 读取一次，然后自己处理 `watch`：

1. 用 `file.readText()` 读取并显示文本。
2. 每次编辑时，调用 `tab.setModified(true)`，并以防抖方式用 `file.writeText(text)` 写入。
3. 写入完成且没有更新的编辑等待写入时，调用 `tab.setModified(false)`。
4. 收到 `{ type: "changed" }` 且没有未保存内容时，重新读取。有未保存的编辑时，显示冲突，让用户重新加载或用 `{ force: true }` 覆盖。
5. 遇到 `PluginFileConflictError` 时，显示同样的冲突。
6. 收到 `{ type: "deleted" }` 或遇到 `PluginFileDeletedError` 时，告诉用户文件已不存在。

请在组件卸载之前写入待保存的编辑：用其他面板打开标签页或关闭标签页都会卸载它。如果面板报告有未保存的更改，Paseo 会在关闭标签页之前询问。[Markdown 面板](https://github.com/getpaseo/paseo/tree/main/plugin-examples/markdown-panel)示例实现了这些步骤。

### 选择与打开方式 {#selection-and-open-with}

插件面板是其选择器匹配的每个文件的候选面板，无论是文本还是二进制文件。内置面板要求主机报告的文件类型：Markdown、HTML 和 **源代码** 打开文本文件，**图片** 打开图片。Markdown 和 HTML 面板各自有文件的预览视图和源代码视图，在面板的工具栏中切换。**源代码** 是 Paseo 的编辑器，是没有其他内置面板认领的文本文件的内置面板；它从不与其他内置面板一起提供。候选面板的顺序是：认领该文件的内置面板，然后按主机目录顺序排列的插件面板，最后是没有其他内置面板认领该文件时的源代码。

记住的关联在其面板于当前主机上可用时选择该面板。否则 Paseo 打开第一个候选面板。当插件面板是多个候选面板之一且没有适用的关联时，Paseo 每次打开标签页时询问一次，询问显示在它已经打开的面板上方。只有一个候选面板的文件从不询问。安装了一个 Markdown 插件后，选择器会提供 **Markdown — Paseo** 和 **Rich Markdown — markdown-panel**。认领某个没有内置面板认领的文本扩展名的插件会与源代码竞争，所以第一次打开时会询问；单独认领某个二进制文件的插件会直接打开，不询问。

**不再询问** 会在此设备上为该扩展名记住这个选择。当某个候选面板匹配了确切的文件名时，该选择改为应用于那个 basename。不可用的关联在该主机上会被忽略，并为安装了其面板的主机保留。

用户有三种方式选择面板：第一次打开时的选择器、标签页菜单中的 **打开方式…**，以及 **设置 → 聊天与面板 → 文件**（有插件注册文件面板时显示）。打开方式会切换当前标签页，并且对于这个标签页优先于记住的关联，直到标签页被重新定向；其中的 **始终用于** 会记住当前显示的面板。从链接或搜索结果在某一行打开文件时，标签页会切换到它的内置面板，并在源代码视图中显示该行。没有候选面板的文件显示 **二进制预览不可用**；二进制文件没有源代码面板。

### DocumentFrame {#documentframe}

从 `@getpaseo/plugin/client/ui` 导入 `DocumentFrame`，用来显示 `file.url()` 或 `useFileUrl` 返回的本地文件 URL：

| 属性     | 必填 | 含义                                                                 |
| -------- | ---- | -------------------------------------------------------------------- |
| `url`    | 是   | 本地文件 URL；Web 上为 `blob:`，原生上为 `file:`。其他协议会被拒绝。 |
| `testID` | 否   | 该框架的测试标识。                                                   |

在 Web 上，挂载 iframe 之前会先检查本地 URL 的媒体类型。PDF 使用浏览器的 PDF 查看器，不加沙箱；其他所有类型，包括 HTML 和未知类型，都保持完整沙箱，不允许脚本或同源访问。原生平台使用禁用了 JavaScript、存储和后续导航的 WebView。在平台无法内联显示文档的地方，例如 Android 上的 PDF，`DocumentFrame` 会改为显示一条说明文件类型的消息，因此请在所有平台上渲染它。

内联 PDF 渲染需要 Paseo 0.13.0 或更高版本的 daemon；更早的 daemon 会把 PDF 报告为 `application/octet-stream`。

### 版本要求与示例 {#version-requirement-and-examples}

文件面板、`DocumentFrame` 和 `Loading` 需要 Paseo 0.13.0 或更高版本。请在 `paseo-plugin.json` 中声明 `"requirements": { "paseo": ">=0.13.0" }`。daemon 和应用都会检查[版本要求](#requirements)；更早的应用会在执行客户端包之前跳过它。用 `writeBytes` 写入需要 Paseo 0.13.0 或更高版本的 daemon。

完整的目录示例：

- [PDF 面板](https://github.com/getpaseo/paseo/tree/main/plugin-examples/pdf-panel)：`useFileUrl` 搭配 `Loading` 和 `DocumentFrame`。
- [Markdown 面板](https://github.com/getpaseo/paseo/tree/main/plugin-examples/markdown-panel)：打包的 CodeMirror 编辑器，只读取一次、用 `writeText` 保存并处理冲突，在原生平台上显示只读文本。

## HtmlFrame {#htmlframe}

从 `@getpaseo/plugin/client/ui` 导入 `HtmlFrame`，即可在所有平台的隔离框架中运行由智能体编写或来自第三方的 HTML。它适用于任何界面，不限于文件面板。

```tsx
import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";

const ref = useRef<HtmlFrameHandle>(null);
<HtmlFrame
  ref={ref}
  html={html}
  csp={{ resourceDomains: ["https://cdn.jsdelivr.net/npm/"] }}
  onMessage={(message) => console.log(message)}
/>;
```

| 属性                  | 含义                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `html`                | 完整文档或片段。Paseo 会在其前面加上 doctype、策略、viewport 和引导脚本。                                                               |
| `csp.resourceDomains` | 脚本、样式、图片、字体和媒体可使用的来源：`https://host[:port][/path/]`，主机可带前导 `*.`。                                            |
| `csp.connectDomains`  | fetch、XHR、WebSocket 和 EventSource 可访问的来源：`https://…` 或 `wss://…`。默认没有。                                                 |
| `autoHeight`          | 以 px 为单位的 `{ min, max }`（默认 `{ min: 80, max: 1400 }`），或 `false` 以使用 `height`。`100vh` 布局请使用 `fill` 或固定 `height`。 |
| `height`、`fill`      | 固定高度（省略 `autoHeight` 或设为 `false` 时，或搭配 `autoHeight` 作为初始高度），或填满父容器（`flex: 1`）。                          |
| `scrollEnabled`       | 是否在框架内滚动。自动高度时默认关闭（内容超过 `max` 时开启），其他情况默认开启。                                                       |
| `active`              | `false` 会在 Web 和原生平台上卸载框架，并保留与上次高度相同的占位。                                                                     |
| `onContentHeight`     | 接收 `{ height }`（页面测得的内容高度，px，未经限制）。                                                                                 |
| `onMessage`           | 页面通过 `window.parent.postMessage(value, "*")` 发送的每个 JSON 值。                                                                   |
| `onError`             | 接收带判别字段的 `HtmlFrameErrorEvent`（`type` 为 `"csp"`、`"script"`、`"message"`、`"navigation"` 或 `"load"`）和 `message`。          |
| `onLoad`、`testID`    | 加载回调和测试标识。                                                                                                                    |

`ref.postMessage(value)` 会把 JSON 值作为 `message` 事件交给页面，事件的 `source` 是 `window.parent`。两个方向每条消息上限都是 4 MB。页面加载完成之前发送的消息会先保留，待加载完成后再投递；但页面可能更晚才注册监听器，所以应让页面先发一条消息表明自己已就绪。

页面不能使用存储、Cookie、弹窗、表单、下载或导航，除 `csp` 中的来源外也没有网络。页面可以读取 `document.documentElement.dataset.paseoPlatform`，其值为 `"ios"`、`"android"` 或 `"web"`。只接受 `https` 和 `wss` 来源；仅通配符、仅协议、`http`、IP 地址和带引号的条目都会被丢弃，并通过 `onError`（`type: "csp"`）报告。浏览器无法在请求发出前阻止页面导航自身：在 Web 上，框架会被替换为空白页、清空待发消息并通过 `onError` 报告 `type: "navigation"`；在原生平台上，该导航会被拒绝。页面在框架内能读取到的任何内容，都可以发送到 `connectDomains` 中的来源，所以只列出用户已批准的来源。

**版本要求：** 早于 0.20.0 的应用不会导出 `HtmlFrame`（它为 `undefined`）。可通过 `if (HtmlFrame)` 在旧版应用中回退，或在 `paseo-plugin.json` 中把 `requirements.app`（或 `requirements.paseo`）设置为 `>=0.20.0`。

## Command Center 条目 {#command-center-items}

在 macOS 上按 **⌘K**，在 Windows 和 Linux 上按 **Ctrl+K** 打开 Command Center，然后搜索条目标题。

注册一个操作，并在回调中打开一个面板：

```tsx
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const refreshReview = defineRpc({
  name: "review.refresh",
  permissions: ["workspace.write"],
  input: z.object({ agentId: z.string(), scope: z.string().optional() }),
  output: z.object({ refreshed: z.boolean() }),
});

client.addCommandCenterItem({
  id: "open-review",
  title: "Open review",
  icon: "Scan",
  keywords: ["inspect"],
  context: "agent",
  async onSelect({ paseo, rpc, workspace, agent, workspaceLayout }) {
    await paseo.workspaces.ref(workspace.id).setTitle(`Review ${agent.id}`);
    await rpc(refreshReview, { agentId: agent.id });
    workspaceLayout.open({ panelId: "review", params: { agentId: agent.id } });
  },
});
```

`addCommandCenterItem` 的字段：

| 字段       | 是否必填         | 含义                                                                            |
| ---------- | ---------------- | ------------------------------------------------------------------------------- |
| `id`       | 是               | 插件内部的条目 ID。                                                             |
| `action`   | 否               | 插件某个[操作](#actions)的 ID。该行从操作获取标题、图标和上下文，并显示其按键。 |
| `title`    | 没有 `action` 时 | 搜索结果的标题。                                                                |
| `icon`     | 没有 `action` 时 | Lucide 名称、`{ svg }` 或组件。参见[图标](#icons)。                             |
| `keywords` | 否               | 额外的 Command Center 搜索词。                                                  |
| `context`  | 没有 `action` 时 | `global`、`workspace` 或 `agent`。                                              |
| `onSelect` | 没有 `action` 时 | 对应上下文的客户端回调。                                                        |

全局条目出现在该安装所选择的主机上。只有当该主机有一个处于活动状态的缓存工作区时，工作区条目才会出现。只有当获得焦点的工作区标签页是一个 Agent，或者是一个缓存记录属于该工作区的 Agent 上下文插件面板时，Agent 条目才会出现。缺少上下文时条目会被移除，而不是调用插件去获取上下文。

每个回调都会收到：

| 字段                   | 上下文         | 含义                                                                            |
| ---------------------- | -------------- | ------------------------------------------------------------------------------- |
| `context`              | 全部           | 对应的判别字段。                                                                |
| `paseo`                | 全部           | 所选主机现有的 `PaseoApi`。                                                     |
| `rpc(contract, input)` | 全部           | 对此安装的 daemon 端插件处理函数的带类型调用。                                  |
| `openScreen(input)`    | 全部           | 打开此插件注册的某个界面：`{ screenId, params? }`。                             |
| `workspace`            | 工作区和 Agent | 同步的工作区快照。                                                              |
| `agent`                | Agent          | 同步的、与之匹配的 Agent 快照。                                                 |
| `workspaceLayout`      | 工作区和 Agent | `workspace` 的[窗格和标签页](#workspace-layout)。需要 Paseo 0.19.0 或更高版本。 |

未知的界面和面板 ID 会明确报错。普通的工作区、Agent、Provider 和 daemon 配置操作请使用 `paseo`。插件特有的文件系统、凭据、厂商或 daemon 本地工作请使用 `rpc`。

**已弃用，2027-05-01 之后移除**：命令上下文和 `client` 上的 `openPanel(id, options?)` 仍然可用。请改用[工作区布局](#workspace-layout)打开面板。

## 操作和键盘快捷键 {#actions}

操作是用户可以通过按键或 Command Center 执行的事情。使用 `addAction` 添加操作，使用
`addKeybinding` 为它绑定按键，并在已挂载的组件中使用 `useActionHandler` 处理它。**设置 → 快捷键**
会在插件名称下列出插件的操作，用户可以在那里修改它们的按键。需要高于 0.19.2 的 Paseo 应用。请将
[`requirements.app`](#requirements) 设置为 `>0.19.2`。

```tsx
import {
  type PluginClientContext,
  useActionHandler,
  useActionScope,
} from "@getpaseo/plugin/client";
import { Shortcut } from "@getpaseo/plugin/client/ui";

export default function contribute(client: PluginClientContext) {
  client.addAction({
    id: "open",
    title: "Open Inbox",
    icon: "Inbox",
    context: "global",
    run: ({ openScreen }) => openScreen({ screenId: "inbox" }),
  });
  client.addAction({ id: "decision.next", title: "Next decision", context: "global" });
  client.addAction({ id: "decision.submit", title: "Submit decision", context: "global" });

  client.addKeybinding({ action: "open", combo: "Mod+Shift+I" });
  client.addKeybinding({ action: "decision.next", combo: "J", when: { scope: "list" } });
  client.addKeybinding({
    action: "decision.submit",
    combo: "Mod+Enter",
    when: { scope: "decision" },
  });

  client.addCommandCenterItem({ id: "open-inbox", action: "open", keywords: ["decisions"] });
  return () => {};
}

function DecisionPanel() {
  const [submitted, setSubmitted] = useState(false);
  useActionScope("decision");
  useActionHandler("decision.submit", () => setSubmitted(true), { enabled: !submitted });
  return (
    <Pressable onPress={() => setSubmitted(true)}>
      <Text>Submit decision</Text>
      <Shortcut action="decision.submit" />
    </Pressable>
  );
}

function DecisionList({ decisions, active }: { decisions: string[]; active: boolean }) {
  const [index, setIndex] = useState(0);
  const list = useActionScope("list", { active });
  useActionHandler("decision.next", () => setIndex((current) => (current + 1) % decisions.length), {
    scope: list,
  });
  return <Text>{decisions[index]}</Text>;
}
```

[快捷键示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/shortcuts)包含一个带有两个列表和一个搜索框的界面、一个带有自己列表的弹出框，以及一个可在两个窗格中打开的面板。

### 添加操作 {#add-an-action}

`addAction` 的字段：

| 字段      | 是否必填 | 含义                                                                                                                     |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------ |
| `id`      | 是       | 插件内部 ID：用点连接的小写单词，例如 `open` 或 `decision.next`。请在各版本之间保持不变。                                |
| `title`   | 是       | 操作在 **设置 → 快捷键** 和其 Command Center 行中的名称。支持[运行时翻译](#runtime-translations)。                       |
| `icon`    | 否       | Lucide 名称、`{ svg }` 或组件，显示在其 Command Center 行中。参见[图标](#icons)。                                        |
| `context` | 是       | `global`、`workspace` 或 `agent`。它决定 `run` 收到哪种命令上下文，与 [Command Center 条目](#command-center-items)相同。 |
| `run`     | 否       | 当用户触发操作且没有已挂载的处理函数接管时运行。没有 `run` 时，操作只在有处理函数挂载时起作用。                          |

全局操作在插件的一个安装上运行。Paseo 使用活动主机上的安装。如果该主机没有此插件，Paseo 使用用户上次使用此插件的主机，然后是第一个在线主机。工作区和 Agent 操作只在活动主机上运行，并且只在该主机有活动工作区或获得焦点的 Agent 时运行。

安装在两台主机上的插件，其每个操作在 **设置 → 快捷键** 中只显示一次。一台主机离线时，操作在另一台主机上运行。

### 绑定按键 {#bind-keys}

`addKeybinding` 的字段：

| 字段         | 是否必填 | 含义                                                                                                                            |
| ------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `action`     | 是       | 此插件添加的某个操作的 ID。                                                                                                     |
| `combo`      | 是       | 按键，例如 `Mod+Shift+I`、`J`，或表示先按 G 再按 I 的 `G I`。`Mod` 在 macOS 上是 Cmd，在 Windows 和 Linux 上是 Ctrl。           |
| `id`         | 否       | 设置保存用户按键时使用的 ID。操作的第一个绑定默认使用操作的 ID。同一操作的第二个绑定必须传入自己的 ID。请在各版本之间保持不变。 |
| `when.scope` | 否       | 只有当某个已挂载的组件激活了此作用域时，按键才起作用。参见[处理操作](#handle-an-action)。                                       |

修饰键有 `Mod`、`Cmd`、`Ctrl`、`Alt` 和 `Shift`，用 `+` 与按键连接。不含 `Mod`、`Cmd`、`Ctrl` 或 `Alt` 的组合，在用户于文本框或终端中输入时，或 Command Center 打开时不起作用，按键会输入对应字母。

### 处理操作 {#handle-an-action}

从 `@getpaseo/plugin/client` 导入 `useActionScope` 和 `useActionHandler`。

`useActionScope(name, { active })` 在组件挂载且 `active` 为 `true` 时激活一个作用域。`active` 默认为 `true`。它返回一个供 `useActionHandler` 使用的句柄。

`useActionHandler(action, handler, { enabled, scope })` 让组件接管操作：

- `handler` 收到 `{ action }`。返回空值或 promise 时，它接管操作。
- 同步返回 `{ handled: false }`，把操作留给下一个处理函数，然后是 `run`。
- `enabled: false` 把操作留给下一个处理函数。
- `scope` 把处理函数绑定到 `useActionScope` 返回的作用域，使它只在该作用域激活时运行。不传时，处理函数属于组件所在的界面、面板或弹出框。传入 `null` 会关闭处理函数。

界面、面板或弹出框中的作用域和处理函数，只在以下情况下处于激活状态：

- 界面是当前打开的路由；
- 面板所在的窗格获得焦点；
- 弹出框处于打开状态。

侧边栏项和侧边栏视图、设置界面、Composer 胶囊和时间线条目都不是界面、面板或弹出框，Paseo 不会为它们激活作用域。请在界面、面板或弹出框中处理操作，或为操作提供 `run`。

当多个激活的处理函数都能接管一个操作时，最近激活的作用域中的处理函数运行。因此，在界面上打开的弹出框会在打开期间接管按键，关闭后界面重新获得按键。同一界面上的两个列表激活同一个作用域名称，只有 `active` 为 `true` 的列表接管按键。像上面的 `DecisionList` 那样，把每个列表的作用域作为 `scope` 传给它的处理函数。

对话框、菜单或 Command Center 打开时，会隐藏其下方的作用域和处理函数，操作的 `run` 仍会运行。组件在 [Modal](#modal) 中激活的作用域保持激活。

插件未添加的操作 ID 会在渲染时抛出错误。

### 显示按键 {#show-the-keys}

`@getpaseo/plugin/client/ui` 中的 `<Shortcut action="decision.submit" />` 以 Paseo 绘制自身快捷键徽标的方式绘制操作的按键。用户在设置中修改按键后，它显示新的按键。操作没有按键或设备没有硬件键盘时，它不渲染任何内容。

### 从 Command Center 运行操作 {#run-an-action-from-the-command-center}

`addCommandCenterItem({ id, action, keywords })` 添加一个运行插件某个操作的 Command Center 行。该行从操作获取标题、图标和上下文，并显示其按键。带有 `action` 的条目没有 `title`、`icon`、`context` 或 `onSelect`。

## 斜杠命令 {#slash-commands}

注册一个命令，当用户在消息 Composer 中提交 `/name args` 时，它会在 Paseo 客户端中运行。这段文本
永远不会发送给 Agent：

```ts
client.addSlashCommand({
  name: "review",
  description: "Run the review bot",
  argumentHint: "[scope]",
  context: "agent",
  async onSubmit({ args, agent, rpc, workspaceLayout }) {
    await rpc(refreshReview, { agentId: agent.id, scope: args });
    workspaceLayout.open({ panelId: "review", params: { agentId: agent.id } });
  },
});
```

| 字段           | 是否必填 | 含义                               |
| -------------- | -------- | ---------------------------------- |
| `name`         | 是       | 不带前导斜杠的命令名称。           |
| `description`  | 是       | Composer 自动补全中的描述。        |
| `argumentHint` | 是       | 显示在命令名称之后的简短用法提示。 |
| `context`      | 是       | `"workspace"` 或 `"agent"`。       |
| `onSubmit`     | 是       | 对应上下文的客户端回调。           |

`onSubmit` 接收对应的 Command Center 回调上下文以及 `args`。对于 `/review src`，`args` 是
`"src"`；Paseo 只去掉剩余部分首尾的空白，解析留给插件。自动补全行、清空输入框和错误 toast 由
Paseo 负责。它不会等待 `onSubmit`，也不会显示进行中的状态；如需显示，请使用 Composer 胶囊或面板。

优先级依次是内置客户端命令、插件命令、Provider 命令。优先级较低的冲突命令会被省略。内置别名也会占用
它们的名称。插件之间发生冲突时，按稳定的目录顺序排在前面的插件胜出。Composer 中有附件时，命令不会运行。

## Markdown 匹配器 {#markdown-matchers}

注册一个匹配器，让 Markdown 中的文本可以点按，例如 Agent 回复里的 `INC-4821`。它作用于插件所在主机的
Markdown：Agent 消息、计划和问题、Markdown 文件预览、拉取请求面板，以及你自己的
[`<Markdown>`](#markdown)。参见 [Markdown 匹配器示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/markdown-matcher)。

```ts
client.addMarkdownMatcher({
  id: "incident",
  pattern: /\bINC-\d{3,8}\b/,
  style: { color: "statusWarning", backgroundColor: "surface2" },
  onPress({ match, context, openScreen }) {
    openScreen({ screenId: "incident", params: { incident: match.text, from: context } });
  },
});
```

| 字段      | 是否必填 | 含义                                                      |
| --------- | -------- | --------------------------------------------------------- |
| `id`      | 是       | 在插件内唯一。小写字母、数字和 `-`，以字母开头。          |
| `pattern` | 是       | 符合[下述限制](#matcher-patterns)的 `RegExp`。            |
| `style`   | 否       | `color`、`backgroundColor` 和 `underline`。省略时像链接。 |
| `onPress` | 是       | 接收点按上下文。可以返回 Promise。                        |

`addMarkdownMatcher` 返回一个移除函数。

### 匹配出现在哪里 {#where-matches-appear}

- 匹配器只读正文。它跳过行内代码、代码块、链接、图片和数学公式，匹配也不能跨越格式标记，例如
  `ENG-**12**`。
- Paseo 自己的链接优先，例如 URL、文件路径和 `#123` 引用。
- 两个匹配器命中同一段文本时，按插件 ID 排在前面的插件胜出，其次是先注册的匹配器。请先注册范围更窄的
  模式。
- 匹配归哪个匹配器只由匹配到的文本决定，因此环视无法区分两个匹配器。先注册 `(?<=@)INC-\d+`
  再注册 `INC-\d+` 时，前者也会处理并设置纯文本 `INC-1` 的样式。
- 回复仍在流式输出时，位于末尾的匹配在更多文本到达之前不响应点按。
- 长按和右键点击匹配不会打开链接菜单。

### 匹配样式 {#match-style}

不设置 `style` 时，匹配看起来像链接。设置任何 `style` 都会去掉链接颜色和下划线：匹配沿用周围文字的颜色，
再加上你设置的内容。

`color` 和 `backgroundColor` 接受[主题颜色名称](#theme-and-layout)，例如 `accent` 或
`statusWarning`，因此会跟随用户的主题。`underline` 是布尔值。

### 点按上下文 {#press-context}

`onPress` 接收 `match.text`，以及与 [Command Center 条目](#command-center-items)相同的上下文。上下文
取决于文本显示的位置：

| `context`     | 文本所在位置                     | 额外提供                                |
| ------------- | -------------------------------- | --------------------------------------- |
| `"agent"`     | Agent 的聊天                     | `workspace`、`agent`、`workspaceLayout` |
| `"workspace"` | 工作区视图，例如文件预览         | `workspace`、`workspaceLayout`          |
| `"global"`    | 工作区之外的插件屏幕或侧边栏视图 | 无                                      |

[`<Markdown workspace>`](#markdown) 无论绘制在哪里，位置都取自它指定的工作区：上下文是该工作区的
`"workspace"`；当周围的 Agent 属于该工作区时是 `"agent"`。指向另一个宿主的 `WorkspaceRef` 使用那个
宿主的匹配器。

`openScreen` 和 `openSettings` 会先关闭匹配所在的弹出框、弹窗、面板或紧凑布局下的侧边栏。

读取 `workspace` 或 `agent` 之前先检查 `context`。要打开 URL，请在 `onPress` 中直接调用
[`openExternalUrl`](#external-links-and-workspace-browsers)。如果 `onPress` 抛出异常或返回被拒绝的
Promise，Paseo 会用 toast 显示错误消息。

### 匹配器模式 {#matcher-patterns}

同一个模式要在网页、桌面、iOS 和 Android 上运行，所以只能使用各平台理解一致且能快速匹配的写法。
其他写法会在注册时抛出异常，错误消息会说明要改什么。

|      | 支持                                                                                                | 不支持                                                      |
| ---- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 标志 | `i`（仅限 ASCII 字母）、`g`（忽略）                                                                 | `m`、`s`、`u`、`v`、`y`、`d`                                |
| 字符 | 字面量、`\d`、`\w`、`[A-Z0-9_-]` 这样的字符类                                                       | `.`、`\s`、`\D`、`\W`、`\S`、`[^…]`、`\p{…}`                |
| 边界 | `\b`、`\B`，以及针对单个字符或字符类的前瞻或后顾，例如 `(?<![\w-])`                                 | `^`、`$`、更长的环视                                        |
| 重复 | 字符或字符类上的 `?`、`*`、`+` 和 `{n,m}`，次数最多 64。分组上的 `?`、`{n}` 和 `{n,m}`，次数最多 16 | 惰性重复、分组上的 `*`、`+` 或 `{n,}`、重复分组嵌套重复分组 |
| 分组 | `(…)` 和 `(?:…)`，整个模式最多 32 个分支                                                            | 反向引用、空分支、可能匹配空文本的模式                      |

为了让匹配保持快速：

- 以 `\b`、后顾或固定字符开头：用 `\bENG-\d+`，不要用 `\d+-ENG`。
- 不要让无上限的重复进入它同样能匹配的文本：`\b\w+\d+` 会被拒绝。
- 开头是 `\b` 或 `\B` 时，下一项要么一定是单词字符，要么一定不是：用 `\b[A-Z]`，不要用 `\b[A-Z.]`。

Markdown 匹配器推出之前的应用没有 `addMarkdownMatcher`。请把 [`requirements.app`](#requirements)
设为包含它的版本，或在调用前检查 `client.addMarkdownMatcher`。

## 标题栏按钮 {#header-buttons}

试试[按钮示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/buttons)，它在标题栏和
Composer 中演示了操作、菜单、自定义图标和内容以及可见性更新。它会在几种模式之间切换一个标题栏按钮；
其他操作放在一个名为 Tools 的菜单中。

`client.addHeaderButton({ id, workspaceId, button })` 在工作区标题栏右侧的内置操作之前添加一个按钮。
它返回一个带有 `update(patch)` 和 `remove()` 的注册对象。

```tsx
const review = client.addHeaderButton({
  id: "review",
  workspaceId,
  button: {
    title: "Open review",
    icon: "Scan",
    label: "Review",
    behavior: {
      kind: "action",
      onPress() {
        client.workspaceLayout(workspaceId).open({ panelId: "review" });
      },
    },
  },
});

review.update({ label: "Review · 3" });
review.update({ visible: false });
review.update({ visible: true });
review.remove();
```

省略 `label` 即为只有图标的标题栏按钮。在宽布局中，菜单和弹出框会显示一个 V 形箭头。Paseo 会把多出来的
贡献移入一个共享的溢出菜单。在手机和较窄的窗口中，标题栏没有空间放置插件按钮，因此每个按钮都会成为工作区
菜单（`···`）中的一行，显示它的图标和标题；它的菜单和弹出框以该底部面板中的页面打开。位置和溢出由宿主决定。

## Composer 项 {#composer-items}

`client.addComposerItem({ id, Component })` 把一个组件放进 composer：Agent composer、为新 Agent 准备的草稿 composer，以及新建工作区界面上的 composer。`useComposer()` 读取并修改 composer 所配置的内容，`@getpaseo/plugin/client/ui` 中的 `Toggle`、`Select` 和 `Action` 负责绘制控件。

```tsx
import { useComposer, type PluginClientContext } from "@getpaseo/plugin/client";
import { Action, Select, Toggle } from "@getpaseo/plugin/client/ui";

function ReviewFlag() {
  const composer = useComposer();
  return (
    <Toggle
      title="Needs review"
      icon="Flag"
      value={composer.agent.metadata["review.needsReview"] === true}
      onValueChange={({ value }) =>
        composer.setMetadata({ "review.needsReview": value ? true : null })
      }
    />
  );
}

function Checklist() {
  const composer = useComposer();
  return (
    <Action
      title="Insert checklist"
      icon="ListChecks"
      onPress={() => composer.insertText("- [ ] Tests\n- [ ] Docs\n")}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addComposerItem({ id: "review-flag", Component: ReviewFlag });
  client.addComposerItem({ id: "checklist", Component: Checklist });
  return () => {};
}
```

`useComposer()` 返回该项所在的 composer：

| 字段或命令                                          | 含义                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `context`                                           | `"agent"` 表示运行中的 Agent，`"draft"` 表示工作区中的新 Agent，`"new-workspace"` 表示新建工作区界面。                                                                                                                                                       |
| `prompt`、`setPrompt(text)`、`insertText(text)`     | 提示词。`insertText` 会替换选区，或在光标处插入。                                                                                                                                                                                                            |
| `focus(options?)`                                   | 把光标放进这个 composer，准备输入，光标就位后完成。`selection: { start, end }` 放置光标或选中文本，为 `prompt` 中的偏移量，并限制在其长度内；省略时光标保持原位。参见[聚焦 composer](#focus-a-composer)。                                                    |
| `attachments`、`addAttachment`、`removeAttachment`  | 来自[你自己的附件来源](#add-a-composer-attachment-source)的项目。其他插件和 Paseo 自身的附件不会列出。                                                                                                                                                       |
| `agent.provider`、`model`、`mode`、`thinking`       | Agent 当前使用的配置，或草稿将要创建的配置。                                                                                                                                                                                                                 |
| `agent.options`                                     | 当前生效的 Provider 选项，包含默认值。在草稿中：创建 Agent 时将使用的选项，包含你所做的修改。                                                                                                                                                                |
| `agent.metadata`                                    | Agent 的[元数据](#metadata)。在新建工作区中是第一个 Agent 的元数据。                                                                                                                                                                                         |
| `setProvider`、`setModel`、`setMode`、`setThinking` | 返回 Promise。`setProvider` 会像 Provider 选择器一样重置模型。在 `context: "agent"` 下（运行中的 Agent 保持其 Provider）以及主机不提供该 Provider 时会被拒绝。`setModel` 和 `setThinking` 原样传递该值；对运行中的 Agent，Provider 拒绝时 Promise 会被拒绝。 |
| `setOptions(patch)`、`setMetadata(patch)`           | 顶层键替换，`null` 删除该键。草稿中设置的元数据在创建 Agent 时发送，发送提示词后清空。                                                                                                                                                                       |

同一个调用在每个 composer 中行为一致，插件不需要选择 composer 的实现。在运行中的 Agent 上调用 `setMetadata` 需要支持元数据的主机；主机过旧时，Promise 会以 “Update the host to use metadata.” 拒绝。

`Toggle` 接收 `value` 和 `onValueChange({ value })`。`Select` 接收 `value`、`options`（`{ value, label, description? }`）和 `onValueChange({ value })`。`Action` 接收 `onPress(event)`。三者都接收 `title`、`icon`（[Lucide 名称、SVG 或组件](#icons)）和 `disabled`。回调可以返回 Promise：在它完成之前控件保持禁用，被拒绝时 Paseo 会像对待自身控件一样，以错误提示向用户显示。控件的位置由 Paseo 决定：composer 空间足够时显示在工具栏中，不够时（手机上始终如此）成为 composer 溢出面板中的一行。`Select` 会就地打开列表，而不是替换面板中的行。`Component` 如果渲染这些控件以外的内容，会在其所在位置绘制；在溢出面板中，该位置就是面板。

每个命令都按运行时 composer 的当前状态执行，而不是按创建回调的那次渲染，所以 `await composer.setProvider("codex")` 之后再 `await composer.setModel("gpt")` 会同时生效。命令的 Promise 在更改生效后完成，`composer.agent` 在下一次渲染时反映它。

新建工作区界面在创建工作区及其 Agent 期间会锁定 composer。你的控件显示为禁用，`setPrompt` 和 `insertText` 会抛出错误，Agent 命令会以 "The composer is locked while the agent is being created." 拒绝。`composer.agent.options` 和 `composer.agent.metadata` 是冻结的副本；请通过 `setOptions` 和 `setMetadata` 修改它们。

在 Paseo 知道渲染结果之前，composer 项就已计入可容纳的数量。不渲染任何内容的项仍可能在窄 composer 上留下空的溢出面板，所以请始终渲染一个控件。

[Composer 控件示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/composer-controls)注册了一个 `Select`、两个 `Toggle`（其中一个写入 Provider 选项）和一个 `Action`，还有一个资源管理器面板和一个 Command Center 条目，它们按引用访问 composer。

### 聚焦 composer {#focus-a-composer}

`insertText` 和 `setPrompt` 不会移动光标。在它们之后调用 `focus()`，用户就可以继续输入：

```tsx
composer.insertText("- [ ] Tests\n");
await composer.focus();
```

`await composer.focus({ selection: { start: 0, end: composer.prompt.length } })` 会选中提示词。

你不需要知道用户在哪里。对于运行中 Agent 的 composer，当它不在屏幕上时，Paseo 会导航到该 Agent 的标签页或工作区，关闭手机上遮挡它的 Agent 列表或资源管理器面板，并把焦点移到该 Agent 的窗格，然后聚焦输入框。输入框已在屏幕上且其窗格已聚焦时，`focus()` 只放置光标。每个 composer 也会先关闭它在自身上方打开的面板、菜单、选择器和图片预览，例如手机上放置你的项的控件面板。手机会弹出键盘。

composer 无法获得焦点时 `focus()` 会被拒绝：Agent 已归档、其 composer 未在 15 秒内出现在屏幕上，或输入框拒绝获得焦点（例如手机上正在听写时）。多次调用重叠时，由最后一次决定光标位置，之前的调用随其一起完成。按钮的 `onPress` 或命令中心项的 `onSelect` 返回被拒绝的 promise 时，会向用户显示错误提示。

草稿和新建工作区 composer 只能从其中的项访问，所以 `focus()` 不会导航到它们。composer 在屏幕上时可用，用户已离开时会以 “The composer is not on screen.” 拒绝。锁定的 composer 接受聚焦。

### 按引用访问 composer {#reach-a-composer-by-reference}

运行中的 Agent 无论标签页是否打开，都有自己的 composer。任意插件组件中的 `useComposers(selector)`、每个命令上下文中的 `composers(selector)`，以及客户端上下文中的 `client.composers(selector)`，都会返回与 `useComposer()` 给 composer 项的相同的 `PluginComposer`，对象可以是你指定的 Agent，也可以是当前聚焦的 Agent。在不接收上下文的回调中（例如[胶囊的 `onPress`](#composer-pills)）使用 `client.composers`：

```tsx
import { useComposers, type PluginClientContext } from "@getpaseo/plugin/client";

function InsertChecklist() {
  const [focused] = useComposers({ focused: true });
  return (
    <Pressable disabled={!focused} onPress={() => focused?.insertText("- [ ] Tests\n")}>
      <Text>Insert checklist</Text>
    </Pressable>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "tools",
    title: "Tools",
    icon: "ListChecks",
    locations: ["explorer"],
    Component: InsertChecklist,
  });
  client.addCommandCenterItem({
    id: "mark-for-review",
    title: "Mark for review",
    icon: "Flag",
    context: "agent",
    async onSelect({ agent, composers }) {
      for (const composer of composers({ agentId: agent.id })) {
        await composer.setMetadata({ "review.needsReview": true });
      }
    },
  });
  return () => {};
}
```

| 选择器              | 结果                                                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ agentId }`       | 此主机上该 Agent 的 composer。Agent 未知或已归档时为空。                                                                                                                                             |
| `{ focused: true }` | Command Center 交给 Agent 项的那个 Agent 的 composer：屏幕上工作区中聚焦的 Agent 标签页。当前界面不是工作区（例如插件界面或新建工作区），或聚焦的标签页不是 Agent 时为空，并随用户切换标签页而变化。 |

结果始终是数组，为空或只含一个 composer，所以同一段代码可以读取任一选择器。composer 变化时 `useComposers` 会重新渲染。`composers()` 返回的 composer 是调用时的状态，要获取下一个状态请再次调用 `composers()`。

命令与 [`useComposer()`](#composer-items) 相同，从外部访问时有以下差异：

- Agent 的 composer 在屏幕上时，`insertText` 在光标处插入。不在屏幕上时（例如用户在另一个工作区），它会追加到该 Agent 已保存的提示词，用户回来时文本就在输入框里。`setPrompt` 以同样的方式替换已保存的提示词。
- 运行中 Agent 的 composer 从不锁定。
- `setProvider` 会被拒绝，与在 Agent 自己的 composer 内一样。
- `setModel` 和 `setThinking` 不加检查地把值发给 Provider。Provider 拒绝的值会以 Provider 的消息拒绝。`model` 和 `thinking` 读取的是模型选择器此刻显示的值：在 Provider 的模型目录加载完成之前，是 Agent 上报或创建时使用的 id（可能是别名），加载完成后是目录中的 id。
- `focus()` 会先让 composer 显示出来，如[上文所述](#focus-a-composer)。
- 草稿和新建工作区界面不能按引用访问，只有其中的项能通过 `useComposer()` 访问其 composer。

## 新建工作区项 {#new-workspace-items}

`client.addNewWorkspaceItem({ id, Component })` 在新建工作区界面上放置一个字段，位于项目、主机和分支选择器旁边。`useNewWorkspace()` 读取并修改界面将要创建的内容，`@getpaseo/plugin/client/ui` 中的 `Combobox`、`Select`、`Toggle` 和 `Action` 负责绘制字段。桌面端的项是设置行中的徽章；手机上是整行宽度的字段。

```tsx
import { useNewWorkspace, useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import { Combobox } from "@getpaseo/plugin/client/ui";
import { searchIssuesRpc } from "../shared/issues";

function IssueField() {
  const newWorkspace = useNewWorkspace();
  const searchIssues = useRpc(searchIssuesRpc);
  const issueId = newWorkspace.metadata["issues.id"];
  return (
    <Combobox
      title="Issue"
      icon="CircleDot"
      value={typeof issueId === "string" ? { id: issueId, label: issueId } : null}
      search={async ({ query }) => (await searchIssues({ query })).issues}
      onSelect={async ({ item }) => {
        await newWorkspace.setBranch(item.branch);
        await newWorkspace.setMetadata({ "issues.id": item.id });
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addNewWorkspaceItem({ id: "issue", Component: IssueField });
  return () => {};
}
```

`useNewWorkspace()` 返回该项所在的设置：

| 字段或命令                  | 含义                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host`、`project`           | 用户的选择，分别是 `{ id, label }` 和 `{ id, name } \| null`。只读：项不能切换主机或项目。                                                                                                                                                                                                                                                                                                                                    |
| `isolation`、`setIsolation` | `"local"` 或 `"worktree"`。**已有 worktree** 读取为 `"local"`，因为工作区是该 worktree 目录上的本地工作区；调用 `setIsolation` 会离开它。无法创建 worktree 的项目读取为 `"local"`，此时 `setIsolation("worktree")` 会被拒绝。                                                                                                                                                                                                 |
| `baseRef`、`setBaseRef`     | 新 worktree 的起点：`{ type: "branch", name }`、`{ type: "change-request", number }`，默认值未知时为 `null`。分支的 `name` 是创建时实际使用的完整 ref，例如 `refs/remotes/origin/main`，所以 `setBaseRef(newWorkspace.baseRef)` 不会改变任何内容。`setBaseRef` 接受 Base 选择器提供的任何 ref，或一个裸分支名，Paseo 会按其他地方一贯的方式解析。新 worktree 会从它新建分支，分支列表会切换到新建分支。未选择项目时会被拒绝。 |
| `branch`、`setBranch`       | 新 worktree 所创建的分支名称。`null` 表示由 Paseo 选择名称。隔离为本地或起点为变更请求时会保留该值，它为任何新建分支的 worktree 命名，起点可以是默认基线或所选分支；检出已有分支或变更请求的 worktree 不适用。                                                                                                                                                                                                                |
| `metadata`、`setMetadata`   | 所创建工作区的[元数据](#metadata)，而不是第一个 Agent 的元数据。顶层键替换，`null` 删除该键。主机不支持元数据时以 “Update the host to use metadata.” 拒绝。                                                                                                                                                                                                                                                                   |

命令遵循 [Composer 项](#composer-items)的规则：每个命令都按界面运行时的状态执行，所以 `await newWorkspace.setBranch(name)` 之后再调用 `newWorkspace.setMetadata(patch)` 会同时生效，命令的 Promise 在更改生效后完成。命令从组件的第一个 effect 起即可使用，包括挂载时的 effect。载荷是 JSON 值。你的项针对某一台主机上的某一个项目挂载。用户更改其中任何一个时，Paseo 会重新挂载你的项并清除 `branch` 和 `metadata`，因此上一个项目的状态和 `Combobox` 结果不会保留；在挂载 effect 中做初始化的项会针对新项目再次初始化。在其项目或主机已被离开之后才调用的命令（例如用户切换项目时被放弃的查询最终返回）会以 "The New workspace screen moved to another project or host; this item belongs to the previous one." 拒绝，并且不做任何更改；为新项目挂载的项不受影响。`host`、`project`、`baseRef` 和 `metadata` 是冻结的。界面创建工作区期间会被锁定：你的字段显示为禁用，所有命令都会以 "The New workspace screen is locked while the workspace is being created." 拒绝。返回 Promise 的回调在完成之前会让控件保持禁用，被拒绝时会以错误提示向用户显示。

`Combobox` 是带可搜索列表的字段，结果由你的代码提供：

| 属性       | 含义                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value`    | `{ id, label, description? } \| null`，字段显示的内容。它不必出现在搜索结果中，因此可以显示之前所做的选择。                                       |
| `search`   | `({ query }) => Promise<Item[]>`。列表打开时以 `""` 调用，之后随用户输入防抖调用。每个 `Item` 是 `{ id, label, description? }` 加上你添加的字段。 |
| `onSelect` | `({ item }) => void \| Promise<void>`。`item` 就是 `search` 返回的对象。                                                                          |

搜索进行时 Paseo 显示 “Searching…”，搜索被拒绝时显示 “Search failed” 和错误信息，没有结果时显示空状态。新搜索进行期间会保留之前的结果，并忽略已被更新搜索取代的结果，所以 `search` 不需要自己处理取消。`Combobox` 接收与其他控件相同的 `title`、`icon` 和 `disabled`。

[新建工作区 Issue 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/new-workspace-issues)通过守护进程处理器搜索一个固定的 Issue 列表，并根据所选项设置分支和元数据。

## Composer 胶囊 {#composer-pills}

Composer 上方的轨道与 Tasks、Subagents 并列显示胶囊，无论是否有胶囊都会保留空间，因此增减胶囊不会移动对话记录。

### 声明式 Composer 胶囊 {#declarative-composer-pills}

`client.addComposerPillItem({ id, title, Component })` 会为插件所在主机上每个可见的 Agent 标签页挂载 `Component`，并返回一个清理函数。当胶囊由响应式插件状态或按 Agent 查询驱动时使用此方法，无需预先为每个 Agent 注册。

`Component` 接收 `PluginComposerPillItemProps`：

| 字段                      | 含义                                                                       |
| ------------------------- | -------------------------------------------------------------------------- |
| `theme`、`host`、`layout` | 同 `PluginScreenProps`。                                                   |
| `workspaceId`、`agentId`  | 当前标签页的工作区与 Agent ID。                                            |
| `navigation`              | 同 `PluginScreenProps`。打开目标会关闭该胶囊的弹出框。旧版应用不传入。     |
| `openScreen(input)`       | 打开此插件的某个界面：`{ screenId, params? }`。未知界面 ID 会抛出错误。    |
| `openPopover(Content)`    | 在宽布局中锚定于按下的胶囊上方打开 `Content`，在紧凑布局中以底部面板打开。 |

`Content` 接收 `PluginComposerPillPopoverProps`：即 `PluginPopoverProps`（`theme`、`host`、`layout`、`navigation`、`close()` 和 `openScreen(input)`）加上该胶囊的 `workspaceId` 和 `agentId`。类型为 `ComponentType<PluginPopoverProps>` 的组件仍然可用；若要读取这些 ID，请将其类型声明为 `PluginComposerPillPopoverProps`。旧版应用不会传入这两个 ID，因此在旧版应用中它们都是 `undefined`。发布读取它们的插件之前，请将应用的最低版本提高到 `>=0.20.0`：清单中有 `requirements.app` 时修改它，否则修改 `requirements.paseo`（参见 [requirements](#requirements)）。打开界面、agent、工作区或浏览器都会关闭弹出框。与所有插件弹出框一样，`Content` 接收没有宿主滚动容器与外层内边距的原始受限画布：请自行设置内边距，并使用 `@getpaseo/plugin/client/ui` 的 `ScrollView` 包裹可滚动主体，使同一套布局在桌面弹出框和移动端底部面板中都能正常工作。

使用 `@getpaseo/plugin/client/ui` 中的 `ComposerPill` 渲染，或在无需显示时返回 `null`（返回 `null` 不会在轨道中留下空隙）。抛出错误的项不会渲染，轨道其余部分继续正常工作。

| Prop       | 含义                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------- |
| `icon`     | 必填。任意一种[图标](#icons)形式，以胶囊图标尺寸绘制。                                                                    |
| `label`    | 必填。显示在胶囊内部的文字。                                                                                              |
| `title`    | 可选。提示文字与无障碍标签；默认使用 `label`。                                                                            |
| `disabled` | 可选。为 `true` 时阻止按下。                                                                                              |
| `onPress`  | 必填。`() => void \| Promise<void>`。返回的 promise 进行期间胶囊会显示加载指示器并阻止重复按下；拒绝时以 toast 显示错误。 |

```tsx
import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";

function ReviewSummary({ theme, workspaceId, agentId }: PluginComposerPillPopoverProps) {
  return (
    <View style={{ padding: 12 }}>
      <Text style={{ color: theme.colors.foreground }}>
        2 checks passing for {agentId} in {workspaceId}
      </Text>
    </View>
  );
}

function ReviewPill({ workspaceId, agentId, openPopover }: PluginComposerPillItemProps) {
  if (!workspaceId || !agentId) return null;
  return (
    <ComposerPill
      icon="Scan"
      label="Review"
      title="Open review summary"
      onPress={() => openPopover(ReviewSummary)}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addComposerPillItem({
    id: "review",
    title: "Review summary",
    Component: ReviewPill,
  });
}
```

### 命令式 Composer 胶囊 {#imperative-composer-pills}

`client.addComposerPill({ id, workspaceId, agentId, button })` 使用[按钮描述符](#button-descriptor)，
并返回 `{ update, remove }`。它面向某个 Agent 的 Composer 栏，与 Tasks 和 Subagents 并列。Composer 胶囊始终
显示图标和 `label`（省略 `label` 时显示 `title`）。菜单和弹出框在所有布局中都会添加一个向上的箭头，因为它们的浮层在胶囊上方打开；操作不显示箭头。

```tsx
const pill = client.addComposerPill({
  id: "review",
  workspaceId,
  agentId,
  button: {
    title: "Open review",
    icon: "Scan",
    label: "Review",
    behavior: {
      kind: "action",
      onPress() {
        client.workspaceLayout(workspaceId).open({ panelId: "review", params: { agentId } });
      },
    },
  },
});
```

胶囊的 `onPress` 不接收参数。通过 [`client.composers`](#reach-a-composer-by-reference) 访问其 Agent 的 composer：

```tsx
const pill = client.addComposerPill({
  id: "hello",
  workspaceId,
  agentId,
  button: {
    title: "Add HELLO to the composer",
    icon: "Hand",
    label: "Hello",
    behavior: {
      kind: "action",
      async onPress() {
        for (const composer of client.composers({ agentId })) {
          composer.insertText("HELLO");
          await composer.focus();
        }
      },
    },
  },
});
```

对于随 Agent 目录变化的胶囊，请使用显式的[自有列表订阅](/docs/sdk/providers-and-events#follow-one-agents-status)。
[本地插件示例](https://github.com/getpaseo/paseo/blob/main/plugin-examples/local-plugin/client/main.tsx)
会在每次快照时替换注册，并在入口清理时中止观察，包括尚未完成的引导过程。

## 按钮描述符 {#button-descriptor}

这些契约从 `@getpaseo/plugin/client` 导出。

| 字段       | 是否必填 | 含义                                                               |
| ---------- | -------- | ------------------------------------------------------------------ |
| `title`    | 是       | 非空的无障碍标签、提示文字和底部面板标题。                         |
| `icon`     | 是       | Lucide 名称、`{ svg }` 或 `ComponentType<PluginButtonIconProps>`。 |
| `label`    | 否       | 非空的显示文字。省略时使用该位置的默认值。                         |
| `visible`  | 否       | 默认为 `true`。为 false 时移除触发器及其占用的布局空间。           |
| `disabled` | 否       | 默认为 `false`。按钮保持可见，但无法交互。                         |
| `behavior` | 是       | 下面三种形式之一。                                                 |

```tsx
type PluginButtonBehavior =
  | { kind: "action"; onPress(): void | Promise<void> }
  | { kind: "menu"; items: readonly PluginButtonMenuEntry[] }
  | { kind: "popover"; Content: React.ComponentType<PluginButtonContentProps> };
```

操作在客户端运行。在 promise 完成之前，Paseo 会把按钮标记为忙碌，阻止重复按下，并用 toast 显示失败。
失败的操作可以重试。普通操作请使用客户端的 `paseo`，插件特有的后端工作请使用 `rpc`。

菜单和弹出框在宽布局中以锚定的浮层打开，在紧凑布局中以底部面板打开。按下整个触发器都会打开浮层；没有
分体按钮的行为。

### 菜单项 {#menu-entries}

菜单包含条目和分隔线。条目 ID 可以是任意去除首尾空白后非空的字符串（如 `"D42"` 或 UUID），并且在该菜单内唯一。

```tsx
const behavior: PluginButtonBehavior = {
  kind: "menu",
  items: [
    {
      kind: "item",
      id: "refresh",
      title: "Refresh review",
      icon: "RefreshCw",
      behavior: { kind: "action", onPress: refreshReview },
    },
    { kind: "separator", id: "details-divider" },
    {
      kind: "item",
      id: "details",
      title: "Review details",
      behavior: { kind: "popover", Content: ReviewDetails },
    },
  ],
};
```

条目需要 `kind: "item"`、`id`、`title` 和 `behavior`。它可选的 `icon`、`visible` 和 `disabled`
遵循按钮的规则。分隔线只包含 `kind: "separator"` 和 `id`。在过滤掉隐藏的条目之后，Paseo 会移除开头、
结尾和连续的分隔线。

条目可以使用全部三种行为。嵌套菜单在宽布局中以弹出子菜单打开，在紧凑布局中则以同一个底部面板内带返回
导航的页面打开。自定义内容页面在选中时打开，不会在悬停时打开。选择一个操作会关闭菜单；打开另一个页面
则让菜单保持打开。

### 自定义图标和弹出框内容 {#custom-icons-and-popover-content}

`PluginButtonIconProps` 包含 `theme`、`host`、`layout`、`size`、`color` 以及目标上下文。请在给定的
尺寸内渲染一个 React Native 图标或指示器。图标槽的边界和所有指针交互都由 Paseo 负责。图标组件可以使用
插件 hook。

`PluginButtonContentProps` 包含 `theme`、`host`、`layout`、`navigation`、目标上下文以及 `close()`。通过 `navigation` 打开目标会关闭弹出框。旧版应用不会传入 `navigation`，缺少它时请隐藏依赖它的操作。锚定、尺寸边界（桌面端 `minWidth: 280`、`maxWidth: 420`、`maxHeight: 440`；紧凑布局下为最大 80% 高度并包含底部安全区留空的底部面板）以及面板呈现由 Paseo 负责；宿主向你的组件传递没有滚动包装与外层内边距的原始画布。请自行设置内边距，并使用 `@getpaseo/plugin/client/ui` 中的 `<ScrollView>` 或 `<FlatList>` 包裹可滚动主体（在 `<View style={{ flex: 1, minHeight: 0 }}>` 内放置 `Header` + `<ScrollView style={{ flex: 1 }}>` + `Footer`），使同一套布局在桌面弹出框和移动端底部面板中表现一致。内容可以使用 `usePaseo`、`useRpc`、`useWorkspace`、`useAgent` 以及该安装的 React Query 缓存。

目标上下文是以下之一：

```ts
{ context: "workspace", workspaceId: string } // Header button
{ context: "agent", workspaceId: string, agentId: string } // Composer pill
```

### 更新与生命周期 {#updates-and-lifecycle}

每个注册都属于一个插件安装、一个位置、一个工作区，以及（对于胶囊）一个 Agent。`id` 在该目标内是插件
内部的，由小写字母、数字和连字符组成且以字母开头。同一个 ID 可以用于不同的目标或位置。在同一目标中重复注册会抛出错误。

`update(patch: Partial<PluginButton>)` 原地修改描述符，保留其标识和顺序。修改 `behavior` 时，请提供
完整的新 behavior 对象。无效的更新会抛出错误，并且不会改变现有按钮。订阅你自己的模型或客户端 API，并
调用 `update` 来发布响应式的变化；修改最初的描述符不会更新 UI。

隐藏或禁用按钮会关闭它的浮层。更新它的 behavior 也会关闭浮层，除非将已打开的弹出框更新为同为 `kind: "popover"` 且 `Content` 组件引用相同的描述符。隐藏会保留注册，因此再次显示时会恢复它
原来的位置。它不会取消已经在进行中的操作。

`remove()` 是幂等的。移除之后的更新不起作用。当插件安装被销毁时，Paseo 会移除尚存的按钮（参见[主机与生命周期](#hosts-and-lifecycle)）。
请从客户端入口返回清理函数，用来释放你的订阅、定时器和其他资源。

## 使用 Paseo SDK {#use-the-paseo-sdk}

在界面中执行普通的 Paseo 操作请使用 `usePaseo()`。它借用所选主机现有的连接；不要再创建一个客户端。

`usePaseo()` 是你的插件唯一的 Paseo 客户端，在每个界面中都与 setup 收到的 `client.paseo` 相同。
请在清理函数中释放你订阅的内容；当插件被停用、重新加载或移除，或者它的主机消失时，Paseo 会销毁该客户端，
并结束所有仍然打开的订阅。

```tsx
import { usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Text } from "react-native";

function ProjectChanges() {
  const paseo = usePaseo();
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    const observation = paseo.observeEvents(["project.update"]);
    observation.subscribe({ snapshot() {}, update: () => setChanges((count) => count + 1) });
    return () => void observation.release();
  }, [paseo]);
  return <Text>{changes} project changes</Text>;
}
```

```tsx
import { type PluginSurfaceProps, usePaseo } from "@getpaseo/plugin/client";
import { Pressable, Text } from "react-native";

function PullRequestAction({ theme }: PluginSurfaceProps) {
  const paseo = usePaseo();

  async function createReviewWorkspace() {
    const workspace = await paseo.workspaces.create({
      title: "Review PR 42",
      source: {
        kind: "worktree",
        cwd: "/absolute/path/to/repository",
        action: "checkout",
        checkoutSource: { kind: "change_request", forge: "github", number: 42 },
      },
    });
    await workspace.agents.create({
      config: { provider: "codex/gpt-5.5" },
      prompt: "Review PR #42.",
    });
  }

  return (
    <Pressable accessibilityRole="button" onPress={() => void createReviewWorkspace()}>
      <Text style={{ color: theme.colors.foreground }}>Create review workspace</Text>
    </Pressable>
  );
}
```

返回的 API 涵盖项目、工作区、Agent、终端、Provider 和 daemon 配置。其方法请参阅 [SDK API 参考](/docs/reference/sdk)。这里刻意没有连接生命周期方法，因为连接由 Paseo 负责。

如果要运行用户不需要看到的辅助任务，例如分类或摘要，请在已有工作区中把它创建为[后台 Agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent)。

如需唤醒 Agent 或发送后续消息而不中断正在运行的轮次，请调用 `paseo.agents.ref(agentId).send(message, { activeTurnBehavior: "queue" })`。省略 `activeTurnBehavior` 时，插件等非 Agent 调用方默认使用 `"interrupt"`。不支持非 Agent 排队的旧版主机即使在 Agent 空闲时也会拒绝 `{ activeTurnBehavior: "queue" }` 并返回更新主机错误。

### 发现主机并指定另一台主机 {#discover-hosts-and-target-another-host}

使用 `useHosts()` 显示已配置的主机，并在操作回调中使用 `getPaseoClient(serverId)` 对其中一台主机
执行 SDK 操作：

```tsx
import { getPaseoClient, useHosts, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMemo, useState, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";

export function HostAgents({ theme }: Pick<PluginSurfaceProps, "theme">): ReactElement {
  const hosts = useHosts();
  const textStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const [result, setResult] = useState("");

  async function listAgents(serverId: string): Promise<void> {
    try {
      const { entries } = await getPaseoClient(serverId).agents.list();
      setResult(`${entries.length} agents`);
    } catch (error) {
      setResult(error instanceof Error ? error.message : String(error));
    }
  }

  const rows = hosts.map((host) => ({
    host,
    onPress() {
      void listAgents(host.serverId);
    },
  }));

  return (
    <View>
      {rows.map(({ host, onPress }) => (
        <Pressable key={host.serverId} accessibilityRole="button" onPress={onPress}>
          <Text style={textStyle}>
            {host.label}: {host.status}
          </Text>
        </Pressable>
      ))}
      <Text style={textStyle}>{result}</Text>
    </View>
  );
}
```

`useHosts(): readonly PluginHostSummary[]` 包括离线的主机，并在主机、标签或状态变化时更新。

| 摘要字段   | 类型或取值                                                   | 含义                                          |
| ---------- | ------------------------------------------------------------ | --------------------------------------------- |
| `serverId` | `string`                                                     | 传给 `getPaseoClient` 的 ID。                 |
| `label`    | `string`                                                     | 主机的显示名称。                              |
| `status`   | `"idle"`、`"connecting"`、`"online"`、`"offline"`、`"error"` | 当前应用的连接状态。SDK 调用需要 `"online"`。 |

`getPaseoClient(serverId: string): PaseoApi` 借用该主机已认证的应用连接。请在客户端入口代码或回调中
调用它；它不会打开 socket，也不要求目标 daemon 上安装了该插件。在执行操作时再获取 API，以便使用当前的
连接。
| 事件或条件 | 结果与调用方的处理 |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 未知的主机 ID | 抛出 `Unknown Paseo host: <id>`；永远不会转到另一台主机。 |
| 主机不在线 | 抛出 `Paseo host is disconnected: <id>`，通过保留的 API 发起的调用也是如此。请在主机上线后重试。 |
| 同一连接重新连接 | 保留的 API 在重新连接后仍然可用；观察会自动恢复。 |
| 连接设置变化，或应用切换了连接（包括自动故障转移） | 旧的 API 被释放。请再次调用 `getPaseoClient(serverId)` 并重新创建订阅。 |
| 主机被移除 | 它的 API 被释放；被移除的 ID 变为未知。 |
| `client.dispose()` | 释放该 API 及其观察。之后再调用获取函数会返回一个基于应用连接的新 API。再次销毁旧的 API 不会影响新 API 的使用。 |
| 发起调用的插件被卸载 | 它借用的所有 API 和观察都会被释放，包括指向其他主机的那些。保留的句柄不能比该安装存活得更久。 |
| 界面的主机选择发生变化 | `usePaseo()` 跟随所选的主机。显式获取的 API 保持其原来的目标。 |

你也可以通过普通的 SDK API 释放单个订阅。

插件是受信任的应用代码；跨主机访问是有意设计的。摘要中不包含连接 URL 或凭据，借用的 API 也不提供连接
生命周期控制。请参阅[主机 Agent 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/hosts)。

## 添加插件特有的后端行为 {#add-plugin-specific-backend-behavior}

插件 RPC 只用于不属于普通 Paseo 操作的工作：读取厂商 API、访问 daemon 本地资源，或者让凭据不经过客户端。

用 Zod 定义一个契约，在子进程中处理它，并从界面中调用它：

`shared/greeting.ts`：

```ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const greeting = defineRpc({
  name: "greeting.create",
  permissions: ["workspace.read"],
  input: z.object({ name: z.string() }),
  output: z.object({ message: z.string() }),
});
```

`client/greeting.tsx`：

```tsx
import { useRpc } from "@getpaseo/plugin/client";
import { greeting } from "../shared/greeting";

export function GreetingButton() {
  const createGreeting = useRpc(greeting);
  // Call createGreeting({ name: "Ada" }) from an event or query.
  return null;
}
```

`server/greeting.ts`：

```ts
import type { RpcInput } from "@getpaseo/plugin";
import { greeting } from "../shared/greeting";

export function createGreeting({ name }: RpcInput<typeof greeting>) {
  return { message: `Hello, ${name}` };
}
```

`index.client.tsx`：

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { GreetingButton } from "./client/greeting";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "Greeting", Component: GreetingButton });
  return () => {};
}
```

`index.server.ts`：

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGreeting } from "./server/greeting";
import { greeting } from "./shared/greeting";

export default function contribute(server: PluginServerContext) {
  server.handle(greeting, createGreeting);
  return () => {};
}
```

输入和输出在两端都会校验。RPC 名称以小写字母开头，由小写字母、数字、点、连字符或下划线组成。`useRpc()` 返回一个带类型的异步函数。请求状态、缓存和变更请使用 TanStack Query。

`defineRpc` 和 `defineSubscription` 接受可选的 `permissions` 字段（`DaemonPermission | readonly DaemonPermission[]`），列出任一权限即可通过校验。省略 `permissions` 会默认要求 `["daemon.manage"]`（仅限所有者）：`collaborator` 账号仍能看到插件界面（只需 `daemon.read`），但每次 RPC 或订阅调用都会被拒绝，除非你显式声明它们拥有的权限（例如 `["workspace.read"]` 或 `["workspace.write"]`）。

在 RPC 或订阅处理函数内，`context` 包含 `{ paseo, account, origin }`：

- `context.paseo` 以调用方的实时权限（与会话上限取交集）运行，并自动标记调用方账户。权限变更或撤销会立即生效，包括订阅进行期间。它只在 RPC 返回或订阅释放之前有效；之后对它或对从它获取的句柄的调用会以 `Caller-scoped context.paseo cannot be used after its handler returned` 失败。
- `context.account` 是调用方的 `PluginAccount`（`{ id, service, label, permissions, metadata }`）。
- `context.origin` 是 `PluginCallOrigin`（`{ sessionId?, agentId?, scheduleId?, transport? }`）。

由调用方触发的操作请使用 `context.paseo`。将 `PluginServerContext` 上的 `server.paseo` 留给后台定时器、webhook 或显式需要特权的工作：它以插件自己的 `plugin:<id>` 服务账户（`service: true`）和所有者权限运行，且永远不会标记人类聊天消息归属。

后端代码可以使用 Node API 以及安装在插件目录中的依赖。清理和时间线替换请遵循 [SDK 事件契约](/docs/sdk/providers-and-events)。

## 从 daemon 推送事件 {#subscriptions}

订阅会在一个客户端监听期间运行 daemon 处理函数，并向该客户端发送带类型的事件。监听文件、追踪日志和实时媒体使用订阅；只需要一次应答时使用插件 RPC。

在 `shared/` 中定义契约：

```ts
// shared/diff.ts
import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const diffWatch = defineSubscription({
  name: "diff.watch",
  permissions: ["workspace.read"],
  input: z.object({ cwd: z.string(), from: z.string() }),
  event: z.object({ type: z.literal("changes"), files: z.array(z.string()) }),
});
```

在 `index.server.ts` 中处理它。处理函数除了 `paseo`，还会收到 `push` 和一个中止 `signal`，并且可以返回一个清理函数：

```ts
server.handle(diffWatch, ({ cwd, from }, { push }) => {
  const watcher = watchChanges(cwd, from, (files) => void push({ type: "changes", files }));
  return () => watcher.close();
});
```

在界面中用 `useSubscription(contract, input, onEvent)` 订阅：

```tsx
const [files, setFiles] = useState<string[]>([]);
const subscription = useSubscription(diffWatch, { cwd, from: "HEAD" }, (event) => {
  setFiles(event.files);
});
if (subscription.status === "error") return <Text>{subscription.error.message}</Text>;
```

在 React 之外，`client.subscribe` 接受同样的参数和一个选项对象，并返回一个移除函数：

```ts
const stop = client.subscribe(diffWatch, { cwd, from: "HEAD" }, onChanges, { signal });
await stop.ready; // the daemon accepted the subscription
stop(); // or await stop.release()
```

RPC 和订阅共用一个名称空间；同一个名称同时注册为 RPC 和订阅会导致插件加载失败。

### 处理函数的生命周期 {#handler-lifetime}

| 处理函数……                            | 结果                                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 同步抛出错误，或输入无效              | 订阅调用失败并返回该错误，不会发送任何事件。                                                                   |
| 不返回任何值                          | 订阅保持打开，直到客户端释放它。                                                                               |
| 返回一个清理函数                      | 订阅保持打开，直到 `signal` 中止，然后执行一次该清理函数。                                                     |
| 返回一个兑现为清理函数的 Promise      | 订阅保持打开，直到 `signal` 中止，然后执行一次该清理函数。如果在异步准备期间 `signal` 已中止，则立即执行清理。 |
| 返回一个兑现为 `undefined` 的 Promise | 订阅关闭。                                                                                                     |
| 返回一个拒绝的 Promise                | 订阅关闭并带上该错误。                                                                                         |

返回 `undefined` 的 `async` 处理函数会在 Promise 兑现时关闭订阅，因此需要保持打开状态的异步准备逻辑必须返回其清理函数，而不能返回 `undefined`。清理函数最多执行一次，清理期间抛出或拒绝的错误会被记录到日志中，不会导致插件进程崩溃。

当客户端释放订阅、卸载 hook、更改输入、断开连接，或者插件停止时，`signal` 会中止。中止之后的推送会被丢弃。`push` 会按契约校验事件，并在事件离开插件进程后兑现；在循环中 await 它可以控制生产者的速度。

每个订阅者运行各自的处理函数。Paseo 不会在多个客户端之间共享同一个处理函数，也不会重放错过的事件：重新连接或重新加载插件之后，已挂载的界面会重新订阅，处理函数从头开始运行。多个订阅者需要同一个昂贵的监听器时，请在插件内部共享它。

`useSubscription` 返回一个以 `status` 区分的联合类型：

| 状态         | 含义                                                     |
| ------------ | -------------------------------------------------------- |
| `connecting` | 已发送，daemon 尚未接受。                                |
| `live`       | 处理函数正在运行，事件通过 `onEvent` 送达。              |
| `closed`     | 处理函数已结束。                                         |
| `error`      | 订阅失败、处理函数失败、事件不符合契约，或者插件已停止。 |

`input` 按浅比较发生变化时，hook 会重新订阅。`onEvent` 始终是最近一次渲染的回调，所以内联函数不会导致重新订阅。`client.subscribe` 接受 `{ signal, onClosed }`；`onClosed` 会收到 `{ error? }`。

### 字节 {#bytes}

顶层的 `Uint8Array` 以二进制形式传输，不经过 JSON 或 base64，其他值都是 JSON。这条规则适用于订阅事件、RPC 输出和 RPC 输入。Node 的 `Buffer` 也是 `Uint8Array`。

```ts
export const thumbnail = defineRpc({
  name: "thumbnail.render",
  permissions: ["workspace.read"],
  input: z.object({ path: z.string(), width: z.number() }),
  output: z.instanceof(Uint8Array),
});

// index.server.ts
server.handle(thumbnail, ({ path, width }) => renderPng(path, width));

// client
const renderThumbnail = useRpc(thumbnail);
const png = await renderThumbnail({ path, width }); // Uint8Array
```

用 `z.instanceof(Uint8Array)` 声明字节。事件可以在每次推送时选择字节或 JSON：声明一个联合类型，并用 `event instanceof Uint8Array` 分支。嵌套在对象中的 `Uint8Array` 会在发送端校验失败，错误信息会说明这条规则；把字节作为单独的事件或 RPC 值发送，元数据作为另一个 JSON 事件发送。

一个事件或 RPC 值最多 100 MiB（减去 65 KiB 的帧头）。大载荷请按几百 KiB 分块推送；每次 `push` 都会等待上一次离开插件进程。手机上传的上限更低：一次发送超过 16 MiB 时 Android 会关闭连接，所以较大的上传请拆成多个 RPC。

### 在一个订阅中传输多条流 {#several-streams-on-one-subscription}

在每个载荷前加一个头字节即可复用多条流。把布局放在 `shared/` 中，让处理函数和界面调用有名字的函数：

```ts
// shared/media-frames.ts
export const MediaOpcode = { Video: 0x01, Audio: 0x02 } as const;

export function encodeMediaFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + payload.byteLength);
  bytes[0] = opcode;
  bytes.set(payload, 1);
  return bytes;
}

export function decodeMediaFrame(bytes: Uint8Array) {
  return { opcode: bytes[0], payload: bytes.subarray(1) }; // a view, not a copy
}

export const mediaStream = defineSubscription({
  name: "media.stream",
  permissions: ["workspace.read"],
  input: z.object({ source: z.string() }),
  event: z.instanceof(Uint8Array),
});
```

```ts
useSubscription(mediaStream, { source }, (bytes) => {
  const frame = decodeMediaFrame(bytes);
  if (frame.opcode === MediaOpcode.Audio) audio.enqueue(frame.payload);
  else video.draw(frame.payload);
});
```

同一个订阅的事件按推送顺序到达，JSON 和二进制都一样。`plugin-examples/media-stream` 用这种方式传输视频和音频，并通过一个输入为 `Uint8Array` 的 RPC 把一帧上传回去；`plugin-examples/diff-watch` 监听工作树。

### 旧版主机 {#older-hosts}

订阅和二进制 RPC 值需要主机声明支持。连接旧版主机时，`useSubscription` 会报告 `error` 并提示更新主机，`client.subscribe` 的 `ready` 会以同样的信息拒绝，带有 `Uint8Array` 输入或输出的 RPC 会失败。请把插件的 `requirements.paseo` 提高到包含订阅功能的版本。

## 调试后端输出 {#debug-backend-output}

后端贡献可以用普通的 Node 日志写入 stdout 和 stderr：

```ts
console.log("Refreshing issues");
console.error("Issue refresh failed", error);
```

当插件开始加载、就绪、开始停止以及已经停止时，Paseo 会添加 `[paseo]` 条目。它把编译和加载失败记录为
stderr 条目，包括在插件子进程启动之前发生的失败。Paseo 还会捕获初始化、RPC 处理函数、清理以及进程失败
期间产生的输出。协议通信使用单独的通道，因此 `console.log()` 不会破坏插件 RPC。

在 **插件** 中打开该插件，打开它的 **⋯** 菜单（多主机时打开 **主机** 下目标主机行的 **⋯** 菜单）并选择 **日志**，或者通过 daemon CLI 查看同一份最近的日志尾部：

```bash
paseo plugin logs my-plugin
paseo plugin logs my-plugin --json
paseo --host <url> plugin logs my-plugin
```

该命令返回的是一份快照，而不会持续跟随实时输出。要查看更新的条目，请刷新设置视图或再次运行该命令。每个
条目都包含时间戳、stdout 或 stderr 流、序号和消息。

Paseo 在内存中为每个插件最多保留 500 个条目和 256 KiB。单行最多 16 KiB。重新加载、停用、编译失败、
初始化失败和进程失败都会保留日志尾部。移除插件会清空它，daemon 重启则会开始新的日志尾部。结构化的副本
也会写入位于 `$PASEO_HOME/daemon.log` 的 daemon 日志。

只有 daemon 端的输出会被捕获。客户端界面的日志留在应用运行时中。不要记录凭据、访问令牌或其他机密：已连接
的用户可以读取保留的日志尾部，而 daemon 日志会把它持久保存。

## 添加 Composer 附件来源 {#add-a-composer-attachment-source}

附件来源搜索外部资源，并为 Agent 提示词返回一份稳定的文本快照。请把凭据和厂商调用放在后端处理函数中。

`shared/issues.ts`：

```ts
import { defineAttachmentSource, defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const searchIssues = defineRpc({
  name: "issues.search",
  permissions: ["workspace.read"],
  input: z.object({ query: z.string() }),
  output: z.object({
    items: z.array(
      z.object({
        id: z.string(),
        identifier: z.string(),
        title: z.string(),
        subtitle: z.string().optional(),
        url: z.string().url(),
        text: z.string(),
        resourceType: z.string(),
      }),
    ),
  }),
});

export const issues = defineAttachmentSource({
  id: "issues",
  title: "Acme issue",
  icon: "CircleDot",
  pickerTitle: "Attach Acme issue",
  searchPlaceholder: "Search by identifier or title",
  search: searchIssues,
});
```

`server/issues.ts`：

```ts
import type { RpcInput } from "@getpaseo/plugin";
import { searchIssues } from "../shared/issues";

export function search({ query }: RpcInput<typeof searchIssues>) {
  return searchAcmeIssues(query);
}
```

`index.client.tsx`：

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { issues } from "./shared/issues";

export default function contribute(client: PluginClientContext) {
  client.addAttachmentSource(issues);
  return () => {};
}
```

`index.server.ts`：

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { search } from "./server/issues";
import { searchIssues } from "./shared/issues";

export default function contribute(server: PluginServerContext) {
  server.handle(searchIssues, search);
  return () => {};
}
```

Composer 菜单、搜索选择器、选中后的胶囊、草稿状态和提交都由 Paseo 负责。`text` 的值就是发送给 Agent 的完整快照。`icon` 是 Lucide 名称或 `{ svg }`；参见[图标](#icons)。

## 主机与生命周期 {#hosts-and-lifecycle}

插件按 daemon 安装。当同一个贡献存在于多台已连接的主机上时，Paseo 只显示一个侧边栏项，并添加一个主机选择器。所选的主机提供插件包、Paseo API、RPC 传输以及查询缓存。当所选主机离线时，调用永远不会转到另一台主机。

附件来源仍然限定在各个 Composer 所在的主机上。

连接中断时，客户端插件的注册、已挂载界面、本地状态和查询缓存会保留。通过原有的 `DaemonClient` 对象重新连接时，未变化的安装会保留，其设置会刷新。请使用 SDK 观察快照刷新其他 daemon 状态；未变化的安装不会再次运行初始化函数。调用 daemon 仍然依赖连接。

切换连接（例如从直连切换到中继）目前会替换 `DaemonClient` 对象并重新安装客户端插件。重新加载、插件包或版本要求变化、停用、移除插件和移除主机也会销毁受影响的安装，并清除其查询状态。如果替换安装求值失败，它的贡献将不可用。

工作区面板和 Command Center 条目仍然限定在当前活动的主机和确切的缓存上下文中。已经恢复的面板
标签页会保持“不可用”状态，直到与之匹配的贡献重新出现或用户关闭它。面板的渲染失败会被限制在插件的错误
边界内。

重新加载会排在 daemon 的其他插件工作之后，例如正在运行的安装或准备命令；当插件再次运行或失败时，daemon
才会给出响应。插件的状态不能当作重新加载的结果来读取：在重新加载排队期间，`plugin ls`、设置和日志
显示的是插件之前的状态；而在 daemon 停止并启动插件期间，读取状态会得到 `failed`，因为在启动完成之前插件
不在运行时目录中。

## 插件来源 {#plugin-sources}

打开 **插件** 页面的 **⋯** 菜单并选择 **从来源安装**，把以下来源标识之一粘贴到 **插件来源** 中，或者传给 `paseo plugin install`。
`paseo plugin add <source>` 和 `paseo plugin install <source>` 互为别名。CLI 从你当前的工作目录解析
相对目录路径，并把 `~` 展开为你本地的主目录，同时保留任何 `:plugin/path` 后缀。使用 `--host` 时，请使用
daemon 主机上存在的绝对路径；插件文件在那台主机上读取，CLI 永远不会上传它们。在设置中输入的路径相对于
daemon 的工作目录解析，`~` 会展开为 daemon 的主目录。

| 来源               | 接受的形式                                                  | 示例                                          |
| ------------------ | ----------------------------------------------------------- | --------------------------------------------- |
| 插件注册表         | `owner/slug` 或 `host/owner/slug`                           | `acme/review`                                 |
| 主机目录           | daemon 主机上的绝对或相对路径                               | `/srv/paseo/plugins/review`                   |
| GitHub 仓库        | `git:owner/repository` 或 `github:owner/repository`         | `github:acme/paseo-review`                    |
| Git 仓库           | `git:<URL 或 SCP 来源>`；对于 URL 和 SCP 来源，前缀可以省略 | `git:https://git.example.com/acme/review.git` |
| npm 包             | `npm:<name>[@<版本、标签或范围>]`；`npm:` 可以省略          | `npm:@acme/paseo-review@^1.2.0`               |
| 来源根目录下的插件 | 在目录、Git 或 npm 来源后追加 `:relative/plugin/path`       | `github:acme/monorepo:plugins/review`         |

Git URL 使用 `https://`、`http://`、`ssh://`、`git://` 或 `file://`。SCP 来源使用 `user@host:path`。
`file://` 选择的是 Git 获取方式，而不是目录安装。

npm 名称是小写的无作用域 `name` 或有作用域的 `@scope/name`。每个部分以字母或数字开头，之后由字母、数字、
`.`、`_` 或 `-` 组成。在包名之后，可选的 `@` 引出一个确切版本、发布标签或 npm semver 范围。省略它表示
`latest`。包含空格或比较运算符的 shell 参数请加引号。npm 别名、tarball URL 和 npm 的 `file:` 规格都不是
插件来源标识；对于这些位置，请使用目录或 Git 来源。如果一个无作用域的包同时带有选择器和子目录，请使用
`npm:` 前缀（`npm:review@1.2.0:nested`）；没有前缀时，`user@host:path` 是一个 SCP Git 来源。所选的版本、
标签或范围由包注册表校验。

Paseo 按以下顺序解析标识：

1. 裸的 `owner/slug` 是注册表 ID；本地目录来源是 `.` 或 `..`，或者以 `./`、`../`、`.\`、`..\`、`/`、`~`、Windows 盘符（`C:\` 或 `C:/`）或 UNC（`\\server\share`）前缀开头。
2. 否则，在解析子目录后缀之前，先识别 `npm:`、`github:` 或 `git:`。
   `git://` 是 Git URL 的 scheme。显式的前缀会选择对应类型的获取方式。
3. 只有当末尾的 `:relative/plugin/path` 后缀不包含空的、`.` 或 `..` 段时，才把它识别为后缀。单独的
   `.` 选择来源根目录。`/` 和 `\` 都可以分隔后缀中的段；跨主机时请使用 `/`。URL 端口和 SCP 来源中的
   分隔符仍属于来源本身。不满足这些规则的后缀仍属于标识的一部分。
4. 裸的 `owner/slug` 通过默认插件注册表解析，`host/owner/slug` 通过该注册表主机解析。Git URL 和 SCP
   来源按 Git 解析。`github:` 要求 `owner/repository` 简写；`git:` 既接受简写，也接受 URL 和 SCP 来源。
5. 剩下的 npm 包名及其可选的选择器通过主机的注册表解析。其他任何内容都会被拒绝。

默认注册表是 `https://plugins.paseo.sh`。浏览[已发布的插件](https://paseo.sh/plugins)，并用
`paseo plugin add owner/slug` 安装。注册表记录决定修订版本和插件路径。显式的 GitHub 简写请使用
`git:owner/repository`，或者使用完整的 Git URL。设置 `PASEO_PLUGIN_REGISTRY` 可以使用自托管的默认 URL，
包括路径前缀。私有注册表的凭据在 daemon 配置中使用
`pluginRegistries: { "host": { "authorization": "Bearer token" } }`。修改这些启动设置后请重启 daemon。
凭据只会发送给该注册表，永远不会发送给制品主机或重定向目标。当默认值变化时，已安装的插件保留它们记录的
来源和注册表 URL。

目录查找在 daemon 主机上进行。应用使用 `paseo-plugin.json` 中的 ID；CLI 接受 `--id <runtime-id>` 来覆盖它。
已存在的安装 ID 会被拒绝，并且不会改变它的启用状态或文件。

```bash
paseo plugin install /srv/paseo/plugins/review
paseo plugin install github:acme/paseo-review
paseo plugin install git:https://git.example.com:8443/acme/monorepo.git:plugins/review --ref main
paseo plugin install git@git.example.com:acme/review.git
paseo plugin install file:///srv/repos/monorepo:plugins/review
paseo plugin install npm:paseo-review@1.2.0
paseo plugin install npm:@acme/paseo-review@next
paseo plugin install 'npm:@acme/paseo-review@>=1.2.0 <2.0.0' --id review-staging
paseo plugin install npm:@acme/plugins@^1.2.0:plugins/review
```

`--ref` 只适用于 Git，接受用于这次安装的分支、标签或提交。没有它时，Paseo 安装远程的默认 HEAD。安装时的
选择器不会约束之后的更新。旧版的 `--path relative/plugin/path` 选项等同于子目录后缀，对 npm 也是如此。

### npm 安装与发布 {#npm-installation-and-publishing}

在 **daemon 主机**上安装带有 npm 的 Node.js，并让 `npm` 出现在 daemon 的 `PATH` 中。daemon 使用该主机的
npm 用户/全局配置和环境来选择注册表和进行认证，包括特定作用域的注册表。客户端不会下载包，也不会运行 npm。
加载、启用和重新加载已安装的插件都不需要 npm。

daemon 在一个隔离的目录中安装每个候选包及其生产依赖。激活时，它会保留完整的依赖树和 `package-lock.json`。
已安装的包和 lockfile 提供它的当前版本和制品完整性。版本、标签或范围只为这一次安装选择内容。

已安装的 lockfile 记录了这次安装解析出的结果。提交带有运行时依赖的 npm 插件的作者还必须附带
[发布锁](/docs/plugins/publishing#2-lock-installed-dependencies)。关于包的内容、准备和提交，请参阅
[发布插件](/docs/plugins/publishing)。

下载、依赖安装、manifest 检查、准备命令、编译或激活中的任何一步失败，都会丢弃候选包。其他已安装的插件继续
运行。移除 npm 插件会删除它的托管文件；移除目录插件则会保留你的源目录。

## CLI 参考 {#cli-reference}

```bash
paseo plugin init /absolute/path/to/plugin
paseo plugin init /absolute/path/to/plugin --server-only
paseo plugin install /absolute/path/to/plugin
paseo plugin install /absolute/path/to/plugin --id another-runtime-id
paseo plugin add owner/slug
paseo plugin add git:owner/repository
paseo plugin add https://git.example.com/owner/repository.git --ref main
paseo plugin add git:owner/monorepo:plugins/review
paseo plugin ls [id]
paseo plugin update <id>
paseo plugin update --all --check
paseo plugin update --all --yes
paseo plugin update my-plugin --version 1.2.0
paseo plugin update my-plugin --ref v2
paseo plugin reload my-plugin
paseo plugin logs my-plugin
paseo plugin disable my-plugin
paseo plugin enable my-plugin
paseo plugin require my-plugin
paseo plugin unrequire my-plugin
paseo plugin unrequire my-plugin --offline
paseo plugin remove my-plugin
```

`ls` 和设置页面显示来源标识和当前安装的修订版本，而不会联系远程。标识包含所选的子目录，不包含安装时的
选择器。

`update <id>` 检查更新，显示当前和拟更新的修订版本以及可用的审查链接，并请求批准。拒绝则保持已安装的内容
不变。

- npm 检查包的 `latest` 版本。它只会提供更新的版本；比 latest 更新的已安装版本会保持安装状态。解析由主机的
  npm 注册表/认证配置决定。
- Git 检查远程当前的默认 HEAD，不论安装时选择的是哪个分支、标签或提交。
- 目录插件会被跳过；请编辑目录并使用 `reload`。

`--check` 只做预览，即使提供了显式目标或 `--yes` 也是如此。`--yes` 跳过询问。`--all` 检查每个已配置的插件，
并分别报告结果；一个失败不会阻止其他插件。这两个标志都不允许普通的 npm 降级。

`--version <version|tag|range>` 或 `--ref <branch|tag|commit>` 为某个匹配的插件选择更新内容，并在不再询问
的情况下应用它。显式的 npm 版本可以更旧。下一次普通更新会再次检查 latest。显式目标不能与 `--all` 一起使用。
JSON 模式和非交互的普通更新需要 `--yes`。

批准后会获取被审查的那个确切提交或 npm 制品。如果它不可用，或者在审查期间已安装的插件发生了变化，更新会失败
并要求你重新检查。准备或激活失败会保留之前的安装。目前还不支持在应用中手动审查更新。

当目标不是 CLI 的默认 daemon 时，请把 `--host <url>` 放在管理命令之前。`remove` 永远不会删除目录来源；对于
Git 和 npm 来源，它会删除托管文件。安装时的 `--id` 就是运行时 ID，允许同一个目录或仓库被安装多次。

> **信任你添加的每一个插件。** `paseo plugin add` 和 `paseo plugin install` 的意思是“我信任这个代码库”。服务端代码和准备命令在 daemon 主机上以 daemon 用户的权限在沙箱外运行；客户端贡献在 Paseo 内部运行。依赖和未来的更新也属于这个决定的一部分。使用全局 `--host` 选项时，命令在远程 daemon 主机上运行。

大多数插件应省略 `build`。只有当暂存的检出必须安装 Paseo 未提供的依赖、生成源代码或资源，或者执行其他必需的
准备步骤时，才使用它：

```json
{
  "id": "review",
  "requirements": { "paseo": ">=0.8.0" },
  "build": [["npm", "ci", "--omit=dev"]]
}
```

`build` 是一个由非空 argv 数组组成的列表。在解析出确切的提交和 manifest 之后，Paseo 从暂存的插件目录中直接
运行每个可执行文件，不经过 shell。它永远不会从 lockfile 推断包管理器或命令。安装和更新都会在校验、编译、激活
或替换之前运行 `build`。失败的命令会报告其输出、丢弃候选包，并保持已安装/正在运行的版本不变。daemon 日志会
记录每条命令及其输出；使用全局 `--host` 选项时，命令在该 daemon 主机上执行。

在安装或重新加载之前运行 `npm run typecheck`。请用 CLI 或设置页面管理插件来源条目；安装语法请参阅
[插件来源](#plugin-sources)。

daemon 级别的 **启用插件** 操作位于 **插件** 页面的 **⋯** 菜单中（多主机时显示为 **启用 `<host>` 上的插件**）。只有当这个开关和插件自身的启用状态都打开时，已配置的插件才会运行，否则它会保持 `disabled`。

这个开关是 `config.json` 中根级的 `pluginsEnabled` 字段。修改后请运行 `paseo reload --json`。启用会启动所有自身 `enabled` 值不为 `false` 的已配置插件；停用会拆除所有插件。不需要重启 daemon。手动编辑的插件来源条目不会被重新加载；这些请使用插件生命周期命令。

## 必需插件 {#required-plugins}

如果 daemon 不能在缺少某个插件的情况下运行（例如提供启动包装沙盒的插件），可以将该已安装且正在运行的插件设为必需插件。在 **插件** 中打开该插件，打开它的 **⋯** 菜单（多主机时打开 **主机** 下目标主机行的 **⋯** 菜单）并选择 **设为必需**，运行 `paseo plugin require <id>`，或在 `config.json` 的 `plugins` 条目中加入 `"required": true`。

如需一步完成安装并设为必需，运行 `paseo plugin install <source> --require`。如果主机不支持必需插件，该命令会在安装任何内容之前就拒绝执行。如果插件已安装但无法设为必需（例如 `pluginsEnabled` 不为 `true`），命令会以代码 `1` 退出，插件保持已安装状态。解决报告的原因后，运行 `paseo plugin require <id>`。

- **启动**：如果 `pluginsEnabled` 不为 `true`，或者任何已启用的必需插件编译、加载或初始化失败，daemon 会拒绝启动。定时任务会等待插件启动完成后再派发。
- **运行时**：如果正在运行的必需插件意外退出，daemon 会关闭已打开的 Agent 和终端，并以非零退出码停止，且不会自动重启。
- **重新加载与更新**：重新加载必需插件前，Paseo 会先编译并校验磁盘上的源码，再停止正在运行的进程。如果旧进程停止后新进程仍无法启动，daemon 会停止运行以保持 fail-closed。
- **主动更改**：停用或移除必需插件会清除其 `required` 标记并正常停止插件，不会停止 daemon。当存在已启用的必需插件时，关闭 `pluginsEnabled` 会被拒绝。
- **离线恢复**：如果必需插件导致 daemon 无法启动，请先修复该插件，或者运行 `paseo plugin unrequire <id> --offline`（或在 `config.json` 中移除 `"required": true`），然后再启动 daemon。

## 加载失败 {#load-failures}

使用 `paseo plugin ls` 读取当前的状态和错误。

| 症状                                                                  | 检查                                                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `This plugin was made for an older version of Paseo`                  | 目录中只有 `index.ts` 入口。请改用 `index.client.tsx` 和/或 `index.server.ts`。                                                |
| `Plugin entry points are missing`                                     | 不存在名称完全一致的 `index.client.tsx` 或 `index.server.ts`。                                                                 |
| `server-only module cannot be imported into the plugin client bundle` | 客户端代码导入了 `server/`。把这部分工作移到 RPC 之后，并从 `shared/` 导入它的契约。                                           |
| `client-only module cannot be imported into the plugin server bundle` | 服务端代码导入了 `client/`。改为从 `index.client.tsx` 注册该贡献。                                                             |
| `Node module cannot be imported into the plugin client bundle`        | 客户端代码导入了 `node:*`。把该操作移到 `server/`，并通过 RPC 调用它。                                                         |
| 侧边栏项缺失                                                          | 确认插件处于 `running` 状态，该项没有在 **设置 → 侧边栏** 中被隐藏，它的组件没有抛出错误，并且客户端连接的是该安装所在的主机。 |
| 客户端模块不可用                                                      | 只导入上面列出的、由宿主提供的客户端模块。                                                                                     |
| RPC 被拒绝                                                            | 检查两个 Zod schema 以及 daemon 端处理函数的错误。                                                                             |
| 修改后的代码没有生效                                                  | 运行 `npm run typecheck`，然后运行 `paseo plugin reload <id>`。                                                                |
| 重新加载失败                                                          | 读取 `paseo plugin ls` 和 `paseo plugin logs <id>`，修复源代码错误后再重新加载；Paseo 不会恢复之前的插件包。                   |
| 插件意外退出                                                          | 读取 `paseo plugin logs <id>`，查看保留的初始化、清理、stderr 以及最终崩溃的输出。                                             |
