# Changelog

## 0.23.3 - 2027-01-01

### 改进

- 将 **设置** 重组为每台已保存主机独立分区（并将 **此设备** 更名为 **此应用**、移除主机下拉菜单），恢复设置页标题上的主机图标，并统一各设置页标题高度与间距 ([#15653](https://github.com/getpaseo/paseo/pull/15653), [#15661](https://github.com/getpaseo/paseo/pull/15661), [#15754](https://github.com/getpaseo/paseo/pull/15754))
- 在 **设置 → 快捷键** 新增实时搜索，支持按操作名称、备注、分组或按键组合过滤，并忽略修饰键顺序匹配已录制的快捷键 ([#15511](https://github.com/getpaseo/paseo/pull/15511))
- 将设置中各主机分区下的 **插件** 行替换为位于主机列表下方的单个全局 **插件 ↗** 入口 ([#15811](https://github.com/getpaseo/paseo/pull/15811))
- 在单主机场景下将已安装插件的启停开关移入行内 `⋯` 菜单，为已停用插件添加 `disabled` 标签与弱化样式，并改进加载进度提示与菜单滚动 ([#15815](https://github.com/getpaseo/paseo/pull/15815))
- 在停用或卸载必需插件前新增确认弹窗，说明该操作会清除必需标记并允许新建或重新打开的 Agent 在缺少该插件时继续运行 ([#15343](https://github.com/getpaseo/paseo/pull/15343))

### 修复

- 修复在简短补充或后续工具调用紧随回复出现时，**折叠轮次**将实质性回复或连续多条回复隐藏进折叠工作摘要的问题 ([#15662](https://github.com/getpaseo/paseo/pull/15662))
- 修复 daemon 重启后向尚未加载历史的对话发送提示词时，若 daemon 在历史加载完成前退出导致提示词丢失的问题 ([#15388](https://github.com/getpaseo/paseo/pull/15388)，贡献者：[@june-oh](https://github.com/june-oh))
- 修复启动轮次超时后将消息退回队列，在 Provider 随后确认时导致同一提示词重复执行的问题 ([#15352](https://github.com/getpaseo/paseo/pull/15352)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 修复排队跟进消息紧跟 Agent 的 `/compact` 或其他斜杠命令发送时被丢弃，而未在独立轮次中执行的问题 ([#15577](https://github.com/getpaseo/paseo/pull/15577)，贡献者：[@may1102-1909](https://github.com/may1102-1909))
- 修复在 Pi 等无模式 Provider 上，携带不支持会话模式的排队提示词阻塞所有后续排队消息的问题 ([#15805](https://github.com/getpaseo/paseo/pull/15805))
- 修复空闲对话的运行时被回收后执行 **回退** 报 `Unknown agent`，而未恢复已保存会话的问题 ([#15693](https://github.com/getpaseo/paseo/pull/15693)，贡献者：[@Kyvin-Guan](https://github.com/Kyvin-Guan))
- 修复将图片与其他文件一起粘贴或拖入时，图片数据在写入草稿前被提前清理的问题 ([#15667](https://github.com/getpaseo/paseo/pull/15667)，贡献者：[@is-pan](https://github.com/is-pan))
- 修复浏览器存储空间已满时 Web 客户端无法启动新对话的问题 ([#15786](https://github.com/getpaseo/paseo/pull/15786))
- 修复新建 **无项目** 对话在首轮忽略已记住的速度设置的问题 ([#15644](https://github.com/getpaseo/paseo/pull/15644))
- 修复移动端长时间听写录音期间因屏幕自动息屏导致麦克风采集被中断的问题 ([#14528](https://github.com/getpaseo/paseo/pull/14528)，贡献者：[@p-lorenzo](https://github.com/p-lorenzo))
- 修复听写时按下小键盘 `Enter` 取消听写而非确认发送的问题 ([#15796](https://github.com/getpaseo/paseo/pull/15796)，贡献者：[@june-oh](https://github.com/june-oh))
- 修复桌面端启动重载期间在本地 daemon 初始化时将 **设置** 路由退回到新建对话页的问题 ([#15505](https://github.com/getpaseo/paseo/pull/15505))
- 修复已展开的文件夹在 Paseo 外部被删除后，点击 **刷新文件** 导致整个文件树被 `ENOENT` 错误替换的问题 ([#15364](https://github.com/getpaseo/paseo/pull/15364)，贡献者：[@jiuhao47](https://github.com/jiuhao47))
- 修复 diff 视图中后续文件标题滑入下方时，顶部吸顶文件标题被顶出边缘且点击命中错位的问题 ([#15366](https://github.com/getpaseo/paseo/pull/15366))
- 修复 Web 与桌面端对话内查找无法匹配同一段落中跨换行符短语的问题 ([#15761](https://github.com/getpaseo/paseo/pull/15761))
- 修复离线附件错误、浏览器配置加载错误及读屏服务状态标签中直接显示原始翻译键的问题 ([#15489](https://github.com/getpaseo/paseo/pull/15489)，贡献者：[@hsc1099](https://github.com/hsc1099), [@may1102-1909](https://github.com/may1102-1909))
- 修复桌面端鼠标悬停在菜单工具栏按钮上时不显示提示气泡的问题 ([#15599](https://github.com/getpaseo/paseo/pull/15599))
- 修复在 iPad 与宽屏触控设备上，窄对话栏标题高度与停靠侧边栏顶行未对齐的问题 ([#15753](https://github.com/getpaseo/paseo/pull/15753))
- 修复 Android 侧边栏抽屉松手后以 60 fps 动画运行，未能匹配 120 Hz 屏幕刷新率的问题 ([#15704](https://github.com/getpaseo/paseo/pull/15704)，贡献者：[@PYH0809](https://github.com/PYH0809))
- 修复在 **使用情况 → 来源** 中停用的用量来源仍然出现在 **上下文窗口** 中的问题 ([#15430](https://github.com/getpaseo/paseo/pull/15430)，贡献者：[@DarWiM](https://github.com/DarWiM))
- 修复 daemon 重启后重新打开对话查看用量详情时显示 `Unknown agent` 的问题 ([#15424](https://github.com/getpaseo/paseo/pull/15424))
- 修复当子 Agent 的后代仍在运行时，**子智能体** 列表将其标记为已完成并允许 **归档已完成的子智能体** 将其归档的问题 ([#8279](https://github.com/getpaseo/paseo/pull/8279)，贡献者：[@xilinshancun](https://github.com/xilinshancun))
- 修复包含脚本的缓存工作区在冷启动读取缓存失败，不得不等待 daemon 完整重载的问题 ([#15404](https://github.com/getpaseo/paseo/pull/15404))
- 修复在共享 app-server 上重载 Codex Agent 后丢失轮次事件，导致 Agent 持续卡在运行中的问题 ([#15326](https://github.com/getpaseo/paseo/pull/15326)，贡献者：[@june-oh](https://github.com/june-oh))
- 修复因已归档 rollout 文件缺失导致 Codex 取消归档失败时，Paseo 仍误清除该对话归档状态的问题 ([#15313](https://github.com/getpaseo/paseo/pull/15313)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复恢复自定义 Provider 的 Codex Agent 后立即运行 `/compact` 时回退到全局默认模型，而未使用该 Agent 所选模型的问题 ([#15600](https://github.com/getpaseo/paseo/pull/15600)，贡献者：[@xilinshancun](https://github.com/xilinshancun))
- 修复 Claude 查询启动失败时仍报告轮次已开始，导致提示词无法重试的问题 ([#15431](https://github.com/getpaseo/paseo/pull/15431)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 修复向空闲的 Pi 子 Agent 发送 `/compact` 后，订阅方永远收不到完成通知的问题 ([#15338](https://github.com/getpaseo/paseo/pull/15338)，贡献者：[@may1102-1909](https://github.com/may1102-1909))
- 修复 Oh My Pi (OMP) 自主启动轮次期间发送的引导消息等待整轮结束才处理的问题 ([#15762](https://github.com/getpaseo/paseo/pull/15762)，贡献者：[@may1102-1909](https://github.com/may1102-1909))
- 修复自定义 ACP 启动时忽略 Provider 配置的 `env.PATH`、向替换命令误追加默认 `--acp` 参数，以及在 Windows 上跳过命令缺失检查的问题 ([#12634](https://github.com/getpaseo/paseo/pull/12634)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复 CodeBuddy ACP 所有模型共用同一模型的思考等级，而未读取各模型自身推理选项的问题 ([#15609](https://github.com/getpaseo/paseo/pull/15609)，贡献者：[@rouyiemei](https://github.com/rouyiemei))
- 修复 Windows 桌面端因 WMI 套接字归属检查过慢导致远程工作区浏览器标签页报错 `ERR_SOCKS_CONNECTION_FAILED` 的问题 ([#12631](https://github.com/getpaseo/paseo/pull/12631)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复 Git 在读完所有条目之前拒绝 `.worktreeinclude` 路径时，创建 worktree 触发 `EPIPE` 导致 daemon 崩溃的问题 ([#15606](https://github.com/getpaseo/paseo/pull/15606)，贡献者：[@xilinshancun](https://github.com/xilinshancun))
- 修复较旧 Linux `libuv` 主机上无关的 `pkill -f` 命令误杀共享进程启动器并中断所有运行中 Agent 的问题 ([#15601](https://github.com/getpaseo/paseo/pull/15601)，贡献者：[@xilinshancun](https://github.com/xilinshancun))
- 修复文件浏览器并发保存时静默相互覆盖的问题，并将内联文件读取限制在 10 MiB 以内 ([#15638](https://github.com/getpaseo/paseo/pull/15638)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复达到 2 MiB diff 预算后 daemon 仍继续为剩余未跟踪文件启动 Git 进程的问题 ([#15635](https://github.com/getpaseo/paseo/pull/15635)，贡献者：[@danberindei](https://github.com/danberindei))
- 修复归档工作区时对远端已通过已拉取标签存在的子模块发布提交误报未推送提交警告的问题 ([#15755](https://github.com/getpaseo/paseo/pull/15755))
- 修复被拒绝的 Agent 元数据和标签更新仍留在运行中 Agent 状态里并在后续保存时被持久化的问题 ([#15730](https://github.com/getpaseo/paseo/pull/15730)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复 Agent 状态与重命名更新时重复写入未变更的 SQLite 列和会话映射的问题 ([#15625](https://github.com/getpaseo/paseo/pull/15625)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复 `@getpaseo/protocol` 与 `@getpaseo/client` 从工作区描述符中剥离 daemon 返回的 PR 字段（`headSha`、`projectPath`、`forgeSpecific` 以及检查运行与 workflow ID）的问题 ([#15784](https://github.com/getpaseo/paseo/pull/15784)，贡献者：[@JemmyIndex](https://github.com/JemmyIndex))
- 修复服务端插件无法创建 **无项目** 工作区或访问其 Agent 的问题 ([#14087](https://github.com/getpaseo/paseo/pull/14087))
- 修复插件 RPC 与订阅在处理器从未使用 `context.paseo` 时仍建立 daemon 会话的问题 ([#15647](https://github.com/getpaseo/paseo/pull/15647)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- 修复在非英文界面中搜索插件商店时无法匹配英文插件名称与描述的问题 ([#15660](https://github.com/getpaseo/paseo/pull/15660)，贡献者：[@june-oh](https://github.com/june-oh))
- 修复 `paseo permit ls` 截断请求 ID 的问题，并更新 `paseo permit allow` 为必须指定 `<req_id>` 或 `--all`，不再在省略参数时批准全部待处理请求 ([#15736](https://github.com/getpaseo/paseo/pull/15736)，贡献者：[@dwaxe](https://github.com/dwaxe))
- 修复当 daemon 优先监听回环地址或在 `0.0.0.0` 下同时启用 Tailscale 时，`paseo access invite` 未输出直连邀请链接的问题 ([#15658](https://github.com/getpaseo/paseo/pull/15658)，贡献者：[@rodylog](https://github.com/rodylog))
- 修复 `paseo schedule inspect` 与 `paseo schedule logs` 对现有 Agent 定时任务报错 `Schedule not found` 的问题 ([#15675](https://github.com/getpaseo/paseo/pull/15675)，贡献者：[@BigBoyDevBox](https://github.com/BigBoyDevBox))

## 0.23.2 - 2026-12-30

### 修复

- 修复在全新 `pnpm` 安装后 daemon 无法启动的问题，现已在 `@getpaseo/server` 中直接声明 `@noble/curves` 依赖 ([#15563](https://github.com/getpaseo/paseo/pull/15563)，贡献者：[@nathanmcnulty](https://github.com/nathanmcnulty))

> **体验原生桌面端应用 (GPUI)**
>
> 基于 GPUI（而非 Electron）构建的实验性原生 Paseo 桌面端现已推出，支持 macOS (Apple Silicon) 与 Linux。[下载最新 Nightly](https://paseo.sh/download#native)，并在 [Discord](https://discord.gg/jz8T2uahpH) 或 [GitHub](https://github.com/getpaseo/paseo/issues) 提交反馈。
>
> 标准 Electron 桌面端将继续照常运行。

## 0.23.1 - 2026-12-29

### 修复

- 修复列出、分页或搜索已归档 Agent 时读取全部已保存记录，导致存有数千个已归档 Agent 的主机出现 daemon 卡顿的问题 ([#15535](https://github.com/getpaseo/paseo/pull/15535), [#15544](https://github.com/getpaseo/paseo/pull/15544), [#15554](https://github.com/getpaseo/paseo/pull/15554))
- 修复打开落后超过一页的缓存聊天后，**正在更新消息** 横幅持续卡住 65 秒的问题 ([#15509](https://github.com/getpaseo/paseo/pull/15509), [#15570](https://github.com/getpaseo/paseo/pull/15570)，贡献者：[@june-oh](https://github.com/june-oh))
- 修复同一 ChatGPT Team、Business 或 Enterprise 工作区中的不同 Codex 用户席位被合并为单个用量卡片的问题（现有 Codex 用量卡片的显示与排序偏好将重置一次）([#15519](https://github.com/getpaseo/paseo/pull/15519)，贡献者：[@HoangNguyen0403](https://github.com/HoangNguyen0403))
- 规范化手动编辑过的工作区记录中为 `null` 的可选字段，使其无需触发校验错误即可正常加载 ([#15517](https://github.com/getpaseo/paseo/pull/15517))

> **体验原生桌面端应用 (GPUI)**
>
> 基于 GPUI（而非 Electron）构建的实验性原生 Paseo 桌面端现已推出，支持 macOS (Apple Silicon) 与 Linux。[下载最新 Nightly](https://paseo.sh/download#native)，并在 [Discord](https://discord.gg/jz8T2uahpH) 或 [GitHub](https://github.com/getpaseo/paseo/issues) 提交反馈。
>
> 标准 Electron 桌面端将继续照常运行。

## 0.23.0 - 2026-12-28

> **体验原生桌面端应用 (GPUI)**
>
> 基于 GPUI（而非 Electron）构建的实验性原生 Paseo 桌面端现已推出，支持 macOS (Apple Silicon) 与 Linux。[下载最新 Nightly](https://paseo.sh/download#native)，并在 [Discord](https://discord.gg/jz8T2uahpH) 或 [GitHub](https://github.com/getpaseo/paseo/issues) 提交反馈。
>
> 标准 Electron 桌面端将继续照常运行。

- **多人主机（实验性）**：通过邀请链接与团队共享同一台 daemon，支持所有者与协作者角色、头像以及署名提示词，让所有人一眼看清是谁发起了哪条对话。([#13803](https://github.com/getpaseo/paseo/pull/13803), [#13998](https://github.com/getpaseo/paseo/pull/13998), [#14006](https://github.com/getpaseo/paseo/pull/14006), [#14009](https://github.com/getpaseo/paseo/pull/14009), [#14023](https://github.com/getpaseo/paseo/pull/14023), [#14039](https://github.com/getpaseo/paseo/pull/14039), [#14152](https://github.com/getpaseo/paseo/pull/14152), [#14164](https://github.com/getpaseo/paseo/pull/14164), [#14433](https://github.com/getpaseo/paseo/pull/14433), [#14562](https://github.com/getpaseo/paseo/pull/14562), [#14607](https://github.com/getpaseo/paseo/pull/14607), [#14807](https://github.com/getpaseo/paseo/pull/14807), [#14818](https://github.com/getpaseo/paseo/pull/14818), [#14926](https://github.com/getpaseo/paseo/pull/14926), [#15121](https://github.com/getpaseo/paseo/pull/15121))
- **同一 Provider 多账户并行**：在同一台主机上并行使用工作与个人 Claude 或 Codex 账户，支持独立用量卡片、自定义环境变量以及拖拽调整优先级。([#13418](https://github.com/getpaseo/paseo/pull/13418), [#14017](https://github.com/getpaseo/paseo/pull/14017), [#14033](https://github.com/getpaseo/paseo/pull/14033), [#14474](https://github.com/getpaseo/paseo/pull/14474), [#14496](https://github.com/getpaseo/paseo/pull/14496), [#14531](https://github.com/getpaseo/paseo/pull/14531), [#14592](https://github.com/getpaseo/paseo/pull/14592), [#14621](https://github.com/getpaseo/paseo/pull/14621), [#14625](https://github.com/getpaseo/paseo/pull/14625), [#14768](https://github.com/getpaseo/paseo/pull/14768), [#14898](https://github.com/getpaseo/paseo/pull/14898), [#14914](https://github.com/getpaseo/paseo/pull/14914), [#14924](https://github.com/getpaseo/paseo/pull/14924), [#14943](https://github.com/getpaseo/paseo/pull/14943), [#15093](https://github.com/getpaseo/paseo/pull/15093))
- **SQLite daemon 与超长对话秒开**：daemon 状态全面迁移至 SQLite，启动和搜索更快；分页时间线让超长对话在毫秒内打开，不再卡顿手机或撑爆 daemon 内存。([#14442](https://github.com/getpaseo/paseo/pull/14442), [#14467](https://github.com/getpaseo/paseo/pull/14467), [#14477](https://github.com/getpaseo/paseo/pull/14477), [#14486](https://github.com/getpaseo/paseo/pull/14486), [#14520](https://github.com/getpaseo/paseo/pull/14520), [#14707](https://github.com/getpaseo/paseo/pull/14707), [#14970](https://github.com/getpaseo/paseo/pull/14970), [#15066](https://github.com/getpaseo/paseo/pull/15066), [#15081](https://github.com/getpaseo/paseo/pull/15081)，贡献者：[@terayang](https://github.com/terayang), [@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- **基于 `libghostty-vt` 的即时终端**：终端全面切换至 `libghostty-vt`，点击即开并在 shell 启动期间缓存早期按键，短暂断连时依然保持挂载。([#14052](https://github.com/getpaseo/paseo/pull/14052), [#14078](https://github.com/getpaseo/paseo/pull/14078), [#14981](https://github.com/getpaseo/paseo/pull/14981), [#14997](https://github.com/getpaseo/paseo/pull/14997), [#15044](https://github.com/getpaseo/paseo/pull/15044))
- **更完整的 Git 操作与日志**：在 Paseo 中直接执行 Fetch、同步、Pull (Rebase)、Force Push 与 Commit & Push，支持多远程后台获取并在出错时查看完整 Git 日志。([#15299](https://github.com/getpaseo/paseo/pull/15299), [#15309](https://github.com/getpaseo/paseo/pull/15309), [#15317](https://github.com/getpaseo/paseo/pull/15317)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- **实时中继控制与自定义中继**：随时查看实时连接状态并开关中继，也可直接通过应用或 CLI 将主机指向自托管中继。([#15199](https://github.com/getpaseo/paseo/pull/15199), [#15210](https://github.com/getpaseo/paseo/pull/15210), [#15226](https://github.com/getpaseo/paseo/pull/15226), [#15256](https://github.com/getpaseo/paseo/pull/15256))
- **可靠的离线优先听写**：听写改为本地录音，支持离线起录、转录期间自由切换对话、说话时自动静音桌面端音频，并可将失败的录音保存为 `.wav`。([#13376](https://github.com/getpaseo/paseo/pull/13376), [#14989](https://github.com/getpaseo/paseo/pull/14989), [#14999](https://github.com/getpaseo/paseo/pull/14999), [#15035](https://github.com/getpaseo/paseo/pull/15035), [#15092](https://github.com/getpaseo/paseo/pull/15092), [#15106](https://github.com/getpaseo/paseo/pull/15106), [#15171](https://github.com/getpaseo/paseo/pull/15171)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- **富文本 Composer 胶囊**：在 Web 与桌面端的 Composer 和已发送提示词中，将 `@` 文件、技能与命令渲染为着色行内胶囊。([#13971](https://github.com/getpaseo/paseo/pull/13971), [#13976](https://github.com/getpaseo/paseo/pull/13976), [#14716](https://github.com/getpaseo/paseo/pull/14716), [#14809](https://github.com/getpaseo/paseo/pull/14809))
- **全平台更快的语法高亮**：桌面端与 Web 端的代码块和 diff 切换至更快的 WASM 引擎并支持 190 种语言，iOS 与 Android 改用原生渲染。([#14082](https://github.com/getpaseo/paseo/pull/14082), [#14093](https://github.com/getpaseo/paseo/pull/14093))
- **更顺滑的移动端与 iOS Liquid Glass**：移动端切换工作区、滚动 diff 与重连保持流畅且无白屏闪烁，iOS 新增原生 SF Symbols、Liquid Glass 胶囊以及折叠 iPhone Duo 布局。([#14314](https://github.com/getpaseo/paseo/pull/14314), [#14337](https://github.com/getpaseo/paseo/pull/14337), [#15001](https://github.com/getpaseo/paseo/pull/15001), [#15016](https://github.com/getpaseo/paseo/pull/15016), [#15030](https://github.com/getpaseo/paseo/pull/15030), [#15052](https://github.com/getpaseo/paseo/pull/15052), [#15196](https://github.com/getpaseo/paseo/pull/15196), [#15308](https://github.com/getpaseo/paseo/pull/15308)，贡献者：[@As-ra-i](https://github.com/As-ra-i))
- **跨主机统一插件页**：在一个页面中安装、更新并配置所有已连接主机的插件，同时新增自定义代码块渲染器与内联 Markdown 匹配器 SDK。([#14610](https://github.com/getpaseo/paseo/pull/14610), [#14826](https://github.com/getpaseo/paseo/pull/14826), [#14834](https://github.com/getpaseo/paseo/pull/14834), [#14844](https://github.com/getpaseo/paseo/pull/14844), [#14870](https://github.com/getpaseo/paseo/pull/14870), [#14891](https://github.com/getpaseo/paseo/pull/14891), [#14900](https://github.com/getpaseo/paseo/pull/14900))

### 破坏性变更

- 下线官方 `api.openai.com` 语音合成（`tts-1`、`tts-1-hd`、`gpt-4o-mini-tts`）并将官方 OpenAI 语音转文字切换至 `gpt-transcribe`；语音模式的 **朗读** 现需填写 **OpenAI-compatible** 的 Base URL ([#15037](https://github.com/getpaseo/paseo/pull/15037), [#15050](https://github.com/getpaseo/paseo/pull/15050), [#15074](https://github.com/getpaseo/paseo/pull/15074))
- 自定义语音端点不再继承主机的 `OPENAI_*` 环境变量 ([#15037](https://github.com/getpaseo/paseo/pull/15037))
- 移除 `@xterm/headless` 终端回退实现与 `PASEO_TERMINAL_VT_ENGINE=xterm` 覆盖选项，全面使用 `libghostty-vt` 作为唯一引擎 ([#15098](https://github.com/getpaseo/paseo/pull/15098))

### 安全

- 按账户隔离移动端推送通知，共享主机仅通知有权访问该 Agent 的成员（升级共享或受保护主机后打开 Paseo 一次即可恢复推送）([#15298](https://github.com/getpaseo/paseo/pull/15298))
- 当主机下发的插件应用代码发生变更时重新要求设备批准 ([#14819](https://github.com/getpaseo/paseo/pull/14819), [#14822](https://github.com/getpaseo/paseo/pull/14822), [#14833](https://github.com/getpaseo/paseo/pull/14833))
- 在受保护主机上默认要求插件 RPC 与订阅具备 `daemon.manage` 权限，并支持按调用方隔离访问与审计钩子 ([#14203](https://github.com/getpaseo/paseo/pull/14203), [#15241](https://github.com/getpaseo/paseo/pull/15241))
- 新增可插拔访问认证器、准入钩子与由 daemon 强制执行的按会话工作区作用域 ([#14224](https://github.com/getpaseo/paseo/pull/14224), [#14231](https://github.com/getpaseo/paseo/pull/14231))
- 对已保存的设备登录强制执行过期校验 ([#15306](https://github.com/getpaseo/paseo/pull/15306))
- 阻止受限会话读取作用域外 Agent 的用量数据 ([#14930](https://github.com/getpaseo/paseo/pull/14930))
- 防止连续输入错误密码将同一主机上的合法设备一并锁定 ([#15083](https://github.com/getpaseo/paseo/pull/15083))

### 新增

- 新增在 iOS 与 Android 的 Composer 附件菜单中直接拍照 ([#10005](https://github.com/getpaseo/paseo/pull/10005)，贡献者：[@teolzr](https://github.com/teolzr))
- 新增将失败的听写录音保存为 `.wav` 文件 ([#13376](https://github.com/getpaseo/paseo/pull/13376)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- 新增在 macOS 与 Linux 听写时自动静音桌面端音频 ([#14989](https://github.com/getpaseo/paseo/pull/14989), [#14999](https://github.com/getpaseo/paseo/pull/14999), [#15058](https://github.com/getpaseo/paseo/pull/15058), [#15190](https://github.com/getpaseo/paseo/pull/15190))
- 新增在直连与 Tailscale 连接上传超过 50 MB 的文件（中继路径仍限制为 50 MB）([#14594](https://github.com/getpaseo/paseo/pull/14594))
- 新增用于最大化与还原当前聚焦分屏窗格的键盘快捷键 ([#14585](https://github.com/getpaseo/paseo/pull/14585))
- 为 OpenAI 兼容语音端点新增自定义模型与音色 ID 输入以及无密钥选项 ([#15074](https://github.com/getpaseo/paseo/pull/15074))
- 新增实时探测 Claude Code 模型与思考强度选项，并在 CLI 或配置变更时自动刷新 ([#14430](https://github.com/getpaseo/paseo/pull/14430), [#14456](https://github.com/getpaseo/paseo/pull/14456), [#14488](https://github.com/getpaseo/paseo/pull/14488))
- 新增 Antigravity CLI 更新检查与应用内 `agy update`，并将用量查询切换至 `agy usage` ([#15213](https://github.com/getpaseo/paseo/pull/15213), [#15225](https://github.com/getpaseo/paseo/pull/15225))
- 新增通过 SDK 与 daemon API 在不发送提示词的情况下切换对话 Provider ([#15200](https://github.com/getpaseo/paseo/pull/15200))
- 新增可选的 `daemon.defaultSystemPrompt` 配置，让 Agent 知道自己运行在 Paseo 中 ([#15320](https://github.com/getpaseo/paseo/pull/15320))
- 在欢迎页面新增 Paseo 安装指引 ([#14622](https://github.com/getpaseo/paseo/pull/14622))
- 新增可手动关闭的 Composer 错误横幅 ([#14608](https://github.com/getpaseo/paseo/pull/14608))
- 为 `Create agent` 工具行新增 Provider 图标与模型名称 ([#14694](https://github.com/getpaseo/paseo/pull/14694), [#14772](https://github.com/getpaseo/paseo/pull/14772))
- 为全部 23 个浏览器工具新增类型化输出，并在 Pi codemode 中内联显示 `browser_screenshot` 截图 ([#14163](https://github.com/getpaseo/paseo/pull/14163), [#14180](https://github.com/getpaseo/paseo/pull/14180), [#14192](https://github.com/getpaseo/paseo/pull/14192))
- 为实验性 GPUI 桌面客户端新增系统通知、听写、Markdown 文本选中、分屏窗格、系统文件拖拽、剪贴板图片粘贴、虚拟化 diff 与右键菜单 ([#13990](https://github.com/getpaseo/paseo/pull/13990), [#14051](https://github.com/getpaseo/paseo/pull/14051), [#14055](https://github.com/getpaseo/paseo/pull/14055), [#14133](https://github.com/getpaseo/paseo/pull/14133), [#14154](https://github.com/getpaseo/paseo/pull/14154), [#14156](https://github.com/getpaseo/paseo/pull/14156), [#14350](https://github.com/getpaseo/paseo/pull/14350), [#14422](https://github.com/getpaseo/paseo/pull/14422), [#14476](https://github.com/getpaseo/paseo/pull/14476))

### 改进

- 在宽屏下将 Provider、项目与 Agent 配置列表与其详情页左右并排显示 ([#14901](https://github.com/getpaseo/paseo/pull/14901), [#14911](https://github.com/getpaseo/paseo/pull/14911), [#14959](https://github.com/getpaseo/paseo/pull/14959), [#15015](https://github.com/getpaseo/paseo/pull/15015))
- 统一文件拖入、工作区标签页、分屏、设置列表与侧边栏排序的拖拽体验 ([#15027](https://github.com/getpaseo/paseo/pull/15027), [#15045](https://github.com/getpaseo/paseo/pull/15045), [#15065](https://github.com/getpaseo/paseo/pull/15065), [#15086](https://github.com/getpaseo/paseo/pull/15086), [#15111](https://github.com/getpaseo/paseo/pull/15111), [#15116](https://github.com/getpaseo/paseo/pull/15116), [#15193](https://github.com/getpaseo/paseo/pull/15193), [#15209](https://github.com/getpaseo/paseo/pull/15209))
- 为休眠对话缓存模式、控件与斜杠命令，打开空闲对话时无需唤醒 Provider 即可立即使用 ([#14306](https://github.com/getpaseo/paseo/pull/14306), [#14323](https://github.com/getpaseo/paseo/pull/14323), [#14327](https://github.com/getpaseo/paseo/pull/14327), [#14330](https://github.com/getpaseo/paseo/pull/14330), [#14341](https://github.com/getpaseo/paseo/pull/14341))
- 主机短暂断开期间保持终端、定时任务、heartbeat、用量、标签、搜索与设置可见，不再闪现加载态 ([#14968](https://github.com/getpaseo/paseo/pull/14968), [#14993](https://github.com/getpaseo/paseo/pull/14993), [#15030](https://github.com/getpaseo/paseo/pull/15030), [#15052](https://github.com/getpaseo/paseo/pull/15052), [#15084](https://github.com/getpaseo/paseo/pull/15084), [#15095](https://github.com/getpaseo/paseo/pull/15095), [#15101](https://github.com/getpaseo/paseo/pull/15101), [#15113](https://github.com/getpaseo/paseo/pull/15113), [#15114](https://github.com/getpaseo/paseo/pull/15114), [#15122](https://github.com/getpaseo/paseo/pull/15122))
- 通过并行加载插件、预编译内置插件、保持共享 OpenCode 服务常驻与限制目录扫描并发，加快 daemon 启动与大型工作区响应 ([#14427](https://github.com/getpaseo/paseo/pull/14427), [#14443](https://github.com/getpaseo/paseo/pull/14443), [#14447](https://github.com/getpaseo/paseo/pull/14447), [#14454](https://github.com/getpaseo/paseo/pull/14454), [#14475](https://github.com/getpaseo/paseo/pull/14475), [#14479](https://github.com/getpaseo/paseo/pull/14479), [#14480](https://github.com/getpaseo/paseo/pull/14480), [#14481](https://github.com/getpaseo/paseo/pull/14481), [#14484](https://github.com/getpaseo/paseo/pull/14484))
- 加快 iOS 与 Android 上的工作区切换、抽屉滑动、对话滚动与 diff 滚动 ([#14296](https://github.com/getpaseo/paseo/pull/14296), [#14298](https://github.com/getpaseo/paseo/pull/14298), [#14314](https://github.com/getpaseo/paseo/pull/14314), [#14315](https://github.com/getpaseo/paseo/pull/14315), [#14316](https://github.com/getpaseo/paseo/pull/14316), [#14317](https://github.com/getpaseo/paseo/pull/14317), [#14328](https://github.com/getpaseo/paseo/pull/14328), [#14337](https://github.com/getpaseo/paseo/pull/14337), [#14339](https://github.com/getpaseo/paseo/pull/14339), [#14357](https://github.com/getpaseo/paseo/pull/14357), [#14397](https://github.com/getpaseo/paseo/pull/14397), [#14423](https://github.com/getpaseo/paseo/pull/14423), [#14449](https://github.com/getpaseo/paseo/pull/14449), [#14508](https://github.com/getpaseo/paseo/pull/14508), [#14542](https://github.com/getpaseo/paseo/pull/14542), [#14595](https://github.com/getpaseo/paseo/pull/14595), [#14604](https://github.com/getpaseo/paseo/pull/14604), [#14831](https://github.com/getpaseo/paseo/pull/14831), [#14888](https://github.com/getpaseo/paseo/pull/14888), [#15051](https://github.com/getpaseo/paseo/pull/15051), [#15068](https://github.com/getpaseo/paseo/pull/15068), [#15090](https://github.com/getpaseo/paseo/pull/15090), [#15161](https://github.com/getpaseo/paseo/pull/15161), [#15163](https://github.com/getpaseo/paseo/pull/15163), [#15166](https://github.com/getpaseo/paseo/pull/15166), [#15178](https://github.com/getpaseo/paseo/pull/15178), [#15180](https://github.com/getpaseo/paseo/pull/15180), [#15187](https://github.com/getpaseo/paseo/pull/15187), [#15188](https://github.com/getpaseo/paseo/pull/15188), [#15308](https://github.com/getpaseo/paseo/pull/15308))
- 加快 diff 滚动、侧边栏拖拽、分屏工作区恢复、目录搜索、中继加解密以及 Claude、OpenCode、ACP 与 Pi 会话记录解析 ([#10493](https://github.com/getpaseo/paseo/pull/10493), [#10495](https://github.com/getpaseo/paseo/pull/10495), [#10664](https://github.com/getpaseo/paseo/pull/10664), [#10668](https://github.com/getpaseo/paseo/pull/10668), [#12496](https://github.com/getpaseo/paseo/pull/12496), [#12498](https://github.com/getpaseo/paseo/pull/12498), [#12501](https://github.com/getpaseo/paseo/pull/12501), [#12516](https://github.com/getpaseo/paseo/pull/12516), [#12519](https://github.com/getpaseo/paseo/pull/12519), [#12528](https://github.com/getpaseo/paseo/pull/12528), [#12530](https://github.com/getpaseo/paseo/pull/12530), [#12535](https://github.com/getpaseo/paseo/pull/12535), [#12537](https://github.com/getpaseo/paseo/pull/12537), [#12538](https://github.com/getpaseo/paseo/pull/12538), [#12541](https://github.com/getpaseo/paseo/pull/12541), [#12545](https://github.com/getpaseo/paseo/pull/12545), [#12547](https://github.com/getpaseo/paseo/pull/12547), [#12548](https://github.com/getpaseo/paseo/pull/12548), [#12554](https://github.com/getpaseo/paseo/pull/12554), [#12557](https://github.com/getpaseo/paseo/pull/12557), [#12559](https://github.com/getpaseo/paseo/pull/12559), [#12589](https://github.com/getpaseo/paseo/pull/12589), [#12596](https://github.com/getpaseo/paseo/pull/12596), [#13823](https://github.com/getpaseo/paseo/pull/13823), [#14024](https://github.com/getpaseo/paseo/pull/14024), [#14676](https://github.com/getpaseo/paseo/pull/14676), [#14677](https://github.com/getpaseo/paseo/pull/14677), [#14796](https://github.com/getpaseo/paseo/pull/14796), [#14797](https://github.com/getpaseo/paseo/pull/14797), [#14799](https://github.com/getpaseo/paseo/pull/14799), [#14956](https://github.com/getpaseo/paseo/pull/14956), [#14961](https://github.com/getpaseo/paseo/pull/14961), [#15141](https://github.com/getpaseo/paseo/pull/15141), [#15148](https://github.com/getpaseo/paseo/pull/15148)，贡献者：[@maci0](https://github.com/maci0), [@KiritoXDone](https://github.com/KiritoXDone))
- 自动回收较旧的隐藏对话记录以控制长时间运行时的内存占用 ([#14441](https://github.com/getpaseo/paseo/pull/14441))
- 桌面端启动时在内置 daemon 就绪后立即连接，不再等待 2 秒重试 ([#15324](https://github.com/getpaseo/paseo/pull/15324))
- 使 `paseo logs --tail`、`--since` 与 `--follow` 按分页读取，不再下载完整对话历史 ([#15198](https://github.com/getpaseo/paseo/pull/15198), [#15250](https://github.com/getpaseo/paseo/pull/15250))
- 使 `0.23.0` 客户端向前兼容新版主机的登录流程 ([#15307](https://github.com/getpaseo/paseo/pull/15307))

### 变更

- 将 **新建终端** 的主快捷键改为 `Cmd+J` / `Ctrl+J`（保留 ``Ctrl+` `` 与 ``Ctrl+Shift+` `` 作为别名）([#15157](https://github.com/getpaseo/paseo/pull/15157))
- 在 Git 菜单中用 **同步** 替换 **Pull and push** 并移除 **归档** ([#15317](https://github.com/getpaseo/paseo/pull/15317))
- 新安装用户在深色系统下的默认 **跟随系统** 主题改为纯黑 ([#14852](https://github.com/getpaseo/paseo/pull/14852))
- 在应用、CLI 与服务端统一使用 **账户** 与 **登录** 作为访问控制术语 ([#15136](https://github.com/getpaseo/paseo/pull/15136), [#15201](https://github.com/getpaseo/paseo/pull/15201))
- 将空白的 `PASEO_HOME` 视为未设置（默认 `~/.paseo`）([#14490](https://github.com/getpaseo/paseo/pull/14490))

### 插件

- 新增 `addCodeBlockRenderer`（含 `closed` 与 `messagePhase`），支持自定义 Markdown 围栏代码块渲染 ([#14870](https://github.com/getpaseo/paseo/pull/14870), [#15302](https://github.com/getpaseo/paseo/pull/15302)，贡献者：[@GeorgeR](https://github.com/GeorgeR))
- 新增 `addMarkdownMatcher`，支持在对话 Markdown 中匹配并渲染自定义内联链接与模式 ([#14853](https://github.com/getpaseo/paseo/pull/14853), [#14886](https://github.com/getpaseo/paseo/pull/14886), [#14891](https://github.com/getpaseo/paseo/pull/14891))
- 为服务端插件与插件 Provider 新增数据目录、主机标识、异步启动生命周期与共享认证来源 ([#13418](https://github.com/getpaseo/paseo/pull/13418), [#14455](https://github.com/getpaseo/paseo/pull/14455))
- 在各类插件界面入口中新增 `navigation`（`openAgent`、`openWorkspace`、`openBrowser`）([#11787](https://github.com/getpaseo/paseo/pull/11787)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- 扩展 `@getpaseo/client` 与插件 SDK 能力，覆盖 Agent、子 Agent、终端、工作区、定时任务、项目、会话导入、`usage.list()`、`paseo.access` 与 `PluginTheme.appearance` ([#14175](https://github.com/getpaseo/paseo/pull/14175), [#14896](https://github.com/getpaseo/paseo/pull/14896), [#14899](https://github.com/getpaseo/paseo/pull/14899), [#14900](https://github.com/getpaseo/paseo/pull/14900), [#14906](https://github.com/getpaseo/paseo/pull/14906), [#14908](https://github.com/getpaseo/paseo/pull/14908), [#14918](https://github.com/getpaseo/paseo/pull/14918), [#14925](https://github.com/getpaseo/paseo/pull/14925), [#14931](https://github.com/getpaseo/paseo/pull/14931), [#14954](https://github.com/getpaseo/paseo/pull/14954), [#14963](https://github.com/getpaseo/paseo/pull/14963), [#14967](https://github.com/getpaseo/paseo/pull/14967), [#14978](https://github.com/getpaseo/paseo/pull/14978))
- 使继承自内置或插件 Provider 的自定义 Provider 自动继承其图标与主机能力 ([#13153](https://github.com/getpaseo/paseo/pull/13153)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复重连主机后插件页面丢失模型列表的问题 ([#14589](https://github.com/getpaseo/paseo/pull/14589)，贡献者：[@is-pan](https://github.com/is-pan))
- 修复点击插件按钮时菜单在所有已挂载副本上同时弹出的问题 ([#10131](https://github.com/getpaseo/paseo/pull/10131)，贡献者：[@ttquoccuong](https://github.com/ttquoccuong), [@JasprW](https://github.com/JasprW))
- 修复连续的插件工具行之间出现空隙而未紧凑堆叠的问题 ([#14879](https://github.com/getpaseo/paseo/pull/14879)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复交互式 Markdown 代码块渲染器在更新时卸载、错误拆分列表或标签解码异常的问题 ([#15294](https://github.com/getpaseo/paseo/pull/15294), [#15295](https://github.com/getpaseo/paseo/pull/15295)，贡献者：[@GeorgeR](https://github.com/GeorgeR))
- 修复协作者打开插件页面时报未授权错误的问题 ([#14731](https://github.com/getpaseo/paseo/pull/14731))
- 修复插件时间线投影丢失用户图片、提示词作者或 Provider 切换事件的问题 ([#14866](https://github.com/getpaseo/paseo/pull/14866))

### 修复

- 修复在变更面板丢弃已删除文件时误删同路径无关未跟踪文件的问题 ([#15126](https://github.com/getpaseo/paseo/pull/15126)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 **全部提交** 直接提交未解决的合并冲突标记的问题 ([#15309](https://github.com/getpaseo/paseo/pull/15309)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 **拉取** 中止正在进行的合并或变基并丢弃已暂存冲突解决结果的问题 ([#15124](https://github.com/getpaseo/paseo/pull/15124)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复变基冲突期间 **推送** 将分离的变基 `HEAD` 推送到原分支的问题 ([#15128](https://github.com/getpaseo/paseo/pull/15128)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复分支被删除后 **切换分支** 误检出同名标签或重复创建已有跟踪分支的问题 ([#15133](https://github.com/getpaseo/paseo/pull/15133)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复归档工作区时未警告嵌套 worktree 中的未提交更改或仅存于子模块的提交即直接删除的问题 ([#14655](https://github.com/getpaseo/paseo/pull/14655), [#14975](https://github.com/getpaseo/paseo/pull/14975)，贡献者：[@qiushi-dev](https://github.com/qiushi-dev))
- 修复旧版 daemon 将含 `\r` 的文件名列为父目录时文件浏览器崩溃的问题 ([#15139](https://github.com/getpaseo/paseo/pull/15139)，贡献者：[@Zanger67](https://github.com/Zanger67))
- 修复轮次进行中刷新对话重复显示早前回复或在轮次结束时截断长回复的问题 ([#15002](https://github.com/getpaseo/paseo/pull/15002), [#15218](https://github.com/getpaseo/paseo/pull/15218))
- 修复 daemon 遗漏消息后对话在重连后一直落后的问题 ([#14969](https://github.com/getpaseo/paseo/pull/14969))
- 修复在单个工作区中快速创建或归档 17 个及以上根 Agent 时触发 React 崩溃的问题 ([#14271](https://github.com/getpaseo/paseo/pull/14271))
- 修复 Web 端与桌面端切换回已保留对话时停在距底部约 41 px 处的问题 ([#14049](https://github.com/getpaseo/paseo/pull/14049))
- 修复 Web 端与桌面端附件类型标签换行时附件条持续抖动的问题 ([#14554](https://github.com/getpaseo/paseo/pull/14554)，贡献者：[@ZionJura](https://github.com/ZionJura))
- 修复 175% 等非整数缩放比例下 Mermaid 流程图长标签被裁切的问题 ([#14193](https://github.com/getpaseo/paseo/pull/14193)，贡献者：[@hadarhe](https://github.com/hadarhe), [@jasonhnd](https://github.com/jasonhnd))
- 修复渲染途中 iframe 重载导致 Mermaid 图表卡在原始源码的问题 ([#14827](https://github.com/getpaseo/paseo/pull/14827)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复 Web 端与桌面端在提问卡片的单选与复选选项上按回车无效的问题 ([#15254](https://github.com/getpaseo/paseo/pull/15254)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya))
- 修复 Web 端与桌面端无法选中或复制语音模式朗读回复文本的问题 ([#14616](https://github.com/getpaseo/paseo/pull/14616)，贡献者：[@bg172](https://github.com/bg172))
- 修复附加名称含 `%` 的文件失败或误读相邻文件的问题 ([#14500](https://github.com/getpaseo/paseo/pull/14500))
- 修复 **重命名工作区** 被背后页面抢占焦点的问题 ([#14532](https://github.com/getpaseo/paseo/pull/14532))
- 修复在右侧边栏布局不同的工作区之间切换时旧对话闪现在新布局中的问题 ([#15159](https://github.com/getpaseo/paseo/pull/15159))
- 修复保存了大量文件标签页的工作区即使侧边栏关闭也在重载时卡顿的问题 ([#14586](https://github.com/getpaseo/paseo/pull/14586))
- 修复 Git 状态加载完成前 **定时任务** 隐藏 **项目目录** 与 **新建 worktree** 的问题 ([#14779](https://github.com/getpaseo/paseo/pull/14779))
- 修复共享对话中的提示词作者与头像在重连或刷新后消失的问题 ([#14730](https://github.com/getpaseo/paseo/pull/14730))
- 修复 iOS Composer 在文本中间编辑时打断日语和韩语输入法拼写并导致光标跳动的问题 ([#6429](https://github.com/getpaseo/paseo/pull/6429)，贡献者：[@yayugu](https://github.com/yayugu))
- 修复 iOS 长按包含图片的 Markdown 链接导致闪退的问题 ([#14688](https://github.com/getpaseo/paseo/pull/14688)，贡献者：[@luoph](https://github.com/luoph))
- 修复 iOS 发送多行消息并收起键盘后 Composer 悬浮遮挡对话的问题 ([#14673](https://github.com/getpaseo/paseo/pull/14673))
- 修复 iOS 与 GPUI 代码块忽略所选 **语法主题** 的问题 ([#14032](https://github.com/getpaseo/paseo/pull/14032))
- 修复 Android 点击 Markdown 表格内链接无响应的问题 ([#14725](https://github.com/getpaseo/paseo/pull/14725)，贡献者：[@Sibirius](https://github.com/Sibirius))
- 修复平板与折叠屏拖动变更面板文件树分隔条崩溃的问题 ([#14836](https://github.com/getpaseo/paseo/pull/14836))
- 修复手机重新打开变更侧边栏时 diff 滚动位置重置或标题错位，以及 Android 上相邻文件亚像素抖动的问题 ([#15287](https://github.com/getpaseo/paseo/pull/15287), [#15319](https://github.com/getpaseo/paseo/pull/15319))
- 修复 iOS 自动切换主题后紧凑侧边栏按压高亮闪现旧主题颜色的问题 ([#15263](https://github.com/getpaseo/paseo/pull/15263))
- 修复折叠 iPhone Duo 布局裁切变更视图以及背景工作区按钮穿透 Agent 设置响应点击的问题 ([#14986](https://github.com/getpaseo/paseo/pull/14986), [#15016](https://github.com/getpaseo/paseo/pull/15016)，贡献者：[@As-ra-i](https://github.com/As-ra-i))
- 修复平板与折叠屏触控标签页关闭按钮裁切短标题，以及原生下拉按钮在行内异常拉宽的问题 ([#14631](https://github.com/getpaseo/paseo/pull/14631), [#15224](https://github.com/getpaseo/paseo/pull/15224), [#15323](https://github.com/getpaseo/paseo/pull/15323))
- 修复 Windows Electron 中点击紧凑工作区抽屉里的 **显示** 按钮拖动窗口的问题 ([#14335](https://github.com/getpaseo/paseo/pull/14335)，贡献者：[@GeorgeR](https://github.com/GeorgeR))
- 修复 Windows 任务栏图标显示偏小的问题 ([#14418](https://github.com/getpaseo/paseo/pull/14418)，贡献者：[@yayugu](https://github.com/yayugu))
- 修复 Electron 在 CLI 透传模式下向 `stdout` 输出带时间戳启动日志的问题 ([#15242](https://github.com/getpaseo/paseo/pull/15242)，贡献者：[@vicpon](https://github.com/vicpon))
- 修复安装于 `Program Files` 时 `paseo .` 与 `paseo agent open` 找不到 Windows 桌面应用的问题 ([#15247](https://github.com/getpaseo/paseo/pull/15247)，贡献者：[@may1102-1909](https://github.com/may1102-1909))
- 修复上游压缩包更新后 Parakeet v2 与 v3 本地听写下载因大小不匹配失败的问题 ([#14511](https://github.com/getpaseo/paseo/pull/14511), [#15059](https://github.com/getpaseo/paseo/pull/15059)，贡献者：[@BajajGirik](https://github.com/BajajGirik))
- 修复缓存的本地听写回放超时以及转录中途切换对话丢失转录结果的问题 ([#15036](https://github.com/getpaseo/paseo/pull/15036), [#15171](https://github.com/getpaseo/paseo/pull/15171))
- 修复会话加载期间发送的 Claude Code 消息被丢弃或在错误轮次收到回复的问题 ([#14686](https://github.com/getpaseo/paseo/pull/14686))
- 修复 Claude Code 上下文压缩跨越两页时间线时加载指示器一直转圈的问题 ([#14979](https://github.com/getpaseo/paseo/pull/14979))
- 修复重连失败后 Codex Agent 一直卡在运行中状态的问题 ([#14545](https://github.com/getpaseo/paseo/pull/14545)，贡献者：[@thomasvan](https://github.com/thomasvan))
- 修复关闭 Agent 与轮次完成并发时 **重新加载** 遗漏 Codex 最后一条回复的问题 ([#15267](https://github.com/getpaseo/paseo/pull/15267)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复 daemon 崩溃后原生 Codex 子 Agent 永久停留在运行中状态的问题 ([#14758](https://github.com/getpaseo/paseo/pull/14758)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复提问卡片打开期间引导 OpenCode 会关闭提问并丢弃引导消息的问题 ([#13683](https://github.com/getpaseo/paseo/pull/13683)，贡献者：[@Tong-bit-art](https://github.com/Tong-bit-art), [@puchkoff](https://github.com/puchkoff))
- 修复 OpenCode 网页搜索在时间线中显示为未知工具的问题 ([#12240](https://github.com/getpaseo/paseo/pull/12240)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复引导活跃的 Antigravity 轮次时误取消正在运行的工具的问题 ([#14432](https://github.com/getpaseo/paseo/pull/14432)，贡献者：[@biodigitalfish](https://github.com/biodigitalfish), [@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- 修复 Antigravity 带框错误显示为已完成轮次而非失败轮次的问题 ([#14535](https://github.com/getpaseo/paseo/pull/14535)，贡献者：[@shofel](https://github.com/shofel))
- 修复配额桶超过 100% 时 Antigravity 用量消失的问题 ([#14786](https://github.com/getpaseo/paseo/pull/14786)，贡献者：[@kim0](https://github.com/kim0))
- 修复高级额度达到 100% 后 Copilot 用量将其隐藏的问题 ([#15176](https://github.com/getpaseo/paseo/pull/15176)，贡献者：[@DANamic](https://github.com/DANamic))
- 修复启动耗时超过 10 秒的主机上 Mistral Vibe 登录校验失败的问题 ([#14590](https://github.com/getpaseo/paseo/pull/14590))
- 修复 Pi `codemode` 脚本工具调用拆分为多张独立卡片并导致历史膨胀的问题 ([#14962](https://github.com/getpaseo/paseo/pull/14962))
- 修复取消运行中的 Agent 仍将对话标为未读并发送已完成推送的问题 ([#12394](https://github.com/getpaseo/paseo/pull/12394)，贡献者：[@x9x9x9x9x9x91](https://github.com/x9x9x9x9x9x91))
- 修复受限会话无法附加文件或加载已上传图片预览的问题 ([#15296](https://github.com/getpaseo/paseo/pull/15296))
- 修复设置首个主机密码期间被撤销的设备会话重新变为可恢复状态的问题 ([#14789](https://github.com/getpaseo/paseo/pull/14789))
- 修复完成 SQLite 工作区迁移后回退到旧版 daemon 无法启动的问题 ([#14669](https://github.com/getpaseo/paseo/pull/14669))
- 修复 Windows 清理旧终端 worker 导致 daemon 退出，以及后台 Git 读取在关闭后继续运行的问题 ([#14507](https://github.com/getpaseo/paseo/pull/14507), [#14515](https://github.com/getpaseo/paseo/pull/14515))
- 修复 Linux daemon 在事件循环卡顿或 stdio socket 丢失后进程启动器挂起的问题 ([#15067](https://github.com/getpaseo/paseo/pull/15067))
- 修复瞬时 `EMFILE`、`EAGAIN` 或 `ENOMEM` 进程创建错误将已安装 Provider CLI 误报为不可用的问题 ([#15025](https://github.com/getpaseo/paseo/pull/15025)，贡献者：[@ldming](https://github.com/ldming))
- 修复单个停滞客户端断开共享同一已连接主机路由的其他客户端的问题 ([#14646](https://github.com/getpaseo/paseo/pull/14646))
- 修复畸形会话帧导致客户端崩溃、文件上传缺少上限以及慢速同步追赶期间内存无限增长的问题 ([#13893](https://github.com/getpaseo/paseo/pull/13893), [#14058](https://github.com/getpaseo/paseo/pull/14058)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复缩放缺少尾部 EOI 标记的 JPEG 截图报错 `ImageDecodeError` 的问题 ([#14893](https://github.com/getpaseo/paseo/pull/14893)，贡献者：[@Gauravchaudhary76](https://github.com/Gauravchaudhary76))
- 修复超过 20,000 个条目的工作区中指向嵌套仓库的文件链接报错 `No file found` 的问题 ([#14728](https://github.com/getpaseo/paseo/pull/14728)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya))
- 修复导入中途移除项目导致会话卡在已导入状态的问题 ([#14715](https://github.com/getpaseo/paseo/pull/14715)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复远程子 Agent 未执行轮次即唤醒或遗漏完成通知时父 Agent 一直等待的问题 ([#14324](https://github.com/getpaseo/paseo/pull/14324), [#14842](https://github.com/getpaseo/paseo/pull/14842))
- 修复向已连接主机调用 `create_agent` 时丢弃 `settings.systemPrompt` 的问题 ([#14706](https://github.com/getpaseo/paseo/pull/14706)，贡献者：[@feiiiiii5](https://github.com/feiiiiii5))
- 修复 `create_agent` MCP 说明向 Agent 作用域调用方推荐硬编码模型或暗示可创建本地工作区的问题 ([#12379](https://github.com/getpaseo/paseo/pull/12379)，贡献者：[@igayowai](https://github.com/igayowai); [#14643](https://github.com/getpaseo/paseo/pull/14643)，贡献者：[@Ben-Daming](https://github.com/Ben-Daming))
- 修复 Agent 工具拒绝 `5d` 等按天表示的时长并将 `1d12h` 误读为 `12h` 的问题 ([#15182](https://github.com/getpaseo/paseo/pull/15182)，贡献者：[@DANamic](https://github.com/DANamic))
- 修复 `paseo stop --all`、`paseo stop --cwd` 与 `paseo worktree ls` 遗漏前 200 条之后 Agent 的问题 ([#14120](https://github.com/getpaseo/paseo/pull/14120)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复实验性 GPUI 桌面端跳过客户端插件、按 `Cmd+W` / `Ctrl+W` 关闭窗口、无法渲染 Markdown 图片以及切换工作区时未聚焦 Composer 的问题 ([#13994](https://github.com/getpaseo/paseo/pull/13994), [#14345](https://github.com/getpaseo/paseo/pull/14345), [#14401](https://github.com/getpaseo/paseo/pull/14401), [#14424](https://github.com/getpaseo/paseo/pull/14424), [#14556](https://github.com/getpaseo/paseo/pull/14556), [#15237](https://github.com/getpaseo/paseo/pull/15237), [#15292](https://github.com/getpaseo/paseo/pull/15292)，贡献者：[@matchy233](https://github.com/matchy233))

## 0.22.4 - 2026-12-22

### 新增

- 在支持推送的 iOS 与非 F-Droid Android 构建的 **设置 → 通知** 中新增可选的 **隐藏通知预览** 开关，使经由 Expo、APNs 与 FCM 发送的通知载荷不包含消息正文、命令、路径与插件详情 ([#13799](https://github.com/getpaseo/paseo/pull/13799))

### 变更

- 将 Docker 基础镜像从 Debian 12（`node:22-bookworm-slim`）升级至 Debian 13（`node:22-trixie-slim`），使通过 `apt-get` 安装软件包的子镜像获得 Debian 13 软件包（如 Git 2.47.3）([#14272](https://github.com/getpaseo/paseo/pull/14272)，贡献者：[@ShockaKhan](https://github.com/ShockaKhan))

### 修复

- 修复 iPad 与桌面端宽屏原生对话框从底部滑入滑出，而非与遮罩一同淡入淡出的问题 ([#13995](https://github.com/getpaseo/paseo/pull/13995))
- 修复在设置中调大界面字号时，侧边栏工作区行、分组标题与分区标题仍保持固定高度的问题 ([#12957](https://github.com/getpaseo/paseo/pull/12957)，贡献者：[@jasonhnd](https://github.com/jasonhnd))
- 修复将标签页拖至 HTML 预览上方时拖拽停滞且无法分屏的问题 ([#14187](https://github.com/getpaseo/paseo/pull/14187)，贡献者：[@haehoonseo](https://github.com/haehoonseo))
- 修复桌面端与 Web 端聊天消息中由中日韩标点分隔的行内代码未能换行并溢出窗格的问题 ([#14489](https://github.com/getpaseo/paseo/pull/14489))
- 修复在桌面端浏览器地址栏按下回车时，同 URL 导航事件导致已输入网址被丢弃或覆盖的问题 ([#14204](https://github.com/getpaseo/paseo/pull/14204))
- 修复文件浏览器中 **复制路径** 与 **复制相对路径** 裁剪文件名首尾空格的问题 ([#14399](https://github.com/getpaseo/paseo/pull/14399)，贡献者：[@vh53](https://github.com/vh53))
- 修复停止语音模式期间若收到延迟的转录或轮次事件，思考提示音持续循环播放的问题 ([#13975](https://github.com/getpaseo/paseo/pull/13975))
- 修复语音模式 TTS 句子之间出现明显停顿的问题，现可提前发送最多两段未确认的音频 ([#14374](https://github.com/getpaseo/paseo/pull/14374)，贡献者：[@bg172](https://github.com/bg172))
- 修复带网关前缀的 Claude 模型 ID（例如 `gateway/claude-opus-5-5[1m]`）在底层模型支持时缺少 `xhigh` 思考选项的问题 ([#12941](https://github.com/getpaseo/paseo/pull/12941)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复 OpenCode 步骤用量报告在会话刷新后误取后续步骤的 token 总数与模型上限的问题 ([#13726](https://github.com/getpaseo/paseo/pull/13726)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 OpenCode v2 命令切换模式后，Composer 仍显示旧模式的问题 ([#14396](https://github.com/getpaseo/paseo/pull/14396)，贡献者：[@axsuul](https://github.com/axsuul))
- 修复返回文本包含原始 U+2028 或 U+2029 Unicode 分隔符时，Muse 轮次报错 `Invalid MSP frame` 的问题 ([#8626](https://github.com/getpaseo/paseo/pull/8626)，贡献者：[@kbitz](https://github.com/kbitz), [@pernakor](https://github.com/pernakor))
- 修复对话回退终止轮次后，后台子 Agent 状态停留在运行中的问题 ([#14312](https://github.com/getpaseo/paseo/pull/14312))
- 修复回退对话时隐藏了一并发送的排队消息及其回复的问题 ([#14461](https://github.com/getpaseo/paseo/pull/14461)，贡献者：[@NightMachinery](https://github.com/NightMachinery))
- 修复本地 Agent 之间排队的后续消息显示发送方初始创建标题而非重命名后标题的问题 ([#14363](https://github.com/getpaseo/paseo/pull/14363))
- 修复 Copilot Free 用量报告遗漏对话额度与内联补全额度，并将已禁用的高级额度显示为已用尽的问题 ([#14094](https://github.com/getpaseo/paseo/pull/14094))
- 修复 `servicePorts.portScript` 绕过插件 `command.run.before` 钩子的问题，现以 `purpose: "port"` 调用以允许插件包装或拒绝端口脚本 ([#14382](https://github.com/getpaseo/paseo/pull/14382)，贡献者：[@mygrexit](https://github.com/mygrexit))
- 修复头部无法验证为基仓库存活分支的变更请求（如 Gitea、Forgejo 或 Codeberg 上的 pull-ref 头部）自动运行工作区 setup、脚本与 teardown 的问题 ([#14503](https://github.com/getpaseo/paseo/pull/14503))
- 修复未提交、基分支与提交 diff 执行仓库 `textconv` 驱动、桌面端开发工作区 Git 检查缺少 `core.fsmonitor=false` 与 `safe.bareRepository=explicit`，以及被包装的 Claude 会话在启动包装之外执行 `--version` 的问题 ([#14450](https://github.com/getpaseo/paseo/pull/14450))
- 修复在 `references` 为 `null` 的旧版 GitLab 响应上解析合并请求状态时报错 `GitLab CLI command failed` 的问题 ([#6501](https://github.com/getpaseo/paseo/pull/6501))
- 修复将已检出分支合并至基分支时误合并同名标签的问题 ([#13989](https://github.com/getpaseo/paseo/pull/13989)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复本地存在与分支同名的标签时，推送或创建 PR 报错 `src refspec ... matches more than one` 的问题 ([#13983](https://github.com/getpaseo/paseo/pull/13983)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复分支更新与提交历史将短分支名解析为同名标签的问题 ([#14098](https://github.com/getpaseo/paseo/pull/14098)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复启用 `diff.relative=true` 时，在嵌套工作区查看提交历史返回被截断或错位文件路径的问题 ([#13981](https://github.com/getpaseo/paseo/pull/13981)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复分支切换器拒绝 `fix/#123-login` 或非 ASCII 名称等合法 Git 分支名的问题 ([#14413](https://github.com/getpaseo/paseo/pull/14413)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复带 UTF-8 BOM 的 `paseo.json` 被判定为无效 JSON 的问题 ([#14412](https://github.com/getpaseo/paseo/pull/14412)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复在工作区目录尚未存在前开始监听时，`paseo.json` 实时更新永久停用的问题 ([#14047](https://github.com/getpaseo/paseo/pull/14047))
- 修复跨越 2 秒 racy write 边界时错误丢弃 Git 元数据缓存并产生多余 Git 子进程的问题 ([#14440](https://github.com/getpaseo/paseo/pull/14440))
- 修复未安装且无已缓存就绪目录的 Provider 每 30 分钟在后台刷新时记录警告日志的问题 ([#14059](https://github.com/getpaseo/paseo/pull/14059))
- 修复原生 Windows 主机在图标设为自动时始终显示服务器图标，未能根据 SMBIOS 机箱类型识别笔记本、台式机或迷你主机的问题 ([#14305](https://github.com/getpaseo/paseo/pull/14305)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复远程主机在回复前断开连接时，跨主机 MCP `create_agent` 与 `create_workspace` 调用永久挂起的问题 ([#14332](https://github.com/getpaseo/paseo/pull/14332))
- 修复 MCP `create_schedule` 与 `update_schedule` 从 daemon 目录而非调用 Agent 目录解析相对 `cwd`，以及更新时跳过 `~` 展开的问题 ([#14411](https://github.com/getpaseo/paseo/pull/14411)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复客户端追赶重放丢弃 epoch 不匹配的挂起帧或并发执行重叠追赶，以及中继刷新失败丢失或乱序缓冲帧的问题 ([#13895](https://github.com/getpaseo/paseo/pull/13895)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复中继安全通道在建立连接前超过 200 条排队发送时静默丢弃最早帧而非拒绝超出部分的问题 ([#14065](https://github.com/getpaseo/paseo/pull/14065)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复 POSIX 上 Agent `--cwd` 过滤将反斜杠视为路径分隔符而误匹配 `team\archive` 等同级目录的问题 ([#13985](https://github.com/getpaseo/paseo/pull/13985)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `paseo stop` 与 `paseo delete` 接受 ID、`--cwd` 与 `--all` 的冲突组合而非报错 `INVALID_OPTIONS` 的问题 ([#14102](https://github.com/getpaseo/paseo/pull/14102)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复本地 `paseo schedule create` 与 `update` 直接保存相对 `--cwd` 路径而未基于调用方目录解析的问题 ([#13987](https://github.com/getpaseo/paseo/pull/13987)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复本地 `paseo terminal create` 与 `ls` 拒绝相对 `--cwd` 路径而未基于调用方目录解析的问题 ([#14096](https://github.com/getpaseo/paseo/pull/14096)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))

## 0.22.3 - 2026-12-22

### 新增

- 在 Claude Code 2.1.354 及以上版本的内置 Claude 目录中新增 Claude Opus 5.6（默认，支持快速模式）与 Claude Sonnet 5.6，并将 Opus 5.5 与 Sonnet 5.5 标记为上一代发布 ([#14389](https://github.com/getpaseo/paseo/pull/14389))

### 变更

- 将 `@anthropic-ai/claude-agent-sdk` 从 `0.3.326` 更新至 `0.3.354`

### 修复

- 修复自定义 Claude 模型使用未识别的小版本号（例如 `claude-opus-5-6`）时，在完成一轮对话后 Composer 选择器退回显示对应主版本标签的问题 ([#14380](https://github.com/getpaseo/paseo/pull/14380))
- 修复使用 OIDC 登录的 Mistral Vibe 3.2.7 账号在 macOS、Linux 及启用 `VIBE_TOKEN_STORE=file` 的 Windows 上未出现在用量中的问题 ([#14349](https://github.com/getpaseo/paseo/pull/14349))

## 0.22.2 - 2026-12-21

### 新增

- 新增内置 Mistral Vibe Provider（基于 `vibe-acp`），支持审批模式、按模型区分的思考强度以及安装与登录状态诊断 ([#14025](https://github.com/getpaseo/paseo/pull/14025), [#14062](https://github.com/getpaseo/paseo/pull/14062), [#14083](https://github.com/getpaseo/paseo/pull/14083), [#14085](https://github.com/getpaseo/paseo/pull/14085))
- 在用量弹窗中新增 Mistral Vibe 套餐用量与超额用量展示 ([#9041](https://github.com/getpaseo/paseo/pull/9041)，贡献者：[@wanno-drijfhout](https://github.com/wanno-drijfhout), [@web3isthefuture](https://github.com/web3isthefuture))
- 新增 `client.addSidebarFooterIcon` 与 `SidebarFooterIcon`，支持插件在侧边栏底部添加带徽章的紧凑图标按钮 ([#13543](https://github.com/getpaseo/paseo/pull/13543)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 为 `paseo hub export` 与 `paseo hub run` 新增对 `workflow_v2` 及未来 Hub 触发器格式的支持 ([#13745](https://github.com/getpaseo/paseo/pull/13745))

### 改进

- 缓存时间线行匹配结果以加快打开长轮次对话的速度 ([#13498](https://github.com/getpaseo/paseo/pull/13498)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- 扫描运行中的 Provider 子 Agent 时跳过空闲父 Agent 并分批读取活跃父 Agent ([#13883](https://github.com/getpaseo/paseo/pull/13883)，贡献者：[@maci0](https://github.com/maci0))
- 对同一主机上已认证的 GitHub Enterprise 仓库批量执行 PR 发现与状态检查轮询 ([#13914](https://github.com/getpaseo/paseo/pull/13914)，贡献者：[@jgiannuzzi](https://github.com/jgiannuzzi))
- 补全设置页面、主机导航、Git 提示与工作区标签中剩余的简体中文翻译 ([#6291](https://github.com/getpaseo/paseo/pull/6291)，贡献者：[@dillonzq](https://github.com/dillonzq), [@stevenwang288](https://github.com/stevenwang288))
- 补全移除工作区标签确认弹窗与新手引导项目选择按钮中缺失的俄语和阿拉伯语复数形式 ([#13863](https://github.com/getpaseo/paseo/pull/13863)，贡献者：[@is-pan](https://github.com/is-pan))

### 修复

- 修复打开空闲或重启后的对话时，模式选择器与 **回退** 菜单在发送消息前缺失的问题 ([#14294](https://github.com/getpaseo/paseo/pull/14294))
- 修复语音套件语言等较长的设置下拉菜单超出视口且无法滚动的问题 ([#14250](https://github.com/getpaseo/paseo/pull/14250)，贡献者：[@robinhur](https://github.com/robinhur))
- 修复粘贴同时包含文本与图片的剪贴板内容时丢弃文本，而不是同时粘贴文本并附加图片的问题 ([#6122](https://github.com/getpaseo/paseo/pull/6122)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复回退已发送消息时丢弃附件图片与已上传文件，未能将其恢复到 Composer 中的问题 ([#11467](https://github.com/getpaseo/paseo/pull/11467)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复使用 `Cmd+1`–`9` 或 `Ctrl+1`–`9` 切换回终端工作区后，终端需点击才重新获得输入焦点的问题 ([#7151](https://github.com/getpaseo/paseo/pull/7151)，贡献者：[@cih1120](https://github.com/cih1120))
- 修复在 Linux 与 Windows 上打开命令中心时按 `Ctrl+W` 关闭整个桌面端窗口的问题 ([#11279](https://github.com/getpaseo/paseo/pull/11279)，贡献者：[@danberindei](https://github.com/danberindei))
- 修复桌面端不移动指针连续点击标签页关闭按钮时，第二次点击选中下一个标签页而非将其关闭的问题 ([#13919](https://github.com/getpaseo/paseo/pull/13919)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复较长的 ACP 权限与提问选项标签被裁剪为单行而未在卡片内换行的问题 ([#13875](https://github.com/getpaseo/paseo/pull/13875)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复 Web 端与桌面端 Mermaid 甘特图仅以 240 px 宽度渲染且日期标签重叠，未能填满消息栏宽度的问题 ([#13190](https://github.com/getpaseo/paseo/pull/13190)，贡献者：[@jasonhnd](https://github.com/jasonhnd))
- 修复在 Android 上打开压缩 JSON 等高密度单行源码文件导致应用卡死的问题 ([#6447](https://github.com/getpaseo/paseo/pull/6447)，贡献者：[@ThePharmer](https://github.com/ThePharmer))
- 修复在移动端文件预览或子 Agent 底部弹窗内向右滑动时误打开背后工作区抽屉的问题 ([#11342](https://github.com/getpaseo/paseo/pull/11342))
- 修复另一台主机的标签目录先加载完成时，已保存的侧边栏标签筛选条件丢失较慢或离线主机标签的问题 ([#13948](https://github.com/getpaseo/paseo/pull/13948)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复工作区更新延迟到达时，工作区行将待处理权限请求隐藏在较新运行中对话之后的问题 ([#13282](https://github.com/getpaseo/paseo/pull/13282)，贡献者：[@jasonhnd](https://github.com/jasonhnd), [@jacob-dietle](https://github.com/jacob-dietle))
- 修复桌面端更新下载进度条未向屏幕阅读器暴露当前百分比值的问题 ([#13865](https://github.com/getpaseo/paseo/pull/13865)，贡献者：[@is-pan](https://github.com/is-pan))
- 修复桌面端 `browser_resize` 在页面视口尚未完成更新前即返回成功，导致紧接着的读取拿到旧尺寸的问题 ([#13957](https://github.com/getpaseo/paseo/pull/13957))
- 修复在上一段听写仍在转录时停止录音导致后续语音丢失或前段内容重复的问题 ([#7518](https://github.com/getpaseo/paseo/pull/7518)，贡献者：[@yuruiz](https://github.com/yuruiz))
- 修复听写返回空结果时静默丢弃录音，未说明空转录原因也未提供 **重试** 操作的问题 ([#8355](https://github.com/getpaseo/paseo/pull/8355)，贡献者：[@NightMachinery](https://github.com/NightMachinery))
- 修复听写发送未请求的内置英文转录指令，导致非英语语音识别出现偏差的问题 ([#8895](https://github.com/getpaseo/paseo/pull/8895)，贡献者：[@d0zingcat](https://github.com/d0zingcat), [@joeyhotz](https://github.com/joeyhotz))
- 修复 Claude Code 自动上下文压缩后的首个工具调用停留在运行中状态，未能正常结束并显示结果的问题 ([#11296](https://github.com/getpaseo/paseo/pull/11296)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya))
- 修复引导正在复用活跃轮次的运行中 Codex 目标时，后续消息卡在 **立即发送排队消息** 的问题 ([#14124](https://github.com/getpaseo/paseo/pull/14124)，贡献者：[@djbclark](https://github.com/djbclark))
- 修复 Codex `UserPromptSubmit` 钩子拒绝提示词时静默结束，未在时间线中显示拒绝原因的问题 ([#8640](https://github.com/getpaseo/paseo/pull/8640)，贡献者：[@scottzh-fw](https://github.com/scottzh-fw))
- 修复 Codex 提示词钩子完全拒绝输入时向自动化调用方返回空成功结果，而非返回附带拒绝原因的失败结果的问题 ([#8647](https://github.com/getpaseo/paseo/pull/8647))
- 修复展开 OMP 与 Pi 搜索卡片时显示无详情或原始 JSON，而非返回匹配结果的问题 ([#13965](https://github.com/getpaseo/paseo/pull/13965)，贡献者：[@pietrobondioli](https://github.com/pietrobondioli))
- 修复前台 Pi 脚本工作流子任务缺失于 **子 Agent** 列表与记录查看器的问题 ([#7241](https://github.com/getpaseo/paseo/pull/7241)，贡献者：[@kushaldotdev](https://github.com/kushaldotdev))
- 修复 Pi codemode 从原生 Paseo 工具收到纯文本而非结构化对象，以及工具报错时未触发异常拒绝的问题 ([#14141](https://github.com/getpaseo/paseo/pull/14141))
- 修复导入已命名的 Pi 会话时丢弃其显式 `/name` 并回退为首条提示词的问题 ([#13904](https://github.com/getpaseo/paseo/pull/13904)，贡献者：[@x12315](https://github.com/x12315))
- 修复优雅关闭 daemon 时丢弃活跃 Pi 轮次的重启恢复意图的问题 ([#8703](https://github.com/getpaseo/paseo/pull/8703))
- 修复 Oh My Pi (OMP) 在空闲运行时重启后于时间线中重复输出未变化的已挂载 MCP 工具通知的问题 ([#8669](https://github.com/getpaseo/paseo/pull/8669)，贡献者：[@luoph](https://github.com/luoph))
- 修复在 ACP 会话中切换模型后仍保留上一个模型的思考强度与选项 ID 的问题 ([#14215](https://github.com/getpaseo/paseo/pull/14215)，贡献者：[@gengjiawen](https://github.com/gengjiawen))
- 修复 ACP Agent 计划清单未在时间线待办中保留进行中状态，导致当前步骤仍显示为等待中的问题 ([#14276](https://github.com/getpaseo/paseo/pull/14276)，贡献者：[@alfred0zhu](https://github.com/alfred0zhu))
- 修复 Antigravity 用量卡片在各模型分组中将每周窗口排在 `5h` 窗口之前的问题 ([#12868](https://github.com/getpaseo/paseo/pull/12868)，贡献者：[@BoYanZh](https://github.com/BoYanZh))
- 修复 `agy` 非零退出时 Antigravity 用量隐藏标准输出中的 JSON 错误信息并显示通用登录错误的问题 ([#13525](https://github.com/getpaseo/paseo/pull/13525)，贡献者：[@linxMeng23](https://github.com/linxMeng23), [@scimaster](https://github.com/scimaster))
- 修复修改 Goose 后端配置后，Goose 模型选择器在重启 Paseo 前仍显示旧模型列表的问题 ([#13949](https://github.com/getpaseo/paseo/pull/13949)，贡献者：[@i386](https://github.com/i386))
- 修复插件声明的变量名与编译后宿主导入名称冲突时，移动端插件视图抛出 `Object is not a function` 的问题 ([#14183](https://github.com/getpaseo/paseo/pull/14183)，贡献者：[@GeorgeR](https://github.com/GeorgeR))
- 修复 daemon 启动后首次打开 **导入会话** 时，Antigravity 与 Muse 等插件 Provider 返回零条会话的问题 ([#11255](https://github.com/getpaseo/paseo/pull/11255)，贡献者：[@QSothoth](https://github.com/QSothoth))
- 修复对已运行的插件执行启用操作时报错，并将必需插件在 `config.json` 中回滚为禁用状态的问题 ([#13934](https://github.com/getpaseo/paseo/pull/13934)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复文件浏览器裁剪文件名首尾空格，导致读取、重命名或删除同目录下错误文件的问题 ([#14104](https://github.com/getpaseo/paseo/pull/14104)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 Git 配置为 `log.showRoot=false` 时提交历史中仓库初始提交的文件列表为空的问题 ([#14100](https://github.com/getpaseo/paseo/pull/14100)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复配置 `diff.suppressBlankEmpty=true` 时 Git diff 丢弃空白上下文行、导致行号偏移与语法高亮错位的问题 ([#13928](https://github.com/getpaseo/paseo/pull/13928)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复在上一次刷新尚未结束期间发生文件编辑时，手动刷新检出返回陈旧 diff 统计的问题 ([#14129](https://github.com/getpaseo/paseo/pull/14129))
- 修复无法读取或损坏的 `projects.json` 被当作空列表加载并在下次写入项目时被覆盖的问题 ([#14045](https://github.com/getpaseo/paseo/pull/14045)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复单次 Agent 元数据写入失败静默丢弃后续排队快照并中止 Agent 删除的问题 ([#14050](https://github.com/getpaseo/paseo/pull/14050)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复带过滤条件的 Agent 订阅在目录同步中将仍活跃的 Agent 标记为删除，导致重连后残留幽灵 Agent 的问题 ([#13938](https://github.com/getpaseo/paseo/pull/13938)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复跨主机持久化 Agent 订阅在远程主机连接中断后未能重连并补发遗漏完成通知的问题 ([#14168](https://github.com/getpaseo/paseo/pull/14168)，贡献者：[@SuZipei](https://github.com/SuZipei))
- 修复延长定时任务最后一次运行上限期间重启 daemon 后，活跃定时任务丢失下次运行时间的问题 ([#14108](https://github.com/getpaseo/paseo/pull/14108)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复在已保存 Agent 的运行时加载前点击 **停止** 时报错 `Agent not found` 的问题 ([#9389](https://github.com/getpaseo/paseo/pull/9389)，贡献者：[@keevaspeyer10x](https://github.com/keevaspeyer10x))
- 修复内存压力下瞬时运行时安全检查失败重置空闲 Agent 一小时清理计时器的问题 ([#8469](https://github.com/getpaseo/paseo/pull/8469))
- 修复 Windows 可执行文件查找优先匹配工作进程目录而非更靠前的 `PATH` 条目的问题 ([#14138](https://github.com/getpaseo/paseo/pull/14138)，贡献者：[@is-pan](https://github.com/is-pan))
- 修复即使客户端 `Accept-Encoding` 请求头排除了 Brotli 或 gzip，daemon 仍返回对应预压缩 Web 资源的问题 ([#13813](https://github.com/getpaseo/paseo/pull/13813)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `list_profiles` MCP 工具说明误导 Agent 将 `model`、`modeId` 与 `thinkingOptionId` 放在 `create_agent` 顶层，而非 `provider` 与 `settings` 下的问题 ([#14218](https://github.com/getpaseo/paseo/pull/14218)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复 SSH 握手或 Provider 探测较慢时 `paseo --host ssh://... daemon status` 超时失败的问题 ([#6264](https://github.com/getpaseo/paseo/pull/6264))
- 修复传入存在歧义的 ID 前缀时，`paseo archive`、`paseo agent detach` 与 `paseo agent reload` 静默操作到错误 Agent 的问题 ([#13931](https://github.com/getpaseo/paseo/pull/13931)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复定时任务、heartbeat、Agent 日志与终端捕获的 CLI 整数参数静默截断小数或带后缀的值而非报错拒绝的问题 ([#6674](https://github.com/getpaseo/paseo/pull/6674)，贡献者：[@Mar-garet](https://github.com/Mar-garet))
- 修复 `paseo logs` 纯文本输出遗漏时间线错误通知的问题 ([#13932](https://github.com/getpaseo/paseo/pull/13932)，贡献者：[@codekongdev](https://github.com/codekongdev))
- 修复 `paseo ls -a` 列出已归档 Agent 时缺少 `ARCHIVED` 列的问题 ([#8620](https://github.com/getpaseo/paseo/pull/8620)，贡献者：[@hamzabhulla](https://github.com/hamzabhulla))

## 0.22.1 - 2026-12-19

### 修复

- 修复恢复包含嵌套子 Agent 的 Antigravity 会话时，Antigravity Provider 连接被关闭并中断所有 Antigravity Agent 的问题 ([#14026](https://github.com/getpaseo/paseo/pull/14026))
- 修复子 Agent 在其自身的子 Agent 仍在被发现时被关闭，导致 Antigravity Provider 连接被关闭的问题 ([#14063](https://github.com/getpaseo/paseo/pull/14063))
- 修复 iOS 和 Android 聊天消息中的 Markdown 文本在首次出现时短暂显示空白的问题 ([#13974](https://github.com/getpaseo/paseo/pull/13974))
- 修复 iOS 和 Android 切换到落后的缓存聊天时视口闪现空白的问题 ([#14005](https://github.com/getpaseo/paseo/pull/14005))
- 修复切换到落后超过一页的缓存聊天时，会先跳转到较早的轮次再显示最新消息的问题 ([#14005](https://github.com/getpaseo/paseo/pull/14005))
- 修复使用 `@getpaseo/plugin` 或 `@getpaseo/protocol` 0.22.0 的插件在类型检查时出现 `Cannot find module 'zod-aot'` 错误的问题 ([#14061](https://github.com/getpaseo/paseo/pull/14061))

## 0.22.0 - 2026-12-18

- **无项目工作区**：无需选择代码仓库即可启动任务，并可在侧边栏的 **无项目** 分组中查找、置顶、归档或恢复独立工作区。([#12887](https://github.com/getpaseo/paseo/pull/12887), [#13327](https://github.com/getpaseo/paseo/pull/13327), [#13340](https://github.com/getpaseo/paseo/pull/13340))
- **外部 MCP 服务器**：通过按应用签发的令牌，或经由已连接设备上的所有者审批完成 OAuth 登录，将外部 MCP 客户端与云端应用接入 Paseo 工具。([#11988](https://github.com/getpaseo/paseo/pull/11988), [#12603](https://github.com/getpaseo/paseo/pull/12603), [#13537](https://github.com/getpaseo/paseo/pull/13537))
- **更安全的归档检查**：Paseo 在归档工作区或移除项目前会先检查未提交变更、运行中的 Agent 以及插件警告，并妥善清理 Paseo 托管的目录。([#13413](https://github.com/getpaseo/paseo/pull/13413)，贡献者：[@joshuabke](https://github.com/joshuabke), [@plfavreau](https://github.com/plfavreau))
- **更快的启动与 Git 刷新**：通过缓存 Git 元数据并将实时监听限定在活跃工作区，大幅减少了 daemon 启动与工作区刷新时的 Git 子进程开销；桌面端也通过启用 V8 代码缓存并缩减初始应用包体积加快了启动速度。([#10621](https://github.com/getpaseo/paseo/pull/10621), [#12533](https://github.com/getpaseo/paseo/pull/12533), [#13385](https://github.com/getpaseo/paseo/pull/13385), [#13539](https://github.com/getpaseo/paseo/pull/13539), [#13540](https://github.com/getpaseo/paseo/pull/13540), [#13544](https://github.com/getpaseo/paseo/pull/13544), [#13545](https://github.com/getpaseo/paseo/pull/13545), [#13676](https://github.com/getpaseo/paseo/pull/13676), [#13677](https://github.com/getpaseo/paseo/pull/13677), [#13678](https://github.com/getpaseo/paseo/pull/13678), [#13704](https://github.com/getpaseo/paseo/pull/13704), [#13723](https://github.com/getpaseo/paseo/pull/13723), [#13729](https://github.com/getpaseo/paseo/pull/13729), [#13746](https://github.com/getpaseo/paseo/pull/13746), [#13763](https://github.com/getpaseo/paseo/pull/13763), [#13782](https://github.com/getpaseo/paseo/pull/13782), [#13784](https://github.com/getpaseo/paseo/pull/13784), [#13786](https://github.com/getpaseo/paseo/pull/13786), [#13807](https://github.com/getpaseo/paseo/pull/13807)，贡献者：[@luoph](https://github.com/luoph), [@maci0](https://github.com/maci0), [@RRD-dev](https://github.com/RRD-dev), [@viiqswim](https://github.com/viiqswim))
- **更顺滑的侧边栏与切换**：侧边栏分组与移动端抽屉过渡在连续快速滑动下保持流畅，重新打开抽屉时维持当前高亮，并消除冷启动时的空状态闪烁。([#13437](https://github.com/getpaseo/paseo/pull/13437), [#13456](https://github.com/getpaseo/paseo/pull/13456), [#13459](https://github.com/getpaseo/paseo/pull/13459), [#13467](https://github.com/getpaseo/paseo/pull/13467), [#13470](https://github.com/getpaseo/paseo/pull/13470), [#13542](https://github.com/getpaseo/paseo/pull/13542), [#13595](https://github.com/getpaseo/paseo/pull/13595)，贡献者：[@LiebeLee](https://github.com/LiebeLee))
- **标签页与子 Agent 归档**：快速关闭并重新打开标签页时不再重启 Agent，跨工作区的子 Agent 标签页在重新加载后保持关闭，已完成的 Provider 子 Agent 会在各设备间持久归档。([#13535](https://github.com/getpaseo/paseo/pull/13535))
- **单行附件条**：Composer 与已发送消息中的附件在任意宽度下均保持紧凑单行显示，不再堆叠为多行胶囊列表。([#12986](https://github.com/getpaseo/paseo/pull/12986), [#13464](https://github.com/getpaseo/paseo/pull/13464))
- **私有本地 daemon IPC**：本地 CLI 与桌面端现通过私有 Unix socket 或 Windows 命名管道连接 daemon，不再使用可重放的令牌文件。已设置密码的 daemon 在通过 localhost TCP 连接时现要求输入 daemon 密码，详见 [密码验证](https://paseo.sh/zh-CN/docs/configuration#password-authentication)。([#13415](https://github.com/getpaseo/paseo/pull/13415), [#13671](https://github.com/getpaseo/paseo/pull/13671), [#13674](https://github.com/getpaseo/paseo/pull/13674), [#13862](https://github.com/getpaseo/paseo/pull/13862))
- **Nightly 发布通道**：可在桌面端、npm、Android APK、iOS TestFlight 以及实验性原生 GPUI 桌面构建中选择加入每日 Nightly 构建。([#13290](https://github.com/getpaseo/paseo/pull/13290), [#13339](https://github.com/getpaseo/paseo/pull/13339), [#13419](https://github.com/getpaseo/paseo/pull/13419), [#13792](https://github.com/getpaseo/paseo/pull/13792), [#13844](https://github.com/getpaseo/paseo/pull/13844))
- **Antigravity 子 Agent 与待办**：Antigravity 子 Agent 现以可浏览的子会话呈现并带有实时时间线，Antigravity 任务更新也会渲染为 Paseo 待办项。([#11981](https://github.com/getpaseo/paseo/pull/11981), [#11990](https://github.com/getpaseo/paseo/pull/11990)，贡献者：[@mcowger](https://github.com/mcowger))

### 破坏性变更

- 移除 `create_agent` 和 `send_agent_prompt` 中的 `notifyOnFinish`，改由持久化 Agent 订阅工具（`subscribe_agent`、`unsubscribe_agent`、`list_agent_subscriptions`）以及 `create_agent` 上的显式 `detached` 与 `subscribe` 选项替代 ([#13335](https://github.com/getpaseo/paseo/pull/13335))

### 新增

- 为 Codex Computer Use 权限卡片新增按会话与永久允许的审批选项 ([#11919](https://github.com/getpaseo/paseo/pull/11919)，贡献者：[@kevinle128](https://github.com/kevinle128))
- 在 Android 和 iOS 终端中新增将纵向滑动转发给支持鼠标的全屏应用的功能 ([#7775](https://github.com/getpaseo/paseo/pull/7775)，贡献者：[@donghyeonan](https://github.com/donghyeonan))
- 新增从桌面端终端点击目录路径时在文件面板或本地文件管理器中打开的功能 ([#11811](https://github.com/getpaseo/paseo/pull/11811))
- 为 `paseo attach --json` 新增按行分隔的 JSON 流式输出 ([#12359](https://github.com/getpaseo/paseo/pull/12359)，贡献者：[@djbclark](https://github.com/djbclark))
- 新增在受监听的 GitHub PR 现有评论被编辑时唤醒 Agent 的功能 ([#11156](https://github.com/getpaseo/paseo/pull/11156)，贡献者：[@easyname889](https://github.com/easyname889))
- 新增通过 `browser_upload` 向隐藏的文件输入框附加工作区文件的功能 ([#13652](https://github.com/getpaseo/paseo/pull/13652))
- 新增在对话中点击 Codex 的 `sandbox:/` 链接时直接打开工作区文件的功能 ([#12913](https://github.com/getpaseo/paseo/pull/12913))
- 为 Pi Agent 原生注册 Paseo 工具并支持按需延迟发现 ([#13296](https://github.com/getpaseo/paseo/pull/13296), [#13668](https://github.com/getpaseo/paseo/pull/13668))
- 在 OpenCode 1.x 对话时间线中新增浏览器截图的内联预览 ([#13628](https://github.com/getpaseo/paseo/pull/13628))

### 改进

- 命令中心的最近工作区现按你在此设备上的访问顺序排列 ([#13411](https://github.com/getpaseo/paseo/pull/13411))
- 释放 daemon 为已归档工作区、已关闭 Agent 及超大 diff 缓存占用的内存 ([#13675](https://github.com/getpaseo/paseo/pull/13675))
- 桌面端渲染进程不再为未打开的 Provider 子 Agent 累积对话记录 ([#12448](https://github.com/getpaseo/paseo/pull/12448))
- 打开空闲对话加载斜杠命令时不再重启其 Provider 进程 ([#12831](https://github.com/getpaseo/paseo/pull/12831))
- 改为异步匹配已保存的工作区路径，打开项目与创建工作区时不再阻塞 daemon ([#13783](https://github.com/getpaseo/paseo/pull/13783)，贡献者：[@vecyang1](https://github.com/vecyang1))
- 历史搜索每次请求仅预处理一次匹配条件以加快 Agent 历史检索速度 ([#12455](https://github.com/getpaseo/paseo/pull/12455)，贡献者：[@maci0](https://github.com/maci0))
- 每次 Agent 更新时改为增量维护旧版工作区投影，不再全量重建列表 ([#12735](https://github.com/getpaseo/paseo/pull/12735)，贡献者：[@maci0](https://github.com/maci0))
- 工作区自动排序时直接复用侧边栏已排好序的项目列表 ([#13835](https://github.com/getpaseo/paseo/pull/13835)，贡献者：[@maci0](https://github.com/maci0))
- 恢复未变化的工作区面板路径时跳过冗余写入 ([#13843](https://github.com/getpaseo/paseo/pull/13843)，贡献者：[@maci0](https://github.com/maci0))
- 桌面端文件操作与 **打开方式…** 订阅现仅挂载在文件标签页上，不再挂载在 Agent 标签页上 ([#13871](https://github.com/getpaseo/paseo/pull/13871)，贡献者：[@maci0](https://github.com/maci0))
- 当 ACP Provider 上报按模型划分的选项元数据时，为每个模型显示其各自的思考强度级别 ([#13013](https://github.com/getpaseo/paseo/pull/13013))
- Claude 用量卡片现显示账户方案的实际展示名称，例如 Ultra ([#13653](https://github.com/getpaseo/paseo/pull/13653)，贡献者：[@joshuabke](https://github.com/joshuabke))
- 移动端现可显示包含内嵌 PNG 的自定义 `.ico` 项目图标 ([#13586](https://github.com/getpaseo/paseo/pull/13586)，贡献者：[@benthecarman](https://github.com/benthecarman))
- Android 原生 Mermaid 图表卡片现按图表宽高比适配高度 ([#12474](https://github.com/getpaseo/paseo/pull/12474))
- 使左侧边栏的整个调整宽度拖拽条均可拖动 ([#12372](https://github.com/getpaseo/paseo/pull/12372)，贡献者：[@junjzhang](https://github.com/junjzhang))
- 移除展开后的思考与工具卡片上重复的内层边框与缺口圆角 ([#13858](https://github.com/getpaseo/paseo/pull/13858)，贡献者：[@davidyang](https://github.com/davidyang))
- 发送提示词期间连接中断时，用清晰的送达不确定提示替代原始系统 socket 错误 ([#12032](https://github.com/getpaseo/paseo/pull/12032)，贡献者：[@tieo](https://github.com/tieo))
- 在全部受支持的应用语言中本地化定时任务创建、预设与 cron 预览 ([#13733](https://github.com/getpaseo/paseo/pull/13733)，贡献者：[@Urusung](https://github.com/Urusung))
- 更新导航与设置中 **定时任务** 的韩语标签 ([#12229](https://github.com/getpaseo/paseo/pull/12229)，贡献者：[@Urusung](https://github.com/Urusung))
- 补全桌面端设置与工作区侧边栏中缺失的法语翻译 ([#12377](https://github.com/getpaseo/paseo/pull/12377)，贡献者：[@badidou90](https://github.com/badidou90), [@RobertWPB](https://github.com/RobertWPB))
- 补全桌面端与主机设置中缺失的俄语翻译 ([#12310](https://github.com/getpaseo/paseo/pull/12310))

### 变更

- 改为每条用户提示词都在对话时间线中开启一个新的视觉轮次，不再预测 Provider 是否支持中途引导 ([#13555](https://github.com/getpaseo/paseo/pull/13555))
- 将使用 `--separate-git-dir` 创建的仓库视为本地检出而非链接 worktree ([#13524](https://github.com/getpaseo/paseo/pull/13524))
- 调整非引导型 Agent 的 MCP 通知说明，明确完成报告会等待当前轮次结束后送达 ([#13036](https://github.com/getpaseo/paseo/pull/13036))

### 插件

- 将已拒绝插件的标签页标注为已阻止，并在被阻止的插件工作区面板中提供 **在此设备上允许** 操作 ([#13673](https://github.com/getpaseo/paseo/pull/13673), [#13825](https://github.com/getpaseo/paseo/pull/13825)，贡献者：[@sandy-wangzining](https://github.com/sandy-wangzining))
- 在较宽窗格中将插件 Composer 状态胶囊的最大宽度放宽至 240 px，避免简短标签被截断 ([#12320](https://github.com/getpaseo/paseo/pull/12320)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复桌面端点击插件标题栏按钮打开弹出框后，悬停提示仍停留在弹出框上方的问题 ([#12280](https://github.com/getpaseo/paseo/pull/12280)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复时间线插件替换用户提示词或 Agent 消息时，**折叠轮次** 将多轮回复合并到一起的问题 ([#11321](https://github.com/getpaseo/paseo/pull/11321))
- 修复 `PluginAgentSnapshot.backgroundWork.count` 将空闲 heartbeat 计入运行中后台任务的问题 ([#13511](https://github.com/getpaseo/paseo/pull/13511)，贡献者：[@davidyang](https://github.com/davidyang))
- 修复插件 ACP Provider 收到的是原始 JSON 而非可读文本格式的上传文件与引用信息的问题 ([#12253](https://github.com/getpaseo/paseo/pull/12253)，贡献者：[@benthecarman](https://github.com/benthecarman))
- 修复通过明文 HTTP 访问时缓存的 Web 插件包完整性校验失败、导致每次刷新都重新下载的问题 ([#13582](https://github.com/getpaseo/paseo/pull/13582)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- 修复工作区目录被删除后，基于命令的 ACP 插件 Provider 在全局被标记为错误状态的问题 ([#13788](https://github.com/getpaseo/paseo/pull/13788)，贡献者：[@thomasvan](https://github.com/thomasvan))
- 修复插件读取已关闭 Agent 的历史记录时，该 Agent 短暂闪烁为运行中状态的问题 ([#12387](https://github.com/getpaseo/paseo/pull/12387)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya))

### 修复

- 修复主机连接正在关闭或切换时触发活跃 heartbeat 导致应用崩溃的问题 ([#13684](https://github.com/getpaseo/paseo/pull/13684)，贡献者：[@djbclark](https://github.com/djbclark))
- 修复无助手正文回复的已完成轮次缺少页脚与 **分叉消息** 操作的问题 ([#13789](https://github.com/getpaseo/paseo/pull/13789))
- 修复上下文压缩完成更新错误关闭较早未匹配压缩行、导致最新一行持续转圈的问题 ([#13806](https://github.com/getpaseo/paseo/pull/13806)，贡献者：[@Tong-bit-art](https://github.com/Tong-bit-art))
- 修复保留面板驱逐、重复关闭标签页以及子 Agent 标签同步场景下工作区标签页状态漂移的问题 ([#13750](https://github.com/getpaseo/paseo/pull/13750)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复通过大纲或搜索跳转后加载更早历史记录卡在稳定阶段的问题 ([#13748](https://github.com/getpaseo/paseo/pull/13748)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复已有 Agent 的工作区在冷启动完成加载前短暂闪烁 **新建标签页** 的问题 ([#13604](https://github.com/getpaseo/paseo/pull/13604))
- 修复重新打开对话时 Composer 恢复为陈旧上下文用量、费用与会话指标的问题 ([#13666](https://github.com/getpaseo/paseo/pull/13666)，贡献者：[@pumpkinzomb](https://github.com/pumpkinzomb))
- 修复启用语法高亮时 Edit diff 卡片隐藏行内词级变更背景高亮的问题 ([#12290](https://github.com/getpaseo/paseo/pull/12290)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复上下文窗口与轮次统计悬停卡片在桌面端浏览器窗格旁被遮挡的问题 ([#12295](https://github.com/getpaseo/paseo/pull/12295)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复切换窗格或离开窗口后对话大纲预览卡片仍停留在屏幕上的问题 ([#13697](https://github.com/getpaseo/paseo/pull/13697)，贡献者：[@regancz](https://github.com/regancz))
- 修复 Markdown 代码块中的复制按钮遮挡长代码行末尾内容的问题 ([#13631](https://github.com/getpaseo/paseo/pull/13631)，贡献者：[@Abulkosim](https://github.com/Abulkosim))
- 修复 Markdown 正文中如 `(~$500)` 等单个波浪号被误渲染为删除线的问题 ([#13654](https://github.com/getpaseo/paseo/pull/13654))
- 修复 `$0.931$` 等纯数字行内 LaTeX 公式被显示为原始文本的问题 ([#12908](https://github.com/getpaseo/paseo/pull/12908)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复 Markdown 表格单元格包含编码换行实体时破坏表格行结构的问题 ([#12849](https://github.com/getpaseo/paseo/pull/12849)，贡献者：[@jasonhnd](https://github.com/jasonhnd))
- 修复 Web 端和桌面端中位于嵌套列表后的段落被渲染到嵌套列表上方的问题 ([#13701](https://github.com/getpaseo/paseo/pull/13701)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya))
- 修复助手回复中紧跟在文件路径后的韩语助词破坏文件链接识别的问题 ([#13101](https://github.com/getpaseo/paseo/pull/13101)，贡献者：[@Urusung](https://github.com/Urusung))
- 修复在 Composer 中插入 `@` 文件提及后撤销与重做失效的问题 ([#11788](https://github.com/getpaseo/paseo/pull/11788))
- 修复 Composer 工具栏中键盘焦点框上下边缘被裁剪的问题 ([#12421](https://github.com/getpaseo/paseo/pull/12421)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复提问卡片中 **其他** 输入框的焦点框在滚动容器内被裁剪的问题 ([#13615](https://github.com/getpaseo/paseo/pull/13615)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复增大界面字号后命令中心工作区行裁剪标题与副标题的问题 ([#13104](https://github.com/getpaseo/paseo/pull/13104)，贡献者：[@jasonhnd](https://github.com/jasonhnd))
- 修复页面脚本访问 `localStorage` 或 `sessionStorage` 时 HTML 文件预览中的交互按钮失效的问题 ([#12942](https://github.com/getpaseo/paseo/pull/12942)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复桌面端浏览器元素选择器选中整页容器而非浮层下方按钮的问题 ([#12053](https://github.com/getpaseo/paseo/pull/12053)，贡献者：[@dgk-dev](https://github.com/dgk-dev))
- 修复桌面端深链接聚焦到浏览器弹窗而非 Paseo 主窗口的问题 ([#13744](https://github.com/getpaseo/paseo/pull/13744)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复通过 Linux 桌面端可执行文件运行 `daemon start --home <directory>` 时打开项目窗口而非进入 CLI 模式的问题 ([#12160](https://github.com/getpaseo/paseo/pull/12160))
- 修复桌面端更新检查出错时向界面暴露原始 HTTP 响应体与响应头的问题 ([#13218](https://github.com/getpaseo/paseo/pull/13218)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 Android 滑动打开侧边栏抽屉时误选中下方对话文本的问题 ([#13471](https://github.com/getpaseo/paseo/pull/13471))
- 修复 Android 与窄屏下滚动的对话文字透出悬浮工作区顶部栏的问题 ([#12471](https://github.com/getpaseo/paseo/pull/12471)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复 Android 系统字体设为 200% 时紧凑工作区顶栏裁剪项目名并挤压标签计数的问题 ([#12269](https://github.com/getpaseo/paseo/pull/12269))
- 修复 Android 上 **添加自定义模型** 等紧凑底部弹窗被软键盘遮挡的问题 ([#12164](https://github.com/getpaseo/paseo/pull/12164)，贡献者：[@dwyanewang](https://github.com/dwyanewang))
- 修复在 Android 上选择超过 50 MB 的文件时在大小限制检查前因 `OutOfMemoryError` 崩溃的问题 ([#12427](https://github.com/getpaseo/paseo/pull/12427)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复创建 Agent 时以内联方式传入的图片未显示在首条用户消息中的问题 ([#12943](https://github.com/getpaseo/paseo/pull/12943))
- 修复重命名后的终端标签页在提示词更新或 daemon 重连后恢复为 shell 标题的问题 ([#11765](https://github.com/getpaseo/paseo/pull/11765)，贡献者：[@chirag127](https://github.com/chirag127))
- 修复对话时间线中 Claude Code WebSearch 条目遗漏结果标题和链接的问题 ([#12298](https://github.com/getpaseo/paseo/pull/12298)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复 Claude Code 插件向空闲对话提交的提示词在重新加载前未实时显示的问题 ([#12364](https://github.com/getpaseo/paseo/pull/12364))
- 修复通过 Node 和 Bun 启动的 Claude Code 会话继承外部 `CLAUDECODE` 会话环境变量标记的问题 ([#12254](https://github.com/getpaseo/paseo/pull/12254)，贡献者：[@maci0](https://github.com/maci0))
- 修复设置 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` 时 Claude Code 模型探测在用户主目录遗留空 `package.json` 的问题 ([#13596](https://github.com/getpaseo/paseo/pull/13596)，贡献者：[@minamorl](https://github.com/minamorl))
- 修复切换 Claude Code Agent 权限模式后运行时与持久化模式元数据未同步更新的问题 ([#13680](https://github.com/getpaseo/paseo/pull/13680)，贡献者：[@Tong-bit-art](https://github.com/Tong-bit-art))
- 修复 Claude Code 轮次失败时丢失结构化 SDK 认证与限流错误码的问题 ([#13216](https://github.com/getpaseo/paseo/pull/13216)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 Claude Code 找不到会话的报错未包含当前生效配置目录的问题 ([#13791](https://github.com/getpaseo/paseo/pull/13791))
- 修复 Codex 回复在工具调用后的消息开头插入多余分隔线的问题 ([#12429](https://github.com/getpaseo/paseo/pull/12429)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复从 Codex shell 委派创建的 Paseo Agent 出现在顶层而非归属其父 Agent 的问题 ([#11516](https://github.com/getpaseo/paseo/pull/11516)，贡献者：[@luoph](https://github.com/luoph))
- 修复临时 Codex 辅助会话暴露不受支持的 `/goal` 命令的问题 ([#12326](https://github.com/getpaseo/paseo/pull/12326)，贡献者：[@kueronya](https://github.com/kueronya))
- 修复 Codex 轮次失败时丢失结构化失败原因的问题 ([#13214](https://github.com/getpaseo/paseo/pull/13214)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复设置自定义 `CODEX_HOME` 时独立版 Codex 更新无法定位安装目录的问题 ([#13208](https://github.com/getpaseo/paseo/pull/13208)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 GitHub 对未认证发布 API 限流时 Codex 更新检查失败的问题 ([#13699](https://github.com/getpaseo/paseo/pull/13699)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复禁用 Codex 配置或使用符号链接主目录时允许重复导入同一线程并提前归档的问题 ([#13314](https://github.com/getpaseo/paseo/pull/13314)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复导入已命名的 Codex 会话时丢弃其原生线程名称的问题 ([#13621](https://github.com/getpaseo/paseo/pull/13621)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复新建 GitHub Copilot Agent 在首轮对话时切离所选模型的问题 ([#13816](https://github.com/getpaseo/paseo/pull/13816))
- 修复 Paseo 的系统提示词包装在 Pi 1.2+ 上丢弃后续 Pi 扩展提示词段落的问题 ([#12892](https://github.com/getpaseo/paseo/pull/12892))
- 修复 Pi 扩展在对话回退期间发起提问时无限挂起的问题 ([#12970](https://github.com/getpaseo/paseo/pull/12970))
- 修复重启或崩溃后被中断的 Pi 前台工具调用在回放中一直保持运行状态的问题 ([#8701](https://github.com/getpaseo/paseo/pull/8701))
- 修复 `@gotgenes/pi-subagents` 以 `steered` 状态结束时仍停留在运行状态的问题 ([#13523](https://github.com/getpaseo/paseo/pull/13523)，贡献者：[@scimaster](https://github.com/scimaster))
- 修复使用 `persistent` 思考级别的 Oh My Pi 会话无法打开的问题 ([#13703](https://github.com/getpaseo/paseo/pull/13703)，贡献者：[@omercnet](https://github.com/omercnet))
- 修复对话时间线中 Oh My Pi 网页搜索结果遗漏来源标题和 URL 的问题 ([#12245](https://github.com/getpaseo/paseo/pull/12245)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复所记录模型已被移除的 Oh My Pi 会话无法恢复或导入的问题 ([#12686](https://github.com/getpaseo/paseo/pull/12686))
- 修复导入已命名的 Oh My Pi 会话时用首条提示词覆盖其显式标题的问题 ([#13640](https://github.com/getpaseo/paseo/pull/13640)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复子 Agent 的 worktree 目录被删除后 OpenCode 父 Agent 变得不可用的问题 ([#12036](https://github.com/getpaseo/paseo/pull/12036))
- 修复 OpenCode V2 轮次失败时丢失 HTTP 状态码与 Provider 错误码的问题 ([#13228](https://github.com/getpaseo/paseo/pull/13228)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 CLI 省略模型分组窗口名称时 Antigravity 用量加载失败的问题 ([#12343](https://github.com/getpaseo/paseo/pull/12343))
- 修复 Muse 任务因读取子 Agent 记录失败而中止、已结束子 Agent 仍显示运行中以及恢复后模型被重置为默认值的问题 ([#8676](https://github.com/getpaseo/paseo/pull/8676)，贡献者：[@kbitz](https://github.com/kbitz))
- 修复所选模型不支持沿用的思考级别时创建 ACP Agent 失败的问题 ([#13834](https://github.com/getpaseo/paseo/pull/13834)，贡献者：[@KiritoKing](https://github.com/KiritoKing))
- 修复导入 ACP 会话时丢弃其原生会话标题的问题 ([#13644](https://github.com/getpaseo/paseo/pull/13644)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复由 Provider 侧切换的模型在重新加载 Agent 后被还原为原始模型的问题 ([#5588](https://github.com/getpaseo/paseo/pull/5588)，贡献者：[@edosulai](https://github.com/edosulai))
- 修复归档或恢复曾切换过 Provider 的对话时遗漏早期原生会话未归档的问题 ([#13527](https://github.com/getpaseo/paseo/pull/13527))
- 修复通过 **导入会话** 自动创建的工作区未沿用导入会话标题而保持未命名的问题 ([#13630](https://github.com/getpaseo/paseo/pull/13630)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复标题初始化失败时回滚已成功导入的工作区的问题 ([#13711](https://github.com/getpaseo/paseo/pull/13711)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复路径大小写或斜杠不同时，**导入会话** 显示原始 Windows 路径而非项目标签的问题 ([#13718](https://github.com/getpaseo/paseo/pull/13718)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复在 **导入会话** 中点击 **全部显示** 后，Windows 会话被导入到共享同一目录的较早工作区的问题 ([#13681](https://github.com/getpaseo/paseo/pull/13681)，贡献者：[@yurenpai](https://github.com/yurenpai))
- 修复首个 Agent 尚未获得焦点时自动命名工作区跳过草稿所选模型的问题 ([#13752](https://github.com/getpaseo/paseo/pull/13752)，贡献者：[@haoyuqi](https://github.com/haoyuqi))
- 修复首个候选图标无效或超大时跳过后续有效自动图标、导致项目无图标的问题 ([#12440](https://github.com/getpaseo/paseo/pull/12440)，贡献者：[@antfubot](https://github.com/antfubot), [@kogekiplay](https://github.com/kogekiplay))
- 修复 daemon 继承 `GIT_LITERAL_PATHSPECS=1` 时变更面板与提交历史返回空 Git 补丁的问题 ([#13821](https://github.com/getpaseo/paseo/pull/13821)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 Git 通过 `status.showUntrackedFiles=no` 隐藏未跟踪文件时丢弃所选新增文件失败的问题 ([#13811](https://github.com/getpaseo/paseo/pull/13811)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复在 fork 仓库中检出上游 PR 时错误跟踪 fork 同名分支的问题 ([#12223](https://github.com/getpaseo/paseo/pull/12223)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复因缓存过期延迟导致 `paseo worktree ls` 在长达 15 秒内遗漏新建 worktree 的问题 ([#12713](https://github.com/getpaseo/paseo/pull/12713)，贡献者：[@jasonhnd](https://github.com/jasonhnd))
- 修复克隆 GitLab、Gitea 或 Forgejo 仓库 URL 时拒绝包含 `+`、`~` 或非 ASCII 字符的合法仓库名的问题 ([#13010](https://github.com/getpaseo/paseo/pull/13010)，贡献者：[@willuhmjs](https://github.com/willuhmjs))
- 修复将仓库直接克隆到 `D:/` 或 `/` 等文件系统根目录时失败的问题 ([#13725](https://github.com/getpaseo/paseo/pull/13725)，贡献者：[@luckxine](https://github.com/luckxine))
- 修复未识别的非 GitHub 主机被误判为 GitHub Enterprise 并在变更面板持续显示 `gh` 错误的问题 ([#13030](https://github.com/getpaseo/paseo/pull/13030)，贡献者：[@Abulkosim](https://github.com/Abulkosim))
- 修复关闭 API 限流的 GitHub Enterprise Server 上 PR 监听失败的问题 ([#11956](https://github.com/getpaseo/paseo/pull/11956))
- 修复剩余待定检查最终失败结算时 PR 监听未唤醒 Agent 的问题 ([#13691](https://github.com/getpaseo/paseo/pull/13691))
- 修复并发取消订阅导致文件监听订阅孤立，以及降级到轮询后不再重试原生监听的问题 ([#13759](https://github.com/getpaseo/paseo/pull/13759)，贡献者：[@feltrindavide](https://github.com/feltrindavide))
- 修复后台 daemon 继承随后被删除的启动目录，导致其拉起的 `paseo` 命令因 `ENOENT` 失败的问题 ([#13154](https://github.com/getpaseo/paseo/pull/13154))
- 修复嵌套文件被锁定时部分删除的终端 worker 副本滞留在磁盘上的问题 ([#13667](https://github.com/getpaseo/paseo/pull/13667)，贡献者：[@ykakade](https://github.com/ykakade))
- 修复枚举终端失败时返回空终端列表而非 RPC 错误的问题 ([#12841](https://github.com/getpaseo/paseo/pull/12841)，贡献者：[@sheng143998](https://github.com/sheng143998))
- 修复单条包含无效会话模式的排队消息阻塞该 Agent 后续所有消息投递的问题 ([#12797](https://github.com/getpaseo/paseo/pull/12797))
- 修复 Agent 作用域调用 `list_models` 时返回全局目录而非其所在工作区可用模型的问题 ([#13728](https://github.com/getpaseo/paseo/pull/13728)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复对已关闭 Agent 调用 MCP `update_agent` 和 `set_agent_mode` 时报错 `Unknown agent` 的问题 ([#12960](https://github.com/getpaseo/paseo/pull/12960))
- 修复静默模式 CLI 检视（`--quiet`）输出表格字段名而非解析后的 Agent 或定时任务 ID 的问题 ([#13817](https://github.com/getpaseo/paseo/pull/13817)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复网关主机切换连接后经其路由的主机永久保持离线的问题 ([#12262](https://github.com/getpaseo/paseo/pull/12262))
- 修复已连接主机发现跳过同时存有 **通过** 路由的直连主机的问题 ([#12815](https://github.com/getpaseo/paseo/pull/12815))
- 修复已保存的 SSH 主机在遭遇临时 SSH 认证失败后永久离线的问题 ([#12031](https://github.com/getpaseo/paseo/pull/12031)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复主机图标设为 **自动** 时 Apple Silicon MacBook 被误识别为服务器的问题 ([#13708](https://github.com/getpaseo/paseo/pull/13708)，贡献者：[@TINGyu123644](https://github.com/TINGyu123644))

## 0.21.6 - 2026-12-17

### 修复

- 修复 iOS 底部主屏幕指示条上的切换应用手势或被中断的侧边栏拖动导致侧边栏浮层冻结在半开状态、只能强制关闭应用的问题 ([#13626](https://github.com/getpaseo/paseo/pull/13626))
- 修复已保存的工作区标签包含不受支持的颜色时 Paseo 无法启动的问题，现会回退到默认紫色并保留标签名称与分配关系 ([#13573](https://github.com/getpaseo/paseo/pull/13573))
- 修复 Android 正式版中独立数学公式块（`$$ ... $$`）渲染为空白的问题 ([#13479](https://github.com/getpaseo/paseo/pull/13479))
- 修复 Android 端 Markdown 表格单元格内的文本无法选中或复制的问题 ([#13466](https://github.com/getpaseo/paseo/pull/13466)，贡献者：[@LiebeLee](https://github.com/LiebeLee))
- 修复 Android 端内联 Composer 在增减行数时短暂闪烁空白帧或跳动的问题 ([#13430](https://github.com/getpaseo/paseo/pull/13430))
- 修复在文件编辑器中按 `Cmd+/`（或 `Ctrl+/`）无法为 TypeScript、JavaScript、JSX/TSX、Python、Go、Rust、CSS、HTML、Markdown、YAML 等语言切换注释的问题 ([#6076](https://github.com/getpaseo/paseo/pull/6076)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复宽窗口下打开或关闭侧边面板移动 Composer 后，Web 端与桌面端的斜杠命令选择器仍停留在原位的问题 ([#13482](https://github.com/getpaseo/paseo/pull/13482))
- 修复 Web 端和桌面端终端向 Pi 等 CLI 程序的输入中泄漏调色板颜色查询响应的问题 ([#13421](https://github.com/getpaseo/paseo/pull/13421))
- 修复语音模式下在用户说话期间到达或空转写轮次之后的语音回复被丢弃的问题 ([#13393](https://github.com/getpaseo/paseo/pull/13393))
- 修复启用终端 Agent 钩子时，Claude Code 终端在权限或提问对话框处等待输入期间仍显示为运行中的问题 ([#13177](https://github.com/getpaseo/paseo/pull/13177))
- 修复对话时间线中 Codex 网页搜索条目未显示返回结果标题和链接的问题 ([#12246](https://github.com/getpaseo/paseo/pull/12246)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复 Provider 回显省略客户端消息 ID 时，Codex 引导跟进消息在时间线中重复显示的问题 ([#13571](https://github.com/getpaseo/paseo/pull/13571)，贡献者：[@iqshen](https://github.com/iqshen))
- 修复模型请求不再产生事件或收到不支持的扩展对话框请求时，Oh My Pi (OMP) 轮次一直停留在运行状态的问题 ([#13163](https://github.com/getpaseo/paseo/pull/13163)，贡献者：[@r-moiseev](https://github.com/r-moiseev))
- 修复 OpenCode 在响应被过滤或模型目录上下文上限查询失败时丢失步骤上下文用量更新的问题 ([#13230](https://github.com/getpaseo/paseo/pull/13230)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 Claude Code 后台任务通知在 **导入会话** 预览中覆盖用户提示词的问题 ([#13425](https://github.com/getpaseo/paseo/pull/13425)，贡献者：[@wzh4464](https://github.com/wzh4464))
- 修复包含大型系统提示词的 Pi 会话在 **导入会话** 中显示为无标题的问题 ([#13577](https://github.com/getpaseo/paseo/pull/13577))
- 修复 Linux 上通过 Flatpak 安装的 Zed 未出现在 **选择编辑器** 列表中的问题 ([#5718](https://github.com/getpaseo/paseo/pull/5718))
- 修复归档后遗留在 Paseo worktree 根目录下的目录在 **项目** 建议中被单独列出的问题 ([#13330](https://github.com/getpaseo/paseo/pull/13330)，贡献者：[@tic-top](https://github.com/tic-top))
- 修复 GitLab 和 Gitea 合并请求刷新失败时仅报告通用 CLI 命令错误、未指出具体异常响应字段的问题 ([#13593](https://github.com/getpaseo/paseo/pull/13593))
- 修复 `paseo run --output-schema` 在 Muse 等未声明原生结构化输出支持的插件 Provider 上失败的问题 ([#13494](https://github.com/getpaseo/paseo/pull/13494))
- 修复 Web 端和桌面端插件时间线卡片中无换行的长文本溢出卡片边界的问题 ([#13275](https://github.com/getpaseo/paseo/pull/13275)，贡献者：[@alfred0zhu](https://github.com/alfred0zhu))
- 修复仅提供基础语言翻译时，使用地区语言标签的插件概览回退为英文的问题 ([#13343](https://github.com/getpaseo/paseo/pull/13343)，贡献者：[@sobamemil](https://github.com/sobamemil))
- 修复桌面端和 Web 端悬停侧边栏工作区行后，已被移出缓存的工作区仍滞留在内存中的问题 ([#13412](https://github.com/getpaseo/paseo/pull/13412))
- 修复在超过十个缓存工作区之间切换时 Paseo 桌面端为浏览器新标签页请求输出 `MaxListenersExceededWarning` 警告的问题 ([#13499](https://github.com/getpaseo/paseo/pull/13499)，贡献者：[@feltrindavide](https://github.com/feltrindavide))

## 0.21.5 - 2026-12-15

### 修复

- 修复过高的 Agent 提问卡片将问题文本顶出可视区域的问题，现改为卡片内部滚动并将 **关闭** 与 **提交** 固定在底部 ([#13461](https://github.com/getpaseo/paseo/pull/13461))
- 修复流式回复期间到达的通知或插件条目将单条助手回复拆分为多条消息的问题 ([#13453](https://github.com/getpaseo/paseo/pull/13453)，贡献者：[@Tong-bit-art](https://github.com/Tong-bit-art))
- 修复旧版或由组织托管的 Claude Code（低于 2.1.326）会话无法启动的问题，现改为在进程内运行 Paseo 内置工具，并跳过已配置的外部 MCP 服务器同时显示警告 ([#13361](https://github.com/getpaseo/paseo/pull/13361), [#13427](https://github.com/getpaseo/paseo/pull/13427))
- 修复 OMP Agent 在长流式回复期间中途退出的问题，现改为仅请求增量消息更新 ([#13400](https://github.com/getpaseo/paseo/pull/13400)，贡献者：[@LiebeLee](https://github.com/LiebeLee))
- 修复关闭空闲 OMP 会话时终止共享 OMP daemon 并导致其他 OMP 会话无法持久化对话记录的问题 ([#13404](https://github.com/getpaseo/paseo/pull/13404)，贡献者：[@LiebeLee](https://github.com/LiebeLee))
- 修复通过明文 HTTP 提供服务的 Web 界面在缺少 Clipboard API 时插件复制按钮失败的问题 ([#13440](https://github.com/getpaseo/paseo/pull/13440)，贡献者：[@superlikex](https://github.com/superlikex))
- 修复插件市场 **已安装** 标签页仍显示英文清单描述而非本地化描述，且搜索忽略本地化文本的问题 ([#13344](https://github.com/getpaseo/paseo/pull/13344)，贡献者：[@sobamemil](https://github.com/sobamemil))
- 从 **添加 Provider** 列表中移除已下线的 Agoragentic 预设 ([#13429](https://github.com/getpaseo/paseo/pull/13429))

## 0.21.4 - 2026-12-14

### 改进

- 为启用 MCP 的 Pi 会话改为单次启动，不再额外拉起一次性探测进程 ([#13301](https://github.com/getpaseo/paseo/pull/13301)，贡献者：[@VladimirGVP](https://github.com/VladimirGVP))
- 调度器每次轮询不再重复读取未变更的定时任务文件 ([#13287](https://github.com/getpaseo/paseo/pull/13287))

### 插件

- 修复 Provider 目录加载完成后，插件 `<AgentChat>` 视图中的模型选择器仍停留在 **加载中...** 的问题 ([#13198](https://github.com/getpaseo/paseo/pull/13198)，贡献者：[@NightWatcher314](https://github.com/NightWatcher314))
- 修复 daemon 重启后，插件向尚未加载的 Agent 追加时间线条目时报错 `Unknown agent` 的问题 ([#13273](https://github.com/getpaseo/paseo/pull/13273)，贡献者：[@zwmmm](https://github.com/zwmmm))
- 修复插件更新检查在已安装较新版本时仍提示降级到旧的 registry 固定版本或旧的 Git 默认分支的问题 ([#13342](https://github.com/getpaseo/paseo/pull/13342)，贡献者：[@sobamemil](https://github.com/sobamemil))
- 修复在 Windows 上安装或更新插件并将暂存目录移入目标位置时因文件锁定导致失败的问题 ([#13182](https://github.com/getpaseo/paseo/pull/13182))

### 修复

- 修复 Android 和 iOS 上 **模型** 及其他设置行摘要被过早截断的问题 ([#13226](https://github.com/getpaseo/paseo/pull/13226))
- 修复已清除或陈旧的已保存 Provider 选项阻碍现有对话切换 Provider 的问题 ([#13199](https://github.com/getpaseo/paseo/pull/13199))
- 修复继承自内置 Provider 的自定义 Provider 使用 **复制恢复命令** 失败的问题 ([#13181](https://github.com/getpaseo/paseo/pull/13181)，贡献者：[@liho00](https://github.com/liho00))
- 修复 Web 端和桌面端对话在隐藏标签页的消息历史更新后返回时向上跳动的问题 ([#13212](https://github.com/getpaseo/paseo/pull/13212)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 Web 端和桌面端流式输出回复期间多段落引用块丢失段落间距的问题 ([#13280](https://github.com/getpaseo/paseo/pull/13280))
- 修复分屏窗格中仍有其他标签页时关闭当前标签页会导致焦点跳到另一个窗格的问题 ([#13274](https://github.com/getpaseo/paseo/pull/13274))
- 修复在已保存标签页加载完成前打开的 Paseo 桌面端浏览器新标签页被覆盖的问题 ([#13192](https://github.com/getpaseo/paseo/pull/13192))
- 修复 Windows 安装程序在更新时未能检测到单个正在运行的 Paseo 进程并将其关闭的问题 ([#13299](https://github.com/getpaseo/paseo/pull/13299))
- 修复 daemon 停止或更新时遇到拒绝连接的存活终端 worker 进程未能将其终止的问题 ([#13300](https://github.com/getpaseo/paseo/pull/13300))
- 修复向历史较长的 Agent 发送提示词时出现数秒卡顿的问题 ([#13341](https://github.com/getpaseo/paseo/pull/13341)，贡献者：[@sobamemil](https://github.com/sobamemil))
- 修复恢复的 Claude Code 会话在附加提示词未变化时仍弃用 Claude Code 已记录系统提示词的问题 ([#13170](https://github.com/getpaseo/paseo/pull/13170)，贡献者：[@sj58320](https://github.com/sj58320))
- 修复 Codex 列出可用模型时遗漏第一页之后返回模型的问题 ([#13204](https://github.com/getpaseo/paseo/pull/13204)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复共享同一 Codex 主目录的多个 Codex 配置将同一会话重复导入，或在另一配置仍在使用时提前归档该会话的问题 ([#13225](https://github.com/getpaseo/paseo/pull/13225)，贡献者：[@chanhopk](https://github.com/chanhopk))
- 修复 Pi 扩展在压缩结束时追加消息导致 `/compact` 期间发送的提示词被丢弃的问题 ([#13265](https://github.com/getpaseo/paseo/pull/13265)，贡献者：[@itssimon](https://github.com/itssimon))
- 修复 Antigravity Provider 在版本检查失败后直到重启 daemon 前一直处于不可用状态的问题 ([#13197](https://github.com/getpaseo/paseo/pull/13197))
- 修复使用 CLI 1.5.15 及以上版本的已恢复 Antigravity 会话在恢复后立即收到实时更新时丢弃更新或将其合并到旧消息的问题 ([#10868](https://github.com/getpaseo/paseo/pull/10868)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复 GitHub PR 监听在先前被替代的检查运行已取消时从不报告检查通过的问题 ([#13321](https://github.com/getpaseo/paseo/pull/13321)，贡献者：[@itssimon](https://github.com/itssimon))
- 修复 PR 被移出合并队列时 GitHub PR 监听未通知 Agent 的问题 ([#13322](https://github.com/getpaseo/paseo/pull/13322)，贡献者：[@itssimon](https://github.com/itssimon))
- 修复接收方在消息送达前被归档或删除时，排队的 `send_agent_prompt` 调用方未收到关闭通知的问题 ([#13284](https://github.com/getpaseo/paseo/pull/13284))
- 修复无提示词的幂等 Agent 创建在保存 Agent 后被 daemon 重启中断时重试失败的问题 ([#13262](https://github.com/getpaseo/paseo/pull/13262))
- 修复工作区标签在仅更改颜色或大小写后被删除时，在客户端追赶同步后仍然保留的问题 ([#13368](https://github.com/getpaseo/paseo/pull/13368)，贡献者：[@Tong-bit-art](https://github.com/Tong-bit-art))

## 0.21.3 - 2026-12-13

- **重新打开已关闭的标签页**：Cmd/Ctrl+Shift+T 会重新打开你最近关闭的标签页，关闭 Agent 标签页时会显示 **撤销** 提示。**新建终端** 的快捷键改为 Ctrl+Shift+`。([#13152](https://github.com/getpaseo/paseo/pull/13152))
- **在任意标签页取消归档**：命令中心的 **全部** 和 **工作区** 标签页现会显示最近归档的工作区，每个已归档的条目都有 **取消归档** 按钮，Cmd/Ctrl+Y 可打开 **已归档**。([#13176](https://github.com/getpaseo/paseo/pull/13176))
- **更小的 Android 应用**：Android 应用的下载体积减小约 37 MB。([#13167](https://github.com/getpaseo/paseo/pull/13167)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))

### 改进

- 运行中的轮次以平铺的行显示，仅在轮次结束时折叠为摘要 ([#13166](https://github.com/getpaseo/paseo/pull/13166))
- 命令中心显示已归档的工作区和 Agent 时，不再等待每个主机响应 ([#13165](https://github.com/getpaseo/paseo/pull/13165))
- 新的 worktree 使用应用已有的 Provider 和模型目录时，不再重新下载该目录 ([#13159](https://github.com/getpaseo/paseo/pull/13159))

### 变更

- 未设置听写语言时，听写改由语音识别服务自动检测语言 ([#13122](https://github.com/getpaseo/paseo/pull/13122)，贡献者：[@fidelix](https://github.com/fidelix))

### 插件

- 修复 `useComposer()` 和 `useComposers({ agentId })` 对同一个 Composer 返回不同对象的问题 ([#13168](https://github.com/getpaseo/paseo/pull/13168))

### 修复

- 修复 Agent 工作时向上滚动后，已结束的轮次保持展开的问题 ([#13150](https://github.com/getpaseo/paseo/pull/13150))
- 修复输入时命令中心的已归档结果在光标下移动的问题 ([#13151](https://github.com/getpaseo/paseo/pull/13151))
- 修复每次按键时命令中心的高亮短暂消失的问题 ([#13145](https://github.com/getpaseo/paseo/pull/13145))
- 修复子 Agent 弹出框打开时短暂显示原始模型 ID 的问题 ([#13155](https://github.com/getpaseo/paseo/pull/13155))
- 修复桌面端在某张附加图片的文件丢失时无法发送消息的问题 ([#13115](https://github.com/getpaseo/paseo/pull/13115))
- 修复在首次创建仍在进行时重新打开 **新建工作区**，会再创建一个工作区和 Agent 的问题 ([#13077](https://github.com/getpaseo/paseo/pull/13077)，贡献者：[@jasonhnd](https://github.com/jasonhnd))
- 修复主 Agent 仍在等待子 Agent 时触发 **智能体已完成** 提醒的问题 ([#13128](https://github.com/getpaseo/paseo/pull/13128)，贡献者：[@TheUnlimited64](https://github.com/TheUnlimited64))
- 修复语音模式下 Claude Code 和 Pi 超过 60 秒的语音回复被截断的问题 ([#13137](https://github.com/getpaseo/paseo/pull/13137))
- 修复生成大图片时 Codex 轮次和对话历史因 "Maximum call stack size exceeded" 失败的问题 ([#13136](https://github.com/getpaseo/paseo/pull/13136)，贡献者：[@m8928](https://github.com/m8928))
- 修复 Grok 的后台任务提醒及其他隐藏的 ACP 提示词显示为用户消息的问题 ([#9456](https://github.com/getpaseo/paseo/pull/9456)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复通过 `ssh://` 主机运行 `paseo terminal send-keys` 时报告按键已发送、但终端从未收到的问题 ([#13148](https://github.com/getpaseo/paseo/pull/13148))

## 0.21.2 - 2026-12-13

- **命令中心的已归档标签页**：已归档的工作区和 Agent 现集中在命令中心的同一个标签页中，可从侧边栏底部的 **已归档** 按钮打开。([#13053](https://github.com/getpaseo/paseo/pull/13053), [#13117](https://github.com/getpaseo/paseo/pull/13117))
- **悬停显示链接目标**：在桌面端和 Web 端，悬停或用 Tab 键聚焦对话中的链接时会显示其目标地址。([#13047](https://github.com/getpaseo/paseo/pull/13047))
- **长对话大纲**：在桌面端和 Web 端，超过 24 条提示词的对话会显示精简的大纲导轨和可滚动的提示词列表。([#12895](https://github.com/getpaseo/paseo/pull/12895))

### 安全

- 将 Paseo 桌面端升级到 Electron 44.12.2，带来上游安全修复和最新时区数据，同时修正 America/Vancouver 时区显示的时间早一小时的问题 ([#12622](https://github.com/getpaseo/paseo/pull/12622))
- 将 `ws` 升级到 8.23.2、`undici` 升级到 7.30.5、`body-parser` 升级到 1.20.9，并将 Docker 镜像升级到 Node 22.24.0 ([#12976](https://github.com/getpaseo/paseo/pull/12976))
- 将 `@modelcontextprotocol/sdk` 升级到 1.32.2，HTTP 和 SSE MCP 重定向现仅在同源内跟随 ([#12976](https://github.com/getpaseo/paseo/pull/12976))
- Docker 镜像中的 daemon 依赖现从仓库 lockfile 构建，不再在构建时从 npm registry 解析 ([#13084](https://github.com/getpaseo/paseo/pull/13084))
- 将已发布的 `@getpaseo/*` 包的依赖固定为精确版本 ([#12967](https://github.com/getpaseo/paseo/pull/12967))
- 检出 PR 或 MR 前要求 GitHub、GitLab 和 Gitea 返回 fork 信息，并修复部署在子路径下的 Gitea 实例中 PR 的查找 ([#13068](https://github.com/getpaseo/paseo/pull/13068))
- 当请求的设置与正在运行的 OpenCode 服务不一致时，不再将 OpenCode 运行时设置的值（包括 Provider 环境变量值）写入 daemon 日志 ([#13067](https://github.com/getpaseo/paseo/pull/13067))
- 当 `PASEO_RELAY_USE_TLS` 或 `PASEO_RELAY_PUBLIC_USE_TLS` 为无法识别的值，或 `PASEO_PASSWORD` 只包含空白字符时，daemon 将拒绝启动 ([#13069](https://github.com/getpaseo/paseo/pull/13069))
- 移除 daemon 中未使用的 `/public` 静态文件路由 ([#13070](https://github.com/getpaseo/paseo/pull/13070))

### 新增

- 在移动端侧边栏中新增用量摘要 ([#13045](https://github.com/getpaseo/paseo/pull/13045))
- 顶层 MCP 客户端调用 `send_agent_prompt` 时新增 `queue` 选项 ([#12431](https://github.com/getpaseo/paseo/pull/12431)，贡献者：[@djbclark](https://github.com/djbclark))

### 改进

- 运行中的轮次会在提示词下方以展开的摘要显示其工作内容，Agent 工作期间工具调用行不再重新分组 ([#12983](https://github.com/getpaseo/paseo/pull/12983))
- 切换标签页、重新加载应用或重新打开对话和文件预览时，不再重新下载未改变的图片 ([#13005](https://github.com/getpaseo/paseo/pull/13005))

### 插件

- 将 `@getpaseo/plugin` 的精确 `zod` peer 依赖从 4.4.3 改为 4.6.7，即 npm 安装的 Paseo 已在使用的版本 ([#9260](https://github.com/getpaseo/paseo/pull/9260)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复手机上插件侧边栏视图延伸到底部浮动的搜索、**设置**、**更多** 和 `+` 控件下方的问题 ([#13046](https://github.com/getpaseo/paseo/pull/13046))
- 修复在 Paseo 底部表单、菜单或命令中心打开时插件弹出模态框导致桌面端和 Web 端应用卡死的问题 ([#13076](https://github.com/getpaseo/paseo/pull/13076)，贡献者：[@cat0825](https://github.com/cat0825))

### 修复

- 修复 **移除 project** 和 **归档工作区** 会停止正在运行的 Agent 却没有相应确认提示的问题 ([#13043](https://github.com/getpaseo/paseo/pull/13043))
- 修复在较窄的桌面端和 Web 端窗口中按 Enter 无法发送消息的问题 ([#12055](https://github.com/getpaseo/paseo/pull/12055)，贡献者：[@palagm](https://github.com/palagm))
- 修复已归档工作区仍在加载时命令中心搜索结果闪烁或显示 **没有匹配项** 的问题 ([#12973](https://github.com/getpaseo/paseo/pull/12973))
- 修复在运行中的轮次期间发送的后续消息开启新轮次时对话跳动的问题 ([#13058](https://github.com/getpaseo/paseo/pull/13058))
- 修复在 iPad 和桌面端分屏窗格的窄 Composer 中点击模型按钮会打开被截断且缺少思考和模式控件的模型选择器的问题 ([#13113](https://github.com/getpaseo/paseo/pull/13113))
- 修复系统崩溃或断电后 Agent 记录文件被填零、导致这些 Agent 从列表中消失的问题 ([#13042](https://github.com/getpaseo/paseo/pull/13042))
- 修复从仓库子目录或通过符号链接打开的工作区中，变更面板的文件操作和代码托管平台链接使用错误路径的问题 ([#8574](https://github.com/getpaseo/paseo/pull/8574)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复对话时间线中缺少 Codex sleep 步骤的问题 ([#13088](https://github.com/getpaseo/paseo/pull/13088))
- 修复 Provider 会话已关闭时关闭语音模式后 Agent 仍保留语音模式提示词和工具策略的问题 ([#13006](https://github.com/getpaseo/paseo/pull/13006)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复语音模式下 Pi Agent 无法调用 `speak` 工具的问题 ([#13037](https://github.com/getpaseo/paseo/pull/13037))
- 修复 GitButler 等 worktree 管理器已复制 `.worktreeinclude` 中列出的符号链接时创建 worktree 失败的问题 ([#13024](https://github.com/getpaseo/paseo/pull/13024)，贡献者：[@Abulkosim](https://github.com/Abulkosim))
- 修复 Android 应用在界面更新时随机崩溃的问题 ([#13116](https://github.com/getpaseo/paseo/pull/13116))
- 修复 Android 应用在折叠、展开或旋转设备以及切换主题时崩溃的问题 ([#12348](https://github.com/getpaseo/paseo/pull/12348)，贡献者：[@Frostbyrne](https://github.com/Frostbyrne))
- 修复 Android 应用在关闭仍在加载的终端或文件标签页后切换主题时崩溃的问题 ([#13090](https://github.com/getpaseo/paseo/pull/13090))
- 修复 Android 应用在打开大型工作区时切换到后台崩溃的问题 ([#13092](https://github.com/getpaseo/paseo/pull/13092))
- 修复 Android 应用在滚动对话时遇到异常多点触控事件崩溃的问题 ([#13089](https://github.com/getpaseo/paseo/pull/13089))
- 修复项目、网站或 Provider 图标包含无效 SVG 长度或路径时 Android 应用闪退的问题 ([#12644](https://github.com/getpaseo/paseo/pull/12644))
- 修复 iOS 和 iPadOS 直连带方括号的 IPv6 daemon 地址时返回 HTTP 403 的问题 ([#12995](https://github.com/getpaseo/paseo/pull/12995)，贡献者：[@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- 修复 macOS 上 `PATH` 中有其他 `lsof` 排在 `/usr/sbin/lsof` 之前时所有远程工作区浏览器标签页均无法加载的问题 ([#12993](https://github.com/getpaseo/paseo/pull/12993)，贡献者：[@Abulkosim](https://github.com/Abulkosim))
- 修复桌面端浏览器标签页因 user agent 包含 Paseo 和 Electron 而被部分网站拦截的问题 ([#12914](https://github.com/getpaseo/paseo/pull/12914)，贡献者：[@drzfan](https://github.com/drzfan))

## 0.21.1 - 2026-12-11

### 修复

- 修复在 `0.21.0` 上当 `daemon.listen` 使用非回环主地址时桌面端和本地 CLI 拒绝 daemon 密码（并拦截无密码 daemon）的问题，并在 `local-credential` 被拒绝时回退到显式密码 ([#12990](https://github.com/getpaseo/paseo/pull/12990))

## 0.21.0 - 2026-12-11

- **全新移动端侧边栏**：移动端侧边栏合并为单一滚动列表，底部配备更大的浮动胶囊控件，提供搜索、**设置**、**更多** 以及长按 `+` 快速打开最近项目。更简洁的顶栏将 Paseo 标志与一键 **显示** 和 **Hosts** 控件排在一起，原生手机还新增了全屏命令中心和更顺滑的 **设置** 切换动画。([#12668](https://github.com/getpaseo/paseo/pull/12668), [#12855](https://github.com/getpaseo/paseo/pull/12855), [#12870](https://github.com/getpaseo/paseo/pull/12870), [#12872](https://github.com/getpaseo/paseo/pull/12872), [#12897](https://github.com/getpaseo/paseo/pull/12897), [#12959](https://github.com/getpaseo/paseo/pull/12959), [#12772](https://github.com/getpaseo/paseo/pull/12772))
- **更沉稳的桌面端侧边栏与布局**：核心操作收拢到安静的顶栏中用于搜索和 **新建工作区**，**定时任务** 移至底部栏，为工作区和插件留出更多垂直空间。所有内置主题采用更柔和的三级边框阶梯，调整窗口大小、折叠或展开与切换文件浏览器均在单帧内完成。([#12832](https://github.com/getpaseo/paseo/pull/12832), [#12852](https://github.com/getpaseo/paseo/pull/12852), [#12885](https://github.com/getpaseo/paseo/pull/12885), [#12670](https://github.com/getpaseo/paseo/pull/12670))
- **等待状态与心跳指示**：正在等待后台任务、子 Agent 或 PR 监听的 Agent 现会在侧边栏、标签页和子 Agent 胶囊中显示 **等待中** 状态及计数。工作区行展示简洁的 heartbeat 计数，对话内的 **心跳** 胶囊则会显示下次检查的运行时间。([#12252](https://github.com/getpaseo/paseo/pull/12252), [#12654](https://github.com/getpaseo/paseo/pull/12654), [#12611](https://github.com/getpaseo/paseo/pull/12611)，贡献者：[@mb-dev](https://github.com/mb-dev))
- **跨工作区子 Agent 状态**：运行在其他工作区或主机上的子 Agent 条目现会就地显示所属工作区、主机、PR、CI 检查和 diff 统计，方便跟踪多 worktree 协作而无需来回跳转。([#12705](https://github.com/getpaseo/paseo/pull/12705))
- **已归档工作区与 Agent**：直接从侧边栏底部的停靠 **已归档** 栏恢复已归档工作区，并从各个工作区菜单或命令中心重新打开已归档 Agent，取代已退役的历史页面。([#12569](https://github.com/getpaseo/paseo/pull/12569), [#12572](https://github.com/getpaseo/paseo/pull/12572), [#12583](https://github.com/getpaseo/paseo/pull/12583))
- **可折叠与平铺侧边栏视图**：可折叠 **已置顶**、**工作区** 和 **已归档** 分组，或将分组设为 **无**，以按 **状态** 或 **状态变更** 排序的平铺列表展示工作区。([#12255](https://github.com/getpaseo/paseo/pull/12255), [#12560](https://github.com/getpaseo/paseo/pull/12560))
- **直接进入新建工作区**：打开 Paseo 或连接尚无活动工作区的主机时，现直接进入 **新建工作区**，不再经过已退役的四卡片首页。([#12873](https://github.com/getpaseo/paseo/pull/12873))
- **全 Provider 工具审批策略**：现可在包括 Pi、Antigravity 和插件 Provider 在内的所有 Agent Provider 上预先批准 MCP 或内置工具，并可选择拒绝未匹配的权限请求。([#12531](https://github.com/getpaseo/paseo/pull/12531))
- **Daemon 级必需插件**：将关键插件设为 **必需** 后，若插件加载失败或意外退出，daemon 将拒绝启动或干净停止。([#12701](https://github.com/getpaseo/paseo/pull/12701)，贡献者：[@clkao](https://github.com/clkao))
- **插件 SDK 能力扩展**：插件现可切换自身的侧边栏视图、读取主机字体缩放比例、渲染项目图标、在 Agent 工具中发送通知以及从订阅处理函数返回清理函数。([#12882](https://github.com/getpaseo/paseo/pull/12882), [#12883](https://github.com/getpaseo/paseo/pull/12883), [#12587](https://github.com/getpaseo/paseo/pull/12587), [#12585](https://github.com/getpaseo/paseo/pull/12585))
- **Nikus 深色主题**：源自 [@nikuscs](https://github.com/nikuscs) 在 Discord `#showcase` 分享的沉稳配色，Nikus 作为内置深色主题带来暖炭黑界面、奶油白文字与柔和金色强调色。([#12813](https://github.com/getpaseo/paseo/pull/12813)，贡献者：[@nikuscs](https://github.com/nikuscs))

### 安全

- 将本地凭据认证限制为仅限直接回环与本地 IPC 连接，拒绝中继、Hub 及非回环连接使用本地凭据 ([#12823](https://github.com/getpaseo/paseo/pull/12823)，贡献者：[@muyeyy](https://github.com/muyeyy))
- 改用单 Agent 能力令牌验证 Agent MCP 请求，不再使用共享 daemon 令牌与查询参数 ([#12599](https://github.com/getpaseo/paseo/pull/12599))
- 在连接或更新 Hub 关联权限时强制校验调用方权限上限并串行化更新 ([#12826](https://github.com/getpaseo/paseo/pull/12826)，贡献者：[@Brandon168](https://github.com/Brandon168), [@DXlaboratory](https://github.com/DXlaboratory))
- 在 Hub 注册时改为发送 SHA-256 密钥指纹，不再发送原始 daemon 配对公钥 ([#12825](https://github.com/getpaseo/paseo/pull/12825)，贡献者：[@denis-spirin](https://github.com/denis-spirin), [@DogukanK](https://github.com/DogukanK))
- 为自动和按需项目图标查找加上 daemon 状态路径防护 ([#12818](https://github.com/getpaseo/paseo/pull/12818)，贡献者：[@muyeyy](https://github.com/muyeyy))
- 在保留的 fork PR 分支上保留不受信任来源标记，确保重新检出或基于其创建分支时仍需审批初始化命令 ([#12819](https://github.com/getpaseo/paseo/pull/12819)，贡献者：[@freedom2132](https://github.com/freedom2132))
- 在 Windows 上严格从 `PATH` 解析裸命令名称，并将 `cmd.exe` 回退限制为内置 shell 命令 ([#12820](https://github.com/getpaseo/paseo/pull/12820)，贡献者：[@freedom2132](https://github.com/freedom2132), [@Brandon168](https://github.com/Brandon168))
- 拒绝无效的文件上传帧序列，并在确认成功前校验磁盘上目标文件是否为常规文件及字节大小是否匹配 ([#12711](https://github.com/getpaseo/paseo/pull/12711)，贡献者：[@jasonhnd](https://github.com/jasonhnd))

### 新增

- 在项目设置中新增 **移除项目** 操作 ([#12897](https://github.com/getpaseo/paseo/pull/12897))

### 改进

- 减少 daemon 中重复的 Git、Provider 及用量 CLI 子进程调用，并为长期驻留的服务缓存设置上限 ([#12835](https://github.com/getpaseo/paseo/pull/12835))
- 通过原生解码二进制 WebSocket 负载、去重预览缓存以及在不解码整张位图的情况下读取尺寸，加快 Android 打开包含大量图片的对话 ([#12714](https://github.com/getpaseo/paseo/pull/12714))
- 通过隔离浮层订阅、延迟挂载未打开的底部表单以及在侧边栏关闭时跳过更新，减少应用外壳和侧边栏的后台 UI 刷新 ([#12869](https://github.com/getpaseo/paseo/pull/12869), [#12867](https://github.com/getpaseo/paseo/pull/12867), [#12863](https://github.com/getpaseo/paseo/pull/12863))
- 将带边框的侧边栏空状态卡片替换为与工作区行对齐的无边框操作行 ([#12853](https://github.com/getpaseo/paseo/pull/12853))
- 在连接过程中使用骨架屏占位，使桌面侧边栏用量行从首帧起保持稳定高度，并在底部栏仅显示一处用量入口 ([#12598](https://github.com/getpaseo/paseo/pull/12598))
- 使侧边栏分组标题字体粗细与侧边栏导航项保持一致 ([#12651](https://github.com/getpaseo/paseo/pull/12651))
- 去掉工作区行徽章之间的圆点分隔符并统一间距 ([#12577](https://github.com/getpaseo/paseo/pull/12577))

### 变更

- 移除全局 **历史** 页面，由侧边栏 **已归档** 分组和工作区内的 **已归档的智能体** 替代，并将旧 `/sessions` 链接重定向至主机或工作区视图 ([#12583](https://github.com/getpaseo/paseo/pull/12583))

### 插件

- 当用户正在查看目标 Agent 时，`server.notifications.send` 现返回 `{ status: "suppressed", reason: "focused" }` 且不消耗去重键 ([#12586](https://github.com/getpaseo/paseo/pull/12586))
- 为 `paseo plugin init` 脚手架添加 `@types/node`，并新增用于创建纯 daemon 插件的 `--server-only` 参数 ([#12566](https://github.com/getpaseo/paseo/pull/12566))
- 使插件模式和客户端贡献校验具备向前兼容性，遇到未识别的未来字段或贡献类型时仅警告并跳过对应条目 ([#12874](https://github.com/getpaseo/paseo/pull/12874))
- 在插件库清单中保留 `requirements.app` 和 Git `artifact.tag`，在应用插件库中展示 `requirements.app`，并动态加载插件库分类 ([#12881](https://github.com/getpaseo/paseo/pull/12881))
- 将客户端插件生命周期、查询和活跃订阅锚定到主机 ID，使插件在连接故障切换和更换时保持挂载 ([#12827](https://github.com/getpaseo/paseo/pull/12827))
- 修复应用启动或断线时在插件目录加载期间已选插件主题回退为 **系统** 主题的问题 ([#6524](https://github.com/getpaseo/paseo/pull/6524)，贡献者：[@truelecter](https://github.com/truelecter))
- 修复插件 ACP Provider 在 Agent 将工具调用标记为 `completed` 或 `failed` 后仍保留待处理权限请求的问题 ([#12720](https://github.com/getpaseo/paseo/pull/12720)，贡献者：[@KYN4](https://github.com/KYN4))
- 修复未先点击插件页面内嵌 `<AgentChat>` 区域时按 `Cmd+L` 无法聚焦 Composer 的问题 ([#12709](https://github.com/getpaseo/paseo/pull/12709)，贡献者：[@omercnet](https://github.com/omercnet))

### 修复

- 修复通过 Paseo 切换 Claude Code 会话的模型后，**重新加载 Agent** 误报历史分歧并跳过外部轮次的问题 ([#12896](https://github.com/getpaseo/paseo/pull/12896))
- 修复以 `SubagentHandback` 结束且父记录缺少完成通知的 Claude Code 后台子 Agent 在会话重放后仍显示为 **运行中** 的问题 ([#12802](https://github.com/getpaseo/paseo/pull/12802))
- 修复在 Claude Desktop 中分叉的 Claude Code 会话在 **导入会话** 中被隐藏或误打开父会话记录的问题 ([#12773](https://github.com/getpaseo/paseo/pull/12773))
- 修复重新导入已归档的前台会话时跳过磁盘上外部新增轮次的问题 ([#12774](https://github.com/getpaseo/paseo/pull/12774))
- 修复包含多个活跃或历史子 Agent 的 OpenCode v2 会话出现 `AbortSignal` 监听器泄漏、冗余子 Agent HTTP 轮询及 daemon worker 内存溢出的问题 ([#12828](https://github.com/getpaseo/paseo/pull/12828))
- 修复空闲运行时清理未能回收已进入 `error` 状态的 Agent 并阻塞其空闲父会话清理的问题 ([#12842](https://github.com/getpaseo/paseo/pull/12842)，贡献者：[@sheng143998](https://github.com/sheng143998))
- 修复正在监听 PR 或 MR 的空闲 Agent 显示为已完成而不是 **等待中** 状态的问题 ([#12652](https://github.com/getpaseo/paseo/pull/12652))
- 修复提升排队消息发送时出现对话布局跳动、短暂空闲闪烁，以及将第一条排队消息的图片附加到同批后续纯文本消息上的问题 ([#12571](https://github.com/getpaseo/paseo/pull/12571))
- 修复点击指向已归档 Agent 的 `paseo://` 链接后标签页未能保持打开的问题 ([#12661](https://github.com/getpaseo/paseo/pull/12661))
- 修复在 Windows 上删除受监控的工作区或项目目录后 `daemon-worker` 持续占满单个 CPU 核心的问题 ([#12786](https://github.com/getpaseo/paseo/pull/12786)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复在 Windows 和 macOS 上超过 250,000 个条目的大型工作树永久回退为 Git 轮询并反复重新扫描的问题 ([#11399](https://github.com/getpaseo/paseo/pull/11399)，贡献者：[@alchemyyy](https://github.com/alchemyyy), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复在 Windows 上工作区路径仅大小写不同时为同一仓库重复创建 `.git` 元数据监听的问题 ([#12286](https://github.com/getpaseo/paseo/pull/12286)，贡献者：[@stv1024](https://github.com/stv1024))
- 修复在 Windows 上执行 `paseo daemon start` 及 worker 重启时弹出可见控制台窗口的问题 ([#12418](https://github.com/getpaseo/paseo/pull/12418)，贡献者：[@ArcticLampyrid](https://github.com/ArcticLampyrid), [@vrckstr](https://github.com/vrckstr))
- 修复目录中某个条目返回 `EACCES` 或 `EPERM` 时，文件面板隐藏同级可读文件和文件夹的问题 ([#12388](https://github.com/getpaseo/paseo/pull/12388))
- 修复携带文件夹路径启动 Paseo Desktop 时在主机启动和连接完成前丢弃或误路由该文件夹的问题 ([#12663](https://github.com/getpaseo/paseo/pull/12663)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复点击 Agent 回复中包含空格的文件或文件夹路径 Markdown 链接时无响应的问题 ([#12784](https://github.com/getpaseo/paseo/pull/12784)，贡献者：[@sj58320](https://github.com/sj58320))
- 修复在网页端和桌面端点击 Markdown 表格表头或单元格内的图片无法打开图片查看器的问题 ([#12808](https://github.com/getpaseo/paseo/pull/12808))
- 修复在触控网页端轻触 diff 行时刚打开的审查批注面板立即关闭的问题 ([#12910](https://github.com/getpaseo/paseo/pull/12910))
- 修复在 Android 和 iOS 上向左滑动关闭移动端侧边栏时同一次触摸会滚动侧边栏列表的问题 ([#12958](https://github.com/getpaseo/paseo/pull/12958))
- 修复工具调用面板的错误输出被 Android 系统导航栏遮挡的问题 ([#12936](https://github.com/getpaseo/paseo/pull/12936))
- 修复两个问题共用同一标题时问题表单会覆盖已选答案的问题 ([#12907](https://github.com/getpaseo/paseo/pull/12907)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复在窄屏移动端和桌面分栏宽度下设置行挤压标签或过早换行的问题 ([#12830](https://github.com/getpaseo/paseo/pull/12830))
- 修复紧凑手机布局下在 **设置** 上打开侧边栏抽屉时底层退回上一工作区的问题 ([#12858](https://github.com/getpaseo/paseo/pull/12858))
- 修复在 Android 上侧边栏归档撤销提示和批量选择栏在淡出首帧向下跳动的问题 ([#12812](https://github.com/getpaseo/paseo/pull/12812))
- 修复内置 `paseo` 技能将 `list_profiles` 返回的配置文件字段误写为 `featureValues` 而非 `options` 并遗漏 `systemPrompt` 的问题 ([#12076](https://github.com/getpaseo/paseo/pull/12076)，贡献者：[@puchkoff](https://github.com/puchkoff))

## 0.20.3 - 2026-12-09

### 新增

- 新增用量余额固定功能，可固定 Claude 额外用量、Codex 额度和 OpenRouter 花费等余额，放不下时侧边栏用量摘要会换到第二行显示 ([#12518](https://github.com/getpaseo/paseo/pull/12518))
- 在 Claude、Codex、OpenCode、Pi、OMP 以及 Antigravity 等 ACP Provider 的 MCP 工具调用和授权卡片上显示 MCP 服务器和工具名称 ([#12492](https://github.com/getpaseo/paseo/pull/12492))

### 改进

- Android 语音输入改为以语音识别模式而非通话模式录音，提升转写质量 ([#12660](https://github.com/getpaseo/paseo/pull/12660))
- 加快打开和重新加载包含大量工具调用的长 Claude 会话 ([#12467](https://github.com/getpaseo/paseo/pull/12467)，贡献者：[@SirisZheng](https://github.com/SirisZheng))
- **导入会话** 列出 Pi 和 OMP 会话时跳过其他工作区的会话文件，加快列表加载 ([#12507](https://github.com/getpaseo/paseo/pull/12507)，贡献者：[@royenheart](https://github.com/royenheart))
- 用量来源短暂触发限流时继续显示上次的用量数据而不显示错误，并降低 Claude 用量的轮询频率 ([#12346](https://github.com/getpaseo/paseo/pull/12346))

### 变更

- 停靠的侧边栏改为在按下鼠标按键时打开工作区，而不再等到松开 ([#12323](https://github.com/getpaseo/paseo/pull/12323))
- `list_agents` 和 `list_workspaces` MCP 工具改为返回覆盖整个主机的简短、可搜索结果，完整工作区详情改由新增的 `inspect_workspace` 工具提供 ([#12224](https://github.com/getpaseo/paseo/pull/12224))

### 插件

- 新增 `client.addChatFooterItem`，插件可在 Agent 对话底部渲染内容 ([#12336](https://github.com/getpaseo/paseo/pull/12336)，贡献者：[@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- 修复插件已处理子 Agent 的权限请求后，父 Agent 仍被唤醒的问题 ([#12625](https://github.com/getpaseo/paseo/pull/12625)，贡献者：[@revitteth](https://github.com/revitteth))
- 修复一个 Agent 的插件通知导致另一个 Agent 的通知被去重或限流的问题 ([#12565](https://github.com/getpaseo/paseo/pull/12565))
- 修复网页端在浏览器后退或前进后插件重新启动的问题 ([#11916](https://github.com/getpaseo/paseo/pull/11916)，贡献者：[@tomgrin10](https://github.com/tomgrin10))

### 修复

- 修复 Codex 未完成停止操作后 Agent 拒绝新提示词的问题，再次点击停止现在会结束卡住的 Codex 进程 ([#12505](https://github.com/getpaseo/paseo/pull/12505)，贡献者：[@michaelmwu](https://github.com/michaelmwu), [@thomasvan](https://github.com/thomasvan))
- 修复网页端和桌面端切回 **系统** 主题后不再跟随系统浅色和深色切换的问题 ([#12563](https://github.com/getpaseo/paseo/pull/12563))
- 修复网页端和桌面端从 **历史** 或 **新建工作区** 打开工作区后又跳回上一个工作区的问题 ([#12521](https://github.com/getpaseo/paseo/pull/12521))
- 修复公式中某一行为 `=` 或以 `+` 开头时，块级数学公式显示为被拆成标题和列表的原始 TeX 的问题 ([#12556](https://github.com/getpaseo/paseo/pull/12556)，贡献者：[@sj58320](https://github.com/sj58320))
- 修复切换标签页后 **上下文窗口** 悬浮卡片仍停留在屏幕上的问题 ([#11264](https://github.com/getpaseo/paseo/pull/11264)，贡献者：[@Kel077](https://github.com/Kel077))
- 修复 **更改** 面板中较长的提交列表溢出面板而无法滚动的问题 ([#11176](https://github.com/getpaseo/paseo/pull/11176)，贡献者：[@HuyNong](https://github.com/HuyNong))
- 修复 **更改** diff 中固定的文件标题上出现审查 `+` 按钮的问题 ([#12272](https://github.com/getpaseo/paseo/pull/12272)，贡献者：[@ykakade](https://github.com/ykakade))
- 修复桌面端将标签页拖到浏览器页面上时拖拽中断的问题，现在可以在页面上放下以拆分窗格 ([#12378](https://github.com/getpaseo/paseo/pull/12378))
- 修复文件浏览器将符号链接的文件夹（如 macOS 上的 `/tmp`）显示为文件的问题 ([#12503](https://github.com/getpaseo/paseo/pull/12503)，贡献者：[@2214962083](https://github.com/2214962083))
- 修复 **添加 project** 搜索遇到读取永不返回的文件夹（如失效的网络挂载）时，直到超时都没有结果的问题 ([#11690](https://github.com/getpaseo/paseo/pull/11690))
- 修复 OpenCode v2 Agent 在适用 `ask` 权限规则时未经询问就运行 Paseo 工具的问题 ([#12447](https://github.com/getpaseo/paseo/pull/12447))
- 修复 Codex 命令以非零退出码结束时显示 `Tool call failed` 而不显示退出码的问题 ([#8537](https://github.com/getpaseo/paseo/pull/8537)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复拒绝 Codex 命令或补丁后对话中出现两行失败记录的问题 ([#12374](https://github.com/getpaseo/paseo/pull/12374)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复 Codex 提供所选模型不支持的推理强度的问题 ([#12406](https://github.com/getpaseo/paseo/pull/12406)，贡献者：[@pumpkinzomb](https://github.com/pumpkinzomb))
- 修复在发送第一条提示词前重新加载 Codex Agent 失败的问题 ([#12401](https://github.com/getpaseo/paseo/pull/12401)，贡献者：[@Ben-Daming](https://github.com/Ben-Daming))
- 修复已归档的 Codex Agent 在读取历史后思考级别显示为 `auto` 而非已保存级别的问题 ([#12459](https://github.com/getpaseo/paseo/pull/12459)，贡献者：[@camerontaylor](https://github.com/camerontaylor))
- 修复 **思考** 面板在下一段内容流式输出前先多出一个空行的问题 ([#12385](https://github.com/getpaseo/paseo/pull/12385)，贡献者：[@squizzi](https://github.com/squizzi))
- 修复兼容 OpenAI 的 TTS 服务器返回非 24 kHz 采样率的 PCM 音频时，语音播放变慢且音调变低的问题 ([#12627](https://github.com/getpaseo/paseo/pull/12627)，贡献者：[@attacco](https://github.com/attacco))
- 修复自托管 GitLab 返回不含 `/-/` 的合并请求 URL 时，**创建 MR** 报告失败的问题 ([#12597](https://github.com/getpaseo/paseo/pull/12597))
- 修复输出量很大的 worktree 初始化命令失败时向 daemon 日志写入超长日志行的问题 ([#12525](https://github.com/getpaseo/paseo/pull/12525))
- 修复 Git 出错后归档 worktree 留下空文件夹的问题 ([#12476](https://github.com/getpaseo/paseo/pull/12476))
- 修复下一个闰日在一年以后时，2 月 29 日的定时任务无法保存的问题 ([#12420](https://github.com/getpaseo/paseo/pull/12420)，贡献者：[@Mar-garet](https://github.com/Mar-garet))
- 修复已归档的后台和内部 Agent 出现在 **导入会话** 中的问题 ([#12352](https://github.com/getpaseo/paseo/pull/12352)，贡献者：[@xluos](https://github.com/xluos))
- 修复更改搜索或文件夹后 **导入会话** 仍按上一次的分页大小请求的问题 ([#12416](https://github.com/getpaseo/paseo/pull/12416)，贡献者：[@royenheart](https://github.com/royenheart))
- 修复已停用的 `paseo-loop` 技能副本一直保留的问题，保存技能选择时会提示删除 ([#12475](https://github.com/getpaseo/paseo/pull/12475)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复韩语界面中启动选项、daemon 停止警告和设置项未翻译的问题 ([#12371](https://github.com/getpaseo/paseo/pull/12371)，贡献者：[@abruption](https://github.com/abruption))
- 修复 Agent 创建失败时报告错误码 `unknown` 而非具体错误码的问题 ([#12485](https://github.com/getpaseo/paseo/pull/12485))

## 0.20.2 - 2026-12-08

### 修复

- 修复处于受控模式（如 Claude `auto`、`default` 或 `acceptEdits`）的 Agent 通过 MCP 工具创建 Pi 或跨提供商 Agent 时被拦截的问题，将跨 Agent 授权交由调用方自身权限机制处理，同时继续阻止 Agent 自我提权 ([#12446](https://github.com/getpaseo/paseo/pull/12446))

## 0.20.1 - 2026-12-07

### 修复

- 修复 Docker 安装因已发布包之间的 `zod` 版本不一致而无法列出 Paseo MCP 工具的问题 ([#12399](https://github.com/getpaseo/paseo/pull/12399))

## 0.20.0 - 2026-12-07

- **LaTeX 数学公式**：对话、计划、文件预览和 PR 现已默认渲染行内和块级 LaTeX 数学公式，覆盖桌面端、网页端和移动端。([#11966](https://github.com/getpaseo/paseo/pull/11966))
- **快速切换工作区**：轻按 `Ctrl+Tab`（网页端为 `` Alt+` ``）即可切回上一个工作区，按住则弹出 Arc 风格的悬浮切换器，从最近访问的工作区中选择。([#12116](https://github.com/getpaseo/paseo/pull/12116))
- **实时管理 daemon 密码**：无需重启即可在 **设备** 页面或 CLI 中设置、修改或移除 daemon 密码，密码轮换后无需离开当前工作区即可就地重新输入。([#11892](https://github.com/getpaseo/paseo/pull/11892), [#11895](https://github.com/getpaseo/paseo/pull/11895))
- **命令中心子列表**：在命令中心中新增模型、配置文件、文件和主题的专用子列表，避免在常规搜索时误触发切换。([#12115](https://github.com/getpaseo/paseo/pull/12115), [#12215](https://github.com/getpaseo/paseo/pull/12215), [#12235](https://github.com/getpaseo/paseo/pull/12235))
- **插件键盘快捷键**：插件现可注册键盘快捷键并与内置快捷键统一管理，**快捷键** 设置会提示按键冲突，命令中心也会显示快捷键徽章。([#12122](https://github.com/getpaseo/paseo/pull/12122))
- **远程连接压缩传输**：较大的 WebSocket 帧现会自动压缩，受保护的中继连接改用二进制帧封装，同步与 diff 带宽最高可减少 80%。([#12117](https://github.com/getpaseo/paseo/pull/12117), [#12114](https://github.com/getpaseo/paseo/pull/12114), [#12134](https://github.com/getpaseo/paseo/pull/12134))
- **更快的冷启动速度**：冷启动仅求值首屏所需代码，并在网页端按需加载语言包、图标、Mermaid 图表、终端与文件面板，入口包体积缩减超过 8 MiB。([#12151](https://github.com/getpaseo/paseo/pull/12151), [#10494](https://github.com/getpaseo/paseo/pull/10494), [#12152](https://github.com/getpaseo/paseo/pull/12152), [#12153](https://github.com/getpaseo/paseo/pull/12153), [#12154](https://github.com/getpaseo/paseo/pull/12154), [#12155](https://github.com/getpaseo/paseo/pull/12155)，贡献者：[@maci0](https://github.com/maci0))
- **Oh My Pi 独立用量**：Oh My Pi 现拥有独立的用量数据源，支持代理账号的配额展示，并停止重复轮询 Claude 用量。([#12231](https://github.com/getpaseo/paseo/pull/12231))
- **插件嵌入对话与 HTML**：插件现可通过 `<AgentChat>` 嵌入实时 Agent 对话，并通过 `<HtmlFrame>` 渲染沙箱化的交互式 HTML。([#9602](https://github.com/getpaseo/paseo/pull/9602), [#11943](https://github.com/getpaseo/paseo/pull/11943)，贡献者：[@tomgrin10](https://github.com/tomgrin10), [@Brandon168](https://github.com/Brandon168))

### 破坏性变更

- 使用 MCP 服务器的 Claude Code 会话现在需要 [Claude Code 2.1.326 或更高版本](https://paseo.sh/zh-CN/docs/supported-providers/claude-code)，以便通过 stdin 而不是启动参数传递 MCP 凭据，低于该版本的会话会被拒绝直至更新 ([#11911](https://github.com/getpaseo/paseo/pull/11911))

### 安全

- 在 Agent MCP 工具上强制执行调用方谱系、跨 Provider 模式上限和保留的 `paseo.*` 标签规则，防止 Agent 自行批准权限或越权提升 ([#11862](https://github.com/getpaseo/paseo/pull/11862))
- 将桌面端浏览器自动化标签页、文件上传、主机路由和浏览器配置文件分区严格限定在当前活动主机和工作区内 ([#11893](https://github.com/getpaseo/paseo/pull/11893))
- 统一链接打开行为，支持应用内 `paseo://` 路由、自定义应用协议的按协议确认提示，并彻底拦截 `javascript:`、`data:` 和 `file:` 协议 ([#12083](https://github.com/getpaseo/paseo/pull/12083))
- 在解压下载的本地语音模型归档前，校验固定的 SHA-256 摘要和精确文件大小 ([#12091](https://github.com/getpaseo/paseo/pull/12091))
- 将发布的 `@getpaseo/cli` 和 `@getpaseo/server` 包的直接运行时依赖固定为锁文件中的精确版本 ([#12113](https://github.com/getpaseo/paseo/pull/12113))

### 新增

- 在侧边栏主机切换器中新增 **管理主机** 入口，可直接打开 **设置 → 主机** ([#12347](https://github.com/getpaseo/paseo/pull/12347))
- 在 `list_profiles` 中新增账号用量和配额信息，并将 OpenRouter 用量匹配扩展到 Pi 和 Oh My Pi ([#12112](https://github.com/getpaseo/paseo/pull/12112))

### 改进

- 优先加载可见、置顶及近期活跃的侧边栏工作区，让 daemon 启动后 Git 状态和 PR 徽章更快显示 ([#12339](https://github.com/getpaseo/paseo/pull/12339))
- 在 **设置 → 设备** 中显示 daemon 观测到的对端 IP 地址和准确的设备类型，并用简洁的访问权限说明替代原始权限标签 ([#11902](https://github.com/getpaseo/paseo/pull/11902))
- 向 **直接连接** 表单粘贴 `host:port` 或 URI 时，自动填充主机、端口、SSL 和密码字段 ([#12099](https://github.com/getpaseo/paseo/pull/12099))
- 改进纯黑、浅色及插件主题下的悬停、选中和聚焦边框对比度 ([#12095](https://github.com/getpaseo/paseo/pull/12095), [#12094](https://github.com/getpaseo/paseo/pull/12094))
- 将分段控件更新为单行可滚动胶囊轨道，并统一表单文本输入框样式 ([#12089](https://github.com/getpaseo/paseo/pull/12089), [#12098](https://github.com/getpaseo/paseo/pull/12098))
- 紧凑化新建标签页启动器间距，并将无参数的插件工作区面板并入主标签页分组 ([#12327](https://github.com/getpaseo/paseo/pull/12327))
- 将工作区面板的渲染错误隔离在出错面板内并提供内联重试按钮，不再导致整个应用崩溃 ([#11338](https://github.com/getpaseo/paseo/pull/11338))

### 变更

- 未指定基础分支的新建 worktree 改为基于仓库的远程跟踪默认分支创建和对比，而不再使用过期的本地分支 ([#12128](https://github.com/getpaseo/paseo/pull/12128)，贡献者：[@ortschun](https://github.com/ortschun))

### 插件

- 通过独立的 Plugin Helper，使打包版 macOS 桌面应用中的插件可以加载原生 `.node` 扩展 ([#11958](https://github.com/getpaseo/paseo/pull/11958))
- 通过 `translations.<locale>.media` 在应用插件库和 paseo.sh 上支持多语言插件商店截图 ([#12210](https://github.com/getpaseo/paseo/pull/12210))
- 为工作区面板和 Agent 面板新增作者定义的 Zod `params` 模式与 `identity` 键，支持打开带键标签页或就地更新参数 ([#12026](https://github.com/getpaseo/paseo/pull/12026))
- 新增 `tab.setTitle`，使已挂载的工作区、Agent 和文件面板可在运行时动态更新标签页标题 ([#12020](https://github.com/getpaseo/paseo/pull/12020))
- 在插件面板和页面属性中新增 `openScreen`，用于跳转至同一插件的其他页面 ([#12021](https://github.com/getpaseo/paseo/pull/12021))
- 新增声明式 `addComposerPillItem` 和 `<ComposerPill>`，向 Composer 胶囊弹出框传入 `workspaceId` 与 `agentId`，并保持 `usePanelTab` setter 引用稳定 ([#12019](https://github.com/getpaseo/paseo/pull/12019), [#12212](https://github.com/getpaseo/paseo/pull/12212))
- 为桌面端 Explorer 中的工作区、Agent 和文件面板新增可选的 `minWidth` 属性 ([#12084](https://github.com/getpaseo/paseo/pull/12084))
- 将插件弹出框改为原始有界画布，由插件自行控制滚动、内边距和固定底部栏 ([#12088](https://github.com/getpaseo/paseo/pull/12088))
- 将 Git 插件的安装和更新改为过滤克隆，避免历史记录中包含大文件的仓库超时失败 ([#11980](https://github.com/getpaseo/paseo/pull/11980), [#11999](https://github.com/getpaseo/paseo/pull/11999)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复 Android 上插件页面、面板和文件面板底部内容被系统导航栏遮挡的问题 ([#12079](https://github.com/getpaseo/paseo/pull/12079))
- 修复紧凑布局下插件弹出框面板在调整尺寸时将底部操作按钮挤出视口的问题 ([#12186](https://github.com/getpaseo/paseo/pull/12186))
- 修复桌面端插件打开的链接弹出空白 Electron 窗口而不是在系统浏览器中打开的问题 ([#11951](https://github.com/getpaseo/paseo/pull/11951)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复时间线插件替换工具调用和思考过程后 **折叠轮次** 无法折叠该轮次的问题 ([#11974](https://github.com/getpaseo/paseo/pull/11974))
- 修复非英语语言环境下插件附件来源的菜单标签和选择器状态仍显示英文的问题 ([#11744](https://github.com/getpaseo/paseo/pull/11744)，贡献者：[@iicdii](https://github.com/iicdii))
- 修复重新加载插件时中止正在运行的 Agent 后台任务，而不是等任务结束后再重新打开会话的问题 ([#11938](https://github.com/getpaseo/paseo/pull/11938)，贡献者：[@Zayooo00](https://github.com/Zayooo00))
- 修复插件更新保存失败后仍运行新版本候选插件却在列表中显示旧插件的问题 ([#12197](https://github.com/getpaseo/paseo/pull/12197))
- 修复空闲的可恢复 ACP 插件会话进入错误状态而不是正常关闭的问题 ([#11376](https://github.com/getpaseo/paseo/pull/11376)，贡献者：[@geoqiao](https://github.com/geoqiao))
- 修复插件 Provider 会话关闭失败后 Agent 一直卡在 `Unknown provider session` 错误的问题 ([#12304](https://github.com/getpaseo/paseo/pull/12304))
- 修复 Provider 复用子会话 ID 时，历史重放中的插件子会话覆盖较新运行记录的问题 ([#11442](https://github.com/getpaseo/paseo/pull/11442)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复插件慢 RPC 警告和超时错误缺少插件 ID 与方法名的问题 ([#12284](https://github.com/getpaseo/paseo/pull/12284)，贡献者：[@stv1024](https://github.com/stv1024), [@jamescordrey-ops](https://github.com/jamescordrey-ops))

### 修复

- 修复内容滚动、驻留浏览器标签页或在 Windows 上收窄窗口后，Electron 窗口无法通过标题栏拖动的问题 ([#11830](https://github.com/getpaseo/paseo/pull/11830)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复在桌面端对话草稿中按 `Page Down` 导致整个工作区面板向左偏移 12 像素的问题 ([#11983](https://github.com/getpaseo/paseo/pull/11983))
- 修复 `desktop-settings.json` 缺少迁移标记时，桌面应用每次启动都覆盖 `keepRunningAfterQuit` 设置的问题 ([#11984](https://github.com/getpaseo/paseo/pull/11984))
- 修复从 Linux 桌面端启动的 Chromium 应用被归入 Paseo 窗口标识分组的问题 ([#12040](https://github.com/getpaseo/paseo/pull/12040))
- 修复在 Linux 桌面端的全屏鼠标追踪终端应用中点击鼠标中键粘贴两次的问题 ([#12025](https://github.com/getpaseo/paseo/pull/12025))
- 修复在网页端和桌面端拖动已放大的图片预览时触发浏览器图片拖拽而不是平移画面的问题 ([#12247](https://github.com/getpaseo/paseo/pull/12247))
- 修复图片放大后仍完全位于视口内时预览仍显示抓手光标的问题 ([#11778](https://github.com/getpaseo/paseo/pull/11778)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复 Android 上双指缩放查看高分辨率图片时画面模糊的问题 ([#11989](https://github.com/getpaseo/paseo/pull/11989))
- 修复关闭 Composer 弹窗的同时跳转至 **设置** 时留下阻挡点击的不可见遮罩的问题 ([#12156](https://github.com/getpaseo/paseo/pull/12156))
- 修复网页端和桌面端悬停提示在滚动容器滚动后仍滞留在原位的问题 ([#12322](https://github.com/getpaseo/paseo/pull/12322)，贡献者：[@danberindei](https://github.com/danberindei))
- 修复网页端和桌面端浮层容器、背景遮罩和复合选择器行出现多余键盘聚焦框的问题 ([#12214](https://github.com/getpaseo/paseo/pull/12214))
- 修复 iPad Safari 等触控优先的宽屏浏览器中悬停控件始终隐藏，以及点击侧边栏工作区打开悬停卡片的问题 ([#12145](https://github.com/getpaseo/paseo/pull/12145))
- 修复手机上上下文详情面板在软件键盘后方打开的问题 ([#12307](https://github.com/getpaseo/paseo/pull/12307)，贡献者：[@mb-dev](https://github.com/mb-dev))
- 修复在 iOS 上粘贴或听写以 `I` 或 `M` 开头的文本时被附加为 `.tiff` 图片而不是插入文本的问题 ([#11232](https://github.com/getpaseo/paseo/pull/11232)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复网页端和桌面端溢出的工作区标签栏忽略垂直鼠标滚轮滚动的问题 ([#12061](https://github.com/getpaseo/paseo/pull/12061)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复标签栏溢出时新建或通过快捷键切换的工作区标签页仍停留在可视区域外的问题 ([#12203](https://github.com/getpaseo/paseo/pull/12203))
- 修复自动打开的工作区 Agent 标签页按随机 ID 顺序而不是创建顺序排列的问题 ([#9451](https://github.com/getpaseo/paseo/pull/9451)，贡献者：[@dinhphieu](https://github.com/dinhphieu))
- 修复桌面端 Agent 标签页右键菜单在较大字号下截断菜单项文字的问题 ([#12221](https://github.com/getpaseo/paseo/pull/12221)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复从右键菜单重命名终端标签页后关闭按钮一直保持显示的问题 ([#12003](https://github.com/getpaseo/paseo/pull/12003)，贡献者：[@JrDw0](https://github.com/JrDw0))
- 修复非英语语言环境下工作区侧边栏菜单中的 **标记为已读** 和 **标记为未读** 仍显示英文的问题 ([#12332](https://github.com/getpaseo/paseo/pull/12332)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 修复侧边栏 **显示偏好** 筛选弹出框超出窗口底部且无法滚动的问题 ([#11386](https://github.com/getpaseo/paseo/pull/11386)，贡献者：[@JrDw0](https://github.com/JrDw0))
- 修复窄侧边栏下多选提示条将关闭按钮折行到第二行的问题 ([#11274](https://github.com/getpaseo/paseo/pull/11274)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复工作区归档撤销提示条在淡出时跳回原位置的问题 ([#12296](https://github.com/getpaseo/paseo/pull/12296))
- 修复点击网页版应用发出的浏览器通知时未将浏览器窗口置前的问题 ([#11445](https://github.com/getpaseo/paseo/pull/11445)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复网页版 **直接连接** 中按空格键无法切换 **使用 SSL** 复选框的问题 ([#11477](https://github.com/getpaseo/paseo/pull/11477)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复中继断开期间已完成的回复在重连后仍卡在流式输出状态的问题 ([#11970](https://github.com/getpaseo/paseo/pull/11970))
- 修复轮次进行中重启 daemon 导致 Agent 的最近提示词时间戳回退到上一轮的问题 ([#12011](https://github.com/getpaseo/paseo/pull/12011)，贡献者：[@babo-jeonguk](https://github.com/babo-jeonguk))
- 修复无新文本输出的轮次结束时，Agent 完成通知重复显示上一轮回复内容的问题 ([#12014](https://github.com/getpaseo/paseo/pull/12014))
- 修复 Agent 通知预览去除标识符和文件名中下划线的问题 ([#12293](https://github.com/getpaseo/paseo/pull/12293)，贡献者：[@xunWhale](https://github.com/xunWhale), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复 Markdown 中两侧带空格的单个波浪号（如 `` `10:00` ~ `12:00` ``）被渲染为删除线的问题 ([#11824](https://github.com/getpaseo/paseo/pull/11824)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复紧邻中日韩字符或全角标点的裸文件路径将尾随标点一并纳入链接的问题 ([#11421](https://github.com/getpaseo/paseo/pull/11421)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复仅发送图片消息新建工作区时跳过自动命名的问题 ([#11233](https://github.com/getpaseo/paseo/pull/11233)，贡献者：[@suniceman](https://github.com/suniceman), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复根 Agent 从其他主机移交过来的工作区在仍在运行时显示为已完成的问题 ([#12166](https://github.com/getpaseo/paseo/pull/12166)，贡献者：[@axsuul](https://github.com/axsuul))
- 修复重命名已关闭的 Agent 后未向其他已连接客户端广播新标题的问题 ([#11856](https://github.com/getpaseo/paseo/pull/11856)，贡献者：[@xilinshancun](https://github.com/xilinshancun))
- 修复发送提示词后立即停止 Claude Agent 时该轮次被标记为错误而非已取消的问题 ([#10029](https://github.com/getpaseo/paseo/pull/10029)，贡献者：[@Huyvux12](https://github.com/Huyvux12))
- 修复已完成的 Claude 提问行显示原始 JSON 而不是提问内容与所选答案的问题 ([#12068](https://github.com/getpaseo/paseo/pull/12068))
- 修复 Codex 后台命令结束后追加重复行而不是更新原工具调用行的问题 ([#11934](https://github.com/getpaseo/paseo/pull/11934))
- 修复导入空闲的 Codex 会话时覆盖其原有模型、推理强度和 Plan 模式的问题 ([#12167](https://github.com/getpaseo/paseo/pull/12167)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复清除 Agent 的模型偏好设置后，Codex 后续轮次报缺少模型错误的问题 ([#12067](https://github.com/getpaseo/paseo/pull/12067))
- 修复 daemon 启动期间 Codex 版本探测超时导致 Codex **Auto-review** 模式消失的问题 ([#11865](https://github.com/getpaseo/paseo/pull/11865))
- 修复 OpenCode v2 压缩时未过滤未使用的桥接工具导致提示词缓存未命中的问题 ([#12048](https://github.com/getpaseo/paseo/pull/12048))
- 修复 OpenCode v1 每次重启恢复会话时重复追加权限规则副本的问题 ([#12232](https://github.com/getpaseo/paseo/pull/12232)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复为 OpenCode 的 `build` 和 `plan` Agent 设置自定义颜色后 MCP 权限上限检查失败的问题 ([#12182](https://github.com/getpaseo/paseo/pull/12182)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复删除 worktree 目录后空闲的 OpenCode 运行时无法清理的问题 ([#12043](https://github.com/getpaseo/paseo/pull/12043))
- 修复 Pi 进程退出后空闲清理无法回收对应 Pi 运行时的问题 ([#12337](https://github.com/getpaseo/paseo/pull/12337)，贡献者：[@VladimirGVP](https://github.com/VladimirGVP))
- 修复 Oh My Pi Agent 捕获的浏览器截图未显示在对话中的问题 ([#12058](https://github.com/getpaseo/paseo/pull/12058))
- 修复 **追加系统提示词** 覆盖 Oh My Pi 工作区自带 `APPEND_SYSTEM.md` 的问题 ([#12037](https://github.com/getpaseo/paseo/pull/12037)，贡献者：[@omercnet](https://github.com/omercnet))
- 修复 Oh My Pi 启动失败时阻塞 Provider 探测直至就绪超时的问题 ([#11738](https://github.com/getpaseo/paseo/pull/11738))
- 修复重新打开 Oh My Pi 对话时显示不支持的 `credential_pin` 历史记录行的问题 ([#9595](https://github.com/getpaseo/paseo/pull/9595)，贡献者：[@gtoxlili](https://github.com/gtoxlili))
- 修复重新打开已保存的 Oh My Pi 对话时用重载时间替换上一轮耗时的问题 ([#12257](https://github.com/getpaseo/paseo/pull/12257)，贡献者：[@Khang5687](https://github.com/Khang5687))
- 修复 Pi 和 Oh My Pi 模型选择器截断方括号内带冒号的模型名称的问题 ([#12291](https://github.com/getpaseo/paseo/pull/12291)，贡献者：[@ilteoood](https://github.com/ilteoood))
- 修复受限 Agent 在自身权限上限内启动 Antigravity 子 Agent 时被拒绝的问题 ([#12174](https://github.com/getpaseo/paseo/pull/12174)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复单行过大的 ACP stdout 输出导致整个 daemon 工作进程崩溃而非仅失败受影响会话的问题 ([#11894](https://github.com/getpaseo/paseo/pull/11894))
- 修复 Windows 上子进程保持 stdio 管道打开时，取消卡住的 ACP 子进程发生死锁的问题 ([#12216](https://github.com/getpaseo/paseo/pull/12216)，贡献者：[@igayowai](https://github.com/igayowai))
- 修复 ACP 网页搜索行丢失搜索查询词和结果的问题 ([#10835](https://github.com/getpaseo/paseo/pull/10835)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复同时提供思考开关和强度级别的 Cursor ACP 模型仅显示开和关的问题 ([#11444](https://github.com/getpaseo/paseo/pull/11444)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 ACP 发现流程对厂商扩展通知记录 `Method not found` 错误的问题 ([#11434](https://github.com/getpaseo/paseo/pull/11434)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 **导入会话** 对从未安装的内置 Provider CLI 显示警告的问题 ([#12226](https://github.com/getpaseo/paseo/pull/12226)，贡献者：[@dsingal0](https://github.com/dsingal0), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复 Provider CLI 的 `--version` 输出带样式时版本显示原始 ANSI 转义码的问题 ([#10616](https://github.com/getpaseo/paseo/pull/10616)，贡献者：[@neihyud](https://github.com/neihyud))
- 修复为本地 Claude 或 Codex 配置无害额外 CLI 参数后用量卡片消失的问题 ([#11963](https://github.com/getpaseo/paseo/pull/11963))
- 修复过期的 Z.ai 密钥显示「No active coding plan」而非登录被拒绝错误的问题 ([#11208](https://github.com/getpaseo/paseo/pull/11208)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 Windows 上 Paseo 主目录或模型路径包含非 ASCII 字符时本地语音听写和朗读失败的问题 ([#12241](https://github.com/getpaseo/paseo/pull/12241))
- 修复本地语音工作进程崩溃时向 Linux 和 Windows 用户提示检查 macOS DiagnosticReports 的问题 ([#11219](https://github.com/getpaseo/paseo/pull/11219)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复已连接主机不可达时导致 macOS daemon 在重连循环中崩溃的问题 ([#12120](https://github.com/getpaseo/paseo/pull/12120)，贡献者：[@hellozhangran](https://github.com/hellozhangran))
- 修复中断的后台 Git fetch 遗留临时 `tmp_pack_*` 文件以及 Windows 上超时 Git 命令泄漏子进程的问题 ([#12305](https://github.com/getpaseo/paseo/pull/12305))
- 修复 daemon 重启导致缓冲中的 PR 和 MR 监控更新丢失的问题 ([#12318](https://github.com/getpaseo/paseo/pull/12318))
- 修复远程 WebSocket 对端停止响应时 `paseo daemon stop` 挂起 10 秒的问题 ([#11880](https://github.com/getpaseo/paseo/pull/11880))
- 修复 Linux 和 macOS 上每个无法删除的终端工作进程副本导致 daemon 启动和停止卡顿 3 秒的问题 ([#10104](https://github.com/getpaseo/paseo/pull/10104)，贡献者：[@cxroop](https://github.com/cxroop))
- 修复 Linux 文件监视器在被监视目录删除时上报幽灵子路径删除事件的问题 ([#9289](https://github.com/getpaseo/paseo/pull/9289)，贡献者：[@maci0](https://github.com/maci0))
- 修复 Windows 上编辑已跟踪文件后工作区标题栏一直停留在 **Push** 直至手动刷新的问题 ([#3891](https://github.com/getpaseo/paseo/pull/3891)，贡献者：[@kueronya](https://github.com/kueronya))
- 修复提交文件列表将包含 `=>` 的字面文件名误解析为 Git 重命名的问题 ([#11480](https://github.com/getpaseo/paseo/pull/11480)，贡献者：[@suniceman](https://github.com/suniceman), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复对非 Git 目录请求 checkout diff 时返回 `UNKNOWN` 而非 `NOT_GIT_REPO` 的问题 ([#11940](https://github.com/getpaseo/paseo/pull/11940))
- 修复次要的过期 GitHub CLI 登录导致当前活跃 GitHub Enterprise 账号的 PR 功能失效的问题 ([#11937](https://github.com/getpaseo/paseo/pull/11937))
- 修复多个 worktree 轮询 Gitea 和 Forgejo PR 状态时触发 `429` 速率限制的问题 ([#12004](https://github.com/getpaseo/paseo/pull/12004)，贡献者：[@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复 Paseo Agent MCP 工具拒绝 `paseo ls` 和 `list_agents` 输出的唯一 7 位短 Agent ID 的问题 ([#11920](https://github.com/getpaseo/paseo/pull/11920)，贡献者：[@qwertyzhu](https://github.com/qwertyzhu))
- 修复 daemon 断开连接后 `paseo logs --follow` 静默挂起而未报错退出的问题 ([#11479](https://github.com/getpaseo/paseo/pull/11479)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复状态更新渲染相同文本时 `paseo logs -f` 重复输出工具调用行的问题 ([#11443](https://github.com/getpaseo/paseo/pull/11443)，贡献者：[@suniceman](https://github.com/suniceman), [@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复一次压缩在 `paseo logs` 和对话摘要中输出两次 `[Compacted]` 的问题 ([#12289](https://github.com/getpaseo/paseo/pull/12289)，贡献者：[@Eapp1e](https://github.com/Eapp1e))
- 修复 `paseo permit ls` 对 Pi 选择提示显示 `-` 而非提问内容的问题 ([#11954](https://github.com/getpaseo/paseo/pull/11954))
- 修复 CLI 命令和 `paseo daemon status` 在慢速中继连接上超时的问题 ([#11449](https://github.com/getpaseo/paseo/pull/11449)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 `paseo worktree create --cwd` 和 `paseo clone --dir` 按本地 daemon 工作目录而非调用方目录解析相对路径的问题 ([#11870](https://github.com/getpaseo/paseo/pull/11870), [#11901](https://github.com/getpaseo/paseo/pull/11901)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `paseo agent ls`、`paseo agent inspect` 和 `paseo worktree ls` 将与主目录共享前缀的同级路径破坏为无效 `~` 路径的问题 ([#11906](https://github.com/getpaseo/paseo/pull/11906), [#11918](https://github.com/getpaseo/paseo/pull/11918)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复活跃工作区超过 200 个的主机上 `paseo script` 无法找到第 200 个之后工作区的问题 ([#11873](https://github.com/getpaseo/paseo/pull/11873)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 Nix 包构建跳过 `patches/` 并导致网页端打包失败的问题 ([#12199](https://github.com/getpaseo/paseo/pull/12199))

## 0.19.3 - 2026-12-06

### 修复

- 修复两个 Agent 互相等待对方完成时，完成通知反复唤醒彼此的问题 ([#11969](https://github.com/getpaseo/paseo/pull/11969))

## 0.19.2 - 2026-12-05

### 修复

- 修复 OpenCode v2 中在消息中间、带附件或运行中选择的 Skill 被当作字面 `/skill` 文本发送而未加载的问题 ([#12142](https://github.com/getpaseo/paseo/pull/12142))
- 修复 Codex 中在消息中间、带附件或运行中选择的 Skill 未加载的问题 ([#12143](https://github.com/getpaseo/paseo/pull/12143))
- 修复桌面端图片附件在多窗口、切换标签页和排队发送追问消息时丢失的问题 ([#12082](https://github.com/getpaseo/paseo/pull/12082))

## 0.19.1 - 2026-12-03

### 变更

- 将 Agent 消息和子 Agent 完成通知的默认行为改为 `steer`，在不支持运行中转向的 Provider 上回退到 `queue` 而不中断当前轮次 ([#11915](https://github.com/getpaseo/paseo/pull/11915))

### 修复

- 修复直接发送 `steer` 或 `interrupt` 消息时清空队列中的消息和完成通知的问题 ([#11915](https://github.com/getpaseo/paseo/pull/11915))
- 修复排队消息批次在临时派发错误或启动超时后被丢弃而不是保留的问题 ([#11915](https://github.com/getpaseo/paseo/pull/11915))
- 修复 Claude 将排队的 steer 作为独立轮次执行后，父 Agent 漏收后续完成通知的问题 ([#11872](https://github.com/getpaseo/paseo/pull/11872))

## 0.19.0 - 2026-12-03

- **对话中切换 Provider**：可将对话切换到其他 Provider 并保留对话内容，对话记录现在存储在主机上。([#11410](https://github.com/getpaseo/paseo/pull/11410))
- **排队消息重启不丢失**：排队消息现在保存在主机上，应用重新加载、切换设备或 daemon 重启后都不会丢失。([#11424](https://github.com/getpaseo/paseo/pull/11424), [#11566](https://github.com/getpaseo/paseo/pull/11566), [#11740](https://github.com/getpaseo/paseo/pull/11740))
- **一键开关 Agent 工具**：Agent 工具现在由一个 **启用工具** 设置统一控制，包含编排、定时任务、PR 监控和浏览器分组，并默认开启。([#11189](https://github.com/getpaseo/paseo/pull/11189))
- **已连接设备列表**：**设置 → 设备** 现在会显示哪些客户端和主机已连接，以及各自可以访问的内容。([#11209](https://github.com/getpaseo/paseo/pull/11209))
- **插件评分卡**：应用和 paseo.sh 上的插件页面现在会显示评分卡、更新历史、相关插件和赞助链接。([#11563](https://github.com/getpaseo/paseo/pull/11563), [#11674](https://github.com/getpaseo/paseo/pull/11674), [#11691](https://github.com/getpaseo/paseo/pull/11691))
- **插件运行确认**：应用现在会在首次运行某个主机上插件的代码前询问一次，也可以在 **通用** 设置中关闭此提示。([#11717](https://github.com/getpaseo/paseo/pull/11717))
- **通过隧道共享服务**：可从 Scripts 菜单将正在运行的工作区服务共享到公网地址，开发服务器也会保留实时重载连接。服务现在通过 `localhost:<port>` 打开，`*.localhost` 服务地址已移除。([#11490](https://github.com/getpaseo/paseo/pull/11490))
- **Agent 运行时更省资源**：运行中的 Agent 占用的 CPU、GPU 和电量大幅减少，状态环、加载指示器和工具调用动画也更轻量。([#11456](https://github.com/getpaseo/paseo/pull/11456), [#11474](https://github.com/getpaseo/paseo/pull/11474), [#11564](https://github.com/getpaseo/paseo/pull/11564), [#11586](https://github.com/getpaseo/paseo/pull/11586), [#11591](https://github.com/getpaseo/paseo/pull/11591)，贡献者：[@djbclark](https://github.com/djbclark), [@luoph](https://github.com/luoph), [@mariotaku](https://github.com/mariotaku))
- **更稳定的流式回复**：流式回复在到达时即显示最终格式，长回复的渲染也不再随长度增长而变慢。([#11572](https://github.com/getpaseo/paseo/pull/11572), [#11582](https://github.com/getpaseo/paseo/pull/11582)，贡献者：[@luoph](https://github.com/luoph))
- **更快的移动端启动**：移动端冷启动后会更快显示上次的工作区，在 Android 上约快 0.7 秒。([#11390](https://github.com/getpaseo/paseo/pull/11390)，贡献者：[@luoph](https://github.com/luoph), [@maci0](https://github.com/maci0))
- **桌面端浏览器配置文件**：桌面端浏览器标签页可以使用不同颜色的独立配置文件，便于在同一网站上同时登录两个账号。([#10357](https://github.com/getpaseo/paseo/pull/10357), [#11772](https://github.com/getpaseo/paseo/pull/11772)，贡献者：[@clkao](https://github.com/clkao))
- **下滑收起 iOS 键盘**：向下拖动对话即可收起 iOS 键盘，键盘打开时对话控件首次点击即可生效。([#11625](https://github.com/getpaseo/paseo/pull/11625))

### 破坏性变更

- Paseo CLI 和 daemon 现在需要 Node.js 22.16.0 或更高版本 ([#11410](https://github.com/getpaseo/paseo/pull/11410))
- 中继连接现在默认要求[受保护的端到端加密](https://paseo.sh/zh-CN/docs/security)，因此 0.13.0 之前的应用无法再通过中继连接 ([#11864](https://github.com/getpaseo/paseo/pull/11864))

### 安全

- 桌面端浏览器中的网页默认禁止访问摄像头、麦克风、位置、通知和设备 ([#11837](https://github.com/getpaseo/paseo/pull/11837))
- 阻止客户端访问 Paseo 主目录中 daemon 自身的状态文件，并在已保存主机的 daemon 密钥变化时发出警告 ([#11452](https://github.com/getpaseo/paseo/pull/11452))
- 将 daemon WebSocket 和 HTTP 请求的回环来源匹配限制为 `localhost`、`127.0.0.1` 和 `::1` ([#11686](https://github.com/getpaseo/paseo/pull/11686))
- 禁止 PR 评论和审查中的图片读取主机上的文件 ([#11699](https://github.com/getpaseo/paseo/pull/11699))
- 禁止 `.worktreeinclude` 将本地文件复制到来自 fork PR 的 worktree 中 ([#11709](https://github.com/getpaseo/paseo/pull/11709))
- 拒绝指向定时任务目录之外的定时任务 ID ([#11727](https://github.com/getpaseo/paseo/pull/11727))

### 新增

- 在用量中新增 Antigravity 配额，仅在选择 **刷新** 时更新 ([#11585](https://github.com/getpaseo/paseo/pull/11585))
- 为 OpenCode v2 Agent 新增仅回退对话的功能 ([#11675](https://github.com/getpaseo/paseo/pull/11675))
- 为通过其他主机连接的主机上的工作区新增桌面端浏览器标签页 ([#11561](https://github.com/getpaseo/paseo/pull/11561))
- 新增 `paseo hub run`，可从终端启动 Hub 手动触发器 ([#11408](https://github.com/getpaseo/paseo/pull/11408))
- 在用量卡片和侧边栏摘要中新增 Claude Enterprise 月度支出 ([#11514](https://github.com/getpaseo/paseo/pull/11514)，贡献者：[@vivekkalyan](https://github.com/vivekkalyan))
- 为 Codex 个人支出限额新增 Spend credits 金额显示 ([#11702](https://github.com/getpaseo/paseo/pull/11702)，贡献者：[@vivekkalyan](https://github.com/vivekkalyan))

### 改进

- 对不含工作区链接的回复跳过 Markdown 预处理，加快对话打开速度 ([#11327](https://github.com/getpaseo/paseo/pull/11327))
- 仅为可见工作区更新 Git 操作，减少每次切换工作区的开销 ([#11332](https://github.com/getpaseo/paseo/pull/11332))
- 仅改变 token 用量的 Agent 更新不再触发侧边栏重新渲染 ([#11565](https://github.com/getpaseo/paseo/pull/11565)，贡献者：[@jl97mcad](https://github.com/jl97mcad))
- 反复切换工作区时，隐藏的工作区 Composer 会在十分钟后释放 ([#11613](https://github.com/getpaseo/paseo/pull/11613)，贡献者：[@js2me](https://github.com/js2me))
- 在较长的多行草稿中保持输入流畅 ([#11418](https://github.com/getpaseo/paseo/pull/11418))
- 桌面应用的网页界面改用 Brotli 和 gzip 压缩传输，不再发送未压缩的 25 MB 包 ([#10635](https://github.com/getpaseo/paseo/pull/10635)，贡献者：[@djbclark](https://github.com/djbclark))
- 对话加载改为显示一个稳定的加载指示器，并同时显示对话和 Composer，不再闪现 **正在更新消息** ([#11575](https://github.com/getpaseo/paseo/pull/11575))
- 恢复工作区时保持 Restoring 界面，直到工作区就绪 ([#11486](https://github.com/getpaseo/paseo/pull/11486))
- 调整移动端应用图标大小，使其与主屏幕上的其他图标一致，并支持 Android 主题图标和 iOS Liquid Glass ([#11851](https://github.com/getpaseo/paseo/pull/11851))
- 归档检查未提交的更改时，在 worktree 行上显示加载指示器 ([#11519](https://github.com/getpaseo/paseo/pull/11519), [#11574](https://github.com/getpaseo/paseo/pull/11574)，贡献者：[@cxroop](https://github.com/cxroop))
- 在主机选择器上显示各主机的图标和状态圆点 ([#11568](https://github.com/getpaseo/paseo/pull/11568))
- iPhone 上按硬件键盘的 Return 键即可发送提示词，与 iPad 一致 ([#11537](https://github.com/getpaseo/paseo/pull/11537))
- 将 **直接连接** 的 Advanced 字段替换为 **表单** 与 URI 切换，粘贴 `tcp://` URI 后一次点击即可连接 ([#11402](https://github.com/getpaseo/paseo/pull/11402)，贡献者：[@thecardcheat](https://github.com/thecardcheat))

### 变更

- 归档时如果 worktree 有未提交的更改，除非确认删除，否则保留该 worktree ([#11430](https://github.com/getpaseo/paseo/pull/11430))
- **新建工作区** 界面中的 **导入会话** 改为创建新的工作区 ([#11845](https://github.com/getpaseo/paseo/pull/11845))
- 关闭带有未发送草稿的 **新建 Agent** 标签页时，会先询问是否丢弃草稿 ([#11660](https://github.com/getpaseo/paseo/pull/11660))
- 在侧边栏中 Cmd/Ctrl+点击工作区改为打开该工作区，而不再进入选择模式 ([#11472](https://github.com/getpaseo/paseo/pull/11472))
- 已通过 `send_agent_prompt` 向调用方汇报的 Agent 不再额外发送完成通知 ([#11583](https://github.com/getpaseo/paseo/pull/11583))

### 插件

- 新增工作区布局 API，插件可以打开、移动和关闭面板与标签页 ([#11328](https://github.com/getpaseo/paseo/pull/11328))
- 新增 `ProviderIcon`，插件可以显示 Paseo 的 Provider 图标 ([#4664](https://github.com/getpaseo/paseo/pull/4664)，贡献者：[@omercnet](https://github.com/omercnet))
- 新增 `requirements.app`，可单独设置与 daemon 不同的最低应用版本 ([#11494](https://github.com/getpaseo/paseo/pull/11494)，贡献者：[@mcowger](https://github.com/mcowger))
- 修复插件在按下处理函数或定时器中出错导致 iOS 和 Android 应用关闭的问题 ([#11412](https://github.com/getpaseo/paseo/pull/11412))
- 修复网页端和桌面端插件弹出框每次打开都加载两次内容的问题 ([#11748](https://github.com/getpaseo/paseo/pull/11748)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- 修复桌面应用在插件重新加载后仍在内存中保留每个被替换插件版本的问题 ([#11800](https://github.com/getpaseo/paseo/pull/11800))
- 修复插件操作删除手动添加到 `config.json` 中插件条目的问题 ([#11501](https://github.com/getpaseo/paseo/pull/11501)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复 npm 在锁文件中省略 registry 地址时，注册表插件安装报 Missing npm artifact 错误的问题 ([#11656](https://github.com/getpaseo/paseo/pull/11656)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复 daemon 运行在大型目录下时，本地插件重新加载耗时 12 至 21 秒的问题 ([#11653](https://github.com/getpaseo/paseo/pull/11653))

### 修复

- 修复更改运行中 Agent 的思考强度、模式和模型后又跳回旧值的问题 ([#11850](https://github.com/getpaseo/paseo/pull/11850))
- 修复已完成的 Agent 短暂闪回运行中状态的问题 ([#11764](https://github.com/getpaseo/paseo/pull/11764))
- 修复对排队消息使用 **立即发送** 时取消正在运行的轮次、而不是引导该轮次的问题 ([#11827](https://github.com/getpaseo/paseo/pull/11827))
- 修复发送失败或完成后，覆盖发送期间输入的后续草稿的问题 ([#11448](https://github.com/getpaseo/paseo/pull/11448)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复附加超过 2000 px 的图片后，该对话之后的每一轮都失败的问题 ([#5119](https://github.com/getpaseo/paseo/pull/5119)，贡献者：[@RUIIIOVO](https://github.com/RUIIIOVO))
- 修复关闭 Paseo 工具时语音模式 Agent 始终不回话的问题 ([#11161](https://github.com/getpaseo/paseo/pull/11161))
- 修复在没有 daemon 连接时关闭语音模式后麦克风仍保持开启的问题 ([#11587](https://github.com/getpaseo/paseo/pull/11587)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复应用从后台返回后需要长达一分钟才能重新连接的问题 ([#10348](https://github.com/getpaseo/paseo/pull/10348)，贡献者：[@dongsun1](https://github.com/dongsun1))
- 修复一次 WebSocket 握手失败就使重连延迟翻倍的问题 ([#11428](https://github.com/getpaseo/paseo/pull/11428)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复应用切换到更快的连接后，对话仍停留在 **正在重新连接** 的问题 ([#11029](https://github.com/getpaseo/paseo/pull/11029)，贡献者：[@tmhaha](https://github.com/tmhaha))
- 修复重新打开已缓存的对话后 **正在更新消息** 一直显示的问题 ([#11464](https://github.com/getpaseo/paseo/pull/11464)，贡献者：[@oyzh888](https://github.com/oyzh888))
- 修复重连复用订阅后终端输出停止的问题 ([#10433](https://github.com/getpaseo/paseo/pull/10433)，贡献者：[@chirag127](https://github.com/chirag127))
- 修复应用在主机连接前启动时 **文件** 显示 **Host 未连接** 的问题 ([#11679](https://github.com/getpaseo/paseo/pull/11679))
- 修复主机离线时 **创建时间** 和 **最近提示词** 排序选项消失的问题 ([#11728](https://github.com/getpaseo/paseo/pull/11728))
- 修复在 iOS 和 Android 上横向滑动水平滚动区域时打开或关闭侧边面板的问题 ([#11841](https://github.com/getpaseo/paseo/pull/11841))
- 修复在 iOS 上点击标题栏会将对话、Explorer 或工作区列表滚动到顶部的问题 ([#11262](https://github.com/getpaseo/paseo/pull/11262)，贡献者：[@yzim](https://github.com/yzim))
- 修复文件面板在打开过程中被关闭后，留下阻挡点击的不可见遮罩的问题 ([#11317](https://github.com/getpaseo/paseo/pull/11317)，贡献者：[@LiebeLee](https://github.com/LiebeLee))
- 修复底部面板在打开动画开始前被关闭后仍保持打开的问题 ([#11632](https://github.com/getpaseo/paseo/pull/11632))
- 修复 Android 在选择图片期间重建应用后未附加任何内容的问题 ([#7734](https://github.com/getpaseo/paseo/pull/7734))
- 修复在 Linux 上中键点击标签页时将选中内容粘贴到终端的问题 ([#11818](https://github.com/getpaseo/paseo/pull/11818))
- 修复按下 Cmd/Ctrl+F 后立即输入时 **查找** 丢失前几个按键的问题 ([#11812](https://github.com/getpaseo/paseo/pull/11812))
- 修复在网页版 Composer 中粘贴文件时插入文件路径而不是添加附件的问题 ([#11718](https://github.com/getpaseo/paseo/pull/11718))
- 修复 **内容字体大小** 未应用到网页端对话中已有用户消息的问题 ([#11469](https://github.com/getpaseo/paseo/pull/11469)，贡献者：[@bearyjd](https://github.com/bearyjd))
- 修复 Markdown 表格单元格中的 `<br>` 拆分表格行的问题 ([#9587](https://github.com/getpaseo/paseo/pull/9587)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复网页端隐藏的对话行导致阅读位置偏移的问题 ([#11538](https://github.com/getpaseo/paseo/pull/11538)，贡献者：[@kogekiplay](https://github.com/kogekiplay))
- 修复不带结尾斜杠的工作区外文件夹链接被打开为损坏的文件标签页的问题 ([#11786](https://github.com/getpaseo/paseo/pull/11786))
- 修复 `paseo.json` 变更后 Scripts 菜单未更新的问题 ([#11768](https://github.com/getpaseo/paseo/pull/11768)，贡献者：[@odoo-mvds](https://github.com/odoo-mvds))
- 修复工具调用详情的空状态文字紧贴屏幕边缘的问题 ([#9129](https://github.com/getpaseo/paseo/pull/9129)，贡献者：[@ilteoood](https://github.com/ilteoood))
- 修复带附件的插件斜杠命令被当作消息发送给 Agent 的问题 ([#11483](https://github.com/getpaseo/paseo/pull/11483)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 **归档已完成的 subagent** 跳过已关闭子 Agent 的问题 ([#10865](https://github.com/getpaseo/paseo/pull/10865)，贡献者：[@sbhas2k](https://github.com/sbhas2k))
- 修复 **导入会话** 遗漏最新 ACP 会话的问题 ([#10675](https://github.com/getpaseo/paseo/pull/10675))
- 修复 **导入会话** 在 **重试** 期间隐藏 Provider 错误的问题 ([#11654](https://github.com/getpaseo/paseo/pull/11654))
- 修复 **导入会话** 无法打开旧版自定义 Codex Provider 对话的问题 ([#11852](https://github.com/getpaseo/paseo/pull/11852))
- 修复设置时丢弃 60 秒后才响应的 Provider 所给出的项目建议的问题 ([#11438](https://github.com/getpaseo/paseo/pull/11438)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复远程主机上的工作区显示 Open in file manager 的问题 ([#11463](https://github.com/getpaseo/paseo/pull/11463)，贡献者：[@sleroq](https://github.com/sleroq))
- 修复根目录为 `/` 的工作区无法使用 Reveal in Finder 的问题 ([#11206](https://github.com/getpaseo/paseo/pull/11206)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复桌面端预览大型 HTML 文件时显示空白面板的问题 ([#11504](https://github.com/getpaseo/paseo/pull/11504))
- 修复 Paseo RPM 无法与其他 Electron RPM 同时安装的问题 ([#11354](https://github.com/getpaseo/paseo/pull/11354))
- 修复 Windows 上 Restart and close 终端后终端程序仍在运行的问题 ([#11398](https://github.com/getpaseo/paseo/pull/11398))
- 修复已删除 worktree 的 Provider 检查导致 Agent 创建卡住的问题 ([#11646](https://github.com/getpaseo/paseo/pull/11646)，贡献者：[@ralston](https://github.com/ralston))
- 修复重新打开对话或重启 daemon 后，已完成的 Claude 子 Agent 显示为运行中或已取消的问题 ([#10848](https://github.com/getpaseo/paseo/pull/10848), [#11594](https://github.com/getpaseo/paseo/pull/11594), [#11602](https://github.com/getpaseo/paseo/pull/11602)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya), [@desmond-rai](https://github.com/desmond-rai))
- 修复由 Paseo 启动的 Claude Agent 缺少 Claude Code 对话标题的问题 ([#11057](https://github.com/getpaseo/paseo/pull/11057)，贡献者：[@Zayooo00](https://github.com/Zayooo00))
- 修复 Claude 自行开始的轮次在重新打开的对话中被隐藏、直到 **重新加载** 才显示的问题 ([#11405](https://github.com/getpaseo/paseo/pull/11405))
- 修复 Claude Code 系统通知从对话中丢失的问题 ([#11419](https://github.com/getpaseo/paseo/pull/11419)，贡献者：[@minamorl](https://github.com/minamorl))
- 修复导入的 Claude Code 对话中缺少 Goal set 回复的问题 ([#11733](https://github.com/getpaseo/paseo/pull/11733))
- 修复 Claude Code Stop hook 警告提示按下一个在 Paseo 中会打开 **添加项目** 的快捷键的问题 ([#11792](https://github.com/getpaseo/paseo/pull/11792))
- 修复在已归档的 Claude 对话中列出命令时启动 Claude Code 的问题 ([#11521](https://github.com/getpaseo/paseo/pull/11521)，贡献者：[@RawSalmon69](https://github.com/RawSalmon69))
- 修复 **停止** 对无响应的 Pi 和 OMP Agent 无效的问题 ([#11618](https://github.com/getpaseo/paseo/pull/11618)，贡献者：[@LouisDeconinck](https://github.com/LouisDeconinck))
- 修复扩展处理提示词时 Pi 轮次永远无法结束的问题 ([#10572](https://github.com/getpaseo/paseo/pull/10572)，贡献者：[@jsilhan](https://github.com/jsilhan))
- 修复 Pi 提示词在扩展预检期间超时后仍继续执行的问题 ([#11525](https://github.com/getpaseo/paseo/pull/11525)，贡献者：[@Stelath](https://github.com/Stelath))
- 修复扩展在回复前发送上下文时 Pi 重复显示提示词的问题 ([#11533](https://github.com/getpaseo/paseo/pull/11533)，贡献者：[@Stelath](https://github.com/Stelath))
- 修复在受信任的工作区中 Pi 对话跳过项目技能和设置的问题 ([#11527](https://github.com/getpaseo/paseo/pull/11527)，贡献者：[@patrick-motard](https://github.com/patrick-motard))
- 修复冲突解决后新建 Pi Agent 仍报旧扩展错误的问题 ([#11642](https://github.com/getpaseo/paseo/pull/11642))
- 修复 Agent 以所选选项批准 Pi 提示时 Pi 收到取消的问题 ([#11814](https://github.com/getpaseo/paseo/pull/11814)，贡献者：[@djbclark](https://github.com/djbclark))
- 修复首次发送提示词前缺少 OMP **快速** 开关的问题 ([#11553](https://github.com/getpaseo/paseo/pull/11553))
- 修复已完成的 OMP 表单提问不再显示提问内容和所选答案的问题 ([#11697](https://github.com/getpaseo/paseo/pull/11697), [#11706](https://github.com/getpaseo/paseo/pull/11706)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复 Codex 启动失败导致 daemon 崩溃的问题 ([#11847](https://github.com/getpaseo/paseo/pull/11847)，贡献者：[@xilinshancun](https://github.com/xilinshancun))
- 修复 Codex 退出后空闲的 Codex Agent 始终不释放资源的问题 ([#11839](https://github.com/getpaseo/paseo/pull/11839)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 修复 Codex 仍在启动时发送消息于 60 秒后报告失败的问题 ([#11547](https://github.com/getpaseo/paseo/pull/11547)，贡献者：[@nonononull](https://github.com/nonononull))
- 修复通过 `env codex` 等包装命令启动时 Codex 功能被隐藏的问题 ([#11221](https://github.com/getpaseo/paseo/pull/11221)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 Codex 异步提问的回答被拒绝的问题 ([#11225](https://github.com/getpaseo/paseo/pull/11225)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复重新打开 Codex 对话时重置其最近活动时间的问题 ([#10760](https://github.com/getpaseo/paseo/pull/10760)，贡献者：[@Juns-g](https://github.com/Juns-g))
- 修复 OpenCode 回复的段落连在一起的问题 ([#11745](https://github.com/getpaseo/paseo/pull/11745))
- 修复 Antigravity 子 Agent 工具调用将流式回复从单词中间截断的问题 ([#11535](https://github.com/getpaseo/paseo/pull/11535)，贡献者：[@Suhail](https://github.com/Suhail))
- 修复 Antigravity 轮次在内部执行器出错后仍以完成状态结束的问题 ([#10885](https://github.com/getpaseo/paseo/pull/10885)，贡献者：[@vecyang1](https://github.com/vecyang1), [@luoph](https://github.com/luoph))
- 修复 Provider 拒绝已保存的思考强度时 ACP 对话无法重新打开的问题 ([#10333](https://github.com/getpaseo/paseo/pull/10333))
- 修复切换模式后 ACP 思考强度选择器仍保留旧级别的问题 ([#11478](https://github.com/getpaseo/paseo/pull/11478)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 ACP 设置错误中缺少 Provider 说明的问题 ([#11431](https://github.com/getpaseo/paseo/pull/11431)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复上下文更新后 Muse 用量丢失 token 总数的问题 ([#11389](https://github.com/getpaseo/paseo/pull/11389)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 Claude 用量卡片持续数小时显示受速率限制的问题 ([#11597](https://github.com/getpaseo/paseo/pull/11597))
- 修复订阅变更后 Claude 用量仍显示旧套餐的问题 ([#11685](https://github.com/getpaseo/paseo/pull/11685)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复没有额度余额的账号 Codex 用量显示 0 额度的问题 ([#11515](https://github.com/getpaseo/paseo/pull/11515)，贡献者：[@vivekkalyan](https://github.com/vivekkalyan))
- 修复超出高级请求配额时 Copilot 用量获取失败的问题 ([#11006](https://github.com/getpaseo/paseo/pull/11006)，贡献者：[@nathanmcnulty](https://github.com/nathanmcnulty))
- 修复 Copilot 用量从 GitHub CLI 读取其他 GitHub 主机或账号 token 的问题 ([#11689](https://github.com/getpaseo/paseo/pull/11689))
- 修复从 fork 执行 **创建 PR** 时将 PR 创建在 fork 而非其上游仓库的问题 ([#11436](https://github.com/getpaseo/paseo/pull/11436)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 fork PR 在首次推送后从其 worktree 工作区中消失的问题 ([#11441](https://github.com/getpaseo/paseo/pull/11441)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 **创建 PR** 返回 API 地址而非 PR 页面的问题 ([#11439](https://github.com/getpaseo/paseo/pull/11439)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 GitHub 检查详情无法加载注释的问题 ([#11476](https://github.com/getpaseo/paseo/pull/11476)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复作业日志不可用时 GitHub 检查详情丢失注释的问题 ([#11509](https://github.com/getpaseo/paseo/pull/11509))
- 修复 Gitea 和 Forgejo 的草稿 PR 显示为已打开且存在冲突的问题 ([#11545](https://github.com/getpaseo/paseo/pull/11545)，贡献者：[@goodideal](https://github.com/goodideal))
- 修复 Git 远程地址为 IPv6 的工作区无法识别其 Gitea 或 Forgejo forge 的问题 ([#11692](https://github.com/getpaseo/paseo/pull/11692)，贡献者：[@jamescordrey-ops](https://github.com/jamescordrey-ops))
- 修复 `gh` 或 `glab` 命令忽略超时导致工作区刷新卡住的问题 ([#11252](https://github.com/getpaseo/paseo/pull/11252), [#11411](https://github.com/getpaseo/paseo/pull/11411))
- 修复在 Paseo worktree 中运行定时任务时创建重复项目的问题 ([#10378](https://github.com/getpaseo/paseo/pull/10378)，贡献者：[@kotusenka](https://github.com/kotusenka))
- 修复在其他归档或关闭操作进行时归档 Agent 报 Unknown agent 错误的问题 ([#10590](https://github.com/getpaseo/paseo/pull/10590)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复 Agent 回复过程中收到通知导致最后一条回复被截断的问题 ([#11578](https://github.com/getpaseo/paseo/pull/11578)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复排队消息以之后发送的提示词的模式运行的问题 ([#11722](https://github.com/getpaseo/paseo/pull/11722))
- 修复 `paseo ls --json` 丢失时间戳和后台任务的问题 ([#11423](https://github.com/getpaseo/paseo/pull/11423)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `paseo inspect` 和 `paseo ls` 隐藏 Cursor Auto 模型的问题 ([#11693](https://github.com/getpaseo/paseo/pull/11693))
- 修复 `paseo ls --label` 使用格式错误的标签时列出所有 Agent 的问题 ([#11707](https://github.com/getpaseo/paseo/pull/11707)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `paseo terminal capture` 和 `paseo terminal send-keys` 忽略 `--json` 的问题 ([#11710](https://github.com/getpaseo/paseo/pull/11710)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `paseo terminal create --workspace` 对排在前十个之后的工作区失败的问题 ([#11799](https://github.com/getpaseo/paseo/pull/11799)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `paseo schedule update --model` 必须重复指定 Provider 才能成功的问题 ([#11796](https://github.com/getpaseo/paseo/pull/11796)，贡献者：[@KiritoXDone](https://github.com/KiritoXDone))
- 修复 `paseo workspace ls` 将密码错误报告为 daemon 已停止的问题 ([#11676](https://github.com/getpaseo/paseo/pull/11676)，贡献者：[@chirag127](https://github.com/chirag127))
- 修复 `paseo daemon status` 遗漏未确认的终端清理的问题 ([#11658](https://github.com/getpaseo/paseo/pull/11658)，贡献者：[@chirag127](https://github.com/chirag127))
- 修复 CLI 归档、分离和重新加载时为匹配完整 Agent ID 而扫描全部 Agent 历史记录的问题 ([#11617](https://github.com/getpaseo/paseo/pull/11617)，贡献者：[@maci0](https://github.com/maci0))

## 0.18.2 - 2026-11-30

- **重新设计的模型选择器**：桌面端采用支持跨 Provider 搜索的双栏视图，手机端合并为带思考强度滑块的单层抽屉，并支持在设置中按 Provider 筛选常用模型。([#11186](https://github.com/getpaseo/paseo/pull/11186), [#11280](https://github.com/getpaseo/paseo/pull/11280), [#11295](https://github.com/getpaseo/paseo/pull/11295), [#11371](https://github.com/getpaseo/paseo/pull/11371), [#11313](https://github.com/getpaseo/paseo/pull/11313))
- **文件操作与筛选**：支持按名称筛选文件树，并直接从对话文件链接、文件标签页和侧边栏文件树中定位文件、使用默认应用打开、下载或复制路径。([#11073](https://github.com/getpaseo/paseo/pull/11073), [#11299](https://github.com/getpaseo/paseo/pull/11299), [#11320](https://github.com/getpaseo/paseo/pull/11320)，贡献者：[@YASICJUNWOO](https://github.com/YASICJUNWOO), [@apple-ouyang](https://github.com/apple-ouyang), [@iqshen](https://github.com/iqshen), [@Ctrl-Creeper](https://github.com/Ctrl-Creeper), [@softyoda](https://github.com/softyoda))
- **全新蝴蝶应用图标**：桌面端和移动端现已统一使用新版蝴蝶图标，并在 macOS 程序坞中具备正确的图标尺寸与系统光影。([#11091](https://github.com/getpaseo/paseo/pull/11091))
- **实时用量更新**：Claude 和 Codex 的用量摘要现在会在轮次结束时实时更新，不再需要等待五分钟轮询。([#11170](https://github.com/getpaseo/paseo/pull/11170)，贡献者：[@Zayooo00](https://github.com/Zayooo00))
- **更快的 CLI 启动速度**：Paseo CLI 仅按需加载所执行的命令，启动速度提升 7 至 22 倍。([#11155](https://github.com/getpaseo/paseo/pull/11155), [#11193](https://github.com/getpaseo/paseo/pull/11193), [#11363](https://github.com/getpaseo/paseo/pull/11363))
- **原生 ACP 提问卡片**：Antigravity 等插件 ACP Provider 遇到交互式表单提问时，现在会暂停并显示 Paseo 原生提问卡片，而不再输出编号列表。([#11135](https://github.com/getpaseo/paseo/pull/11135)，贡献者：[@djbclark](https://github.com/djbclark), [@krazyjakee](https://github.com/krazyjakee))
- **OMP 后台任务**：OMP Agent 现在会在 Composer 上方列出正在运行的后台任务，并支持直接停止而不中断 Agent。([#11270](https://github.com/getpaseo/paseo/pull/11270)，贡献者：[@mcowger](https://github.com/mcowger))
- **插件 HTTP 隧道**：插件现在可以通过隧道 Provider 将本地 HTTP 服务暴露为公网 HTTPS 地址，内置支持 `cloudflared` 和 Tailscale Funnel。([#11036](https://github.com/getpaseo/paseo/pull/11036))

### 新增

- 为 `paseo schedule ls` 新增 `--all` 选项以列出指向现有 Agent 的定时任务，并在表格输出中提示已隐藏的定时任务 ([#11243](https://github.com/getpaseo/paseo/pull/11243)，贡献者：[@suniceman](https://github.com/suniceman))
- 为非 Agent 发送方新增 `activeTurnBehavior: "queue"` 支持，使插件和界面操作可将提示词排队到当前运行轮次之后 ([#11169](https://github.com/getpaseo/paseo/pull/11169))

### 改进

- 移除了内存中重复保留的已缓存对话记录副本，降低了应用内存占用 ([#11322](https://github.com/getpaseo/paseo/pull/11322))
- 延长原生启动画面直到恢复的工作区渲染到屏幕上，避免移动端冷启动时闪烁空白帧或加载指示器 ([#11348](https://github.com/getpaseo/paseo/pull/11348))
- 为消息 Composer 新增中性色调的聚焦边框 ([#11097](https://github.com/getpaseo/paseo/pull/11097), [#11272](https://github.com/getpaseo/paseo/pull/11272)，贡献者：[@Zayooo00](https://github.com/Zayooo00))
- 改进协议解析，忽略未知的新字段并跳过无法识别的列表项，不再丢弃整条消息 ([#11284](https://github.com/getpaseo/paseo/pull/11284))
- 在加载工作区配置前先进行过滤，提升包含大量工作区主机上的工作区查询速度 ([#11266](https://github.com/getpaseo/paseo/pull/11266))

### 变更

- 无人值守的 Hub Agent 及其子 Agent 遇到意外权限请求时，改为自动拒绝而不再阻塞直至超时 ([#11179](https://github.com/getpaseo/paseo/pull/11179))
- 仍有待处理任务的委托 Agent 轮次结束通知，改为显示为紧凑的工具调用行，而不再显示为对等消息气泡 ([#11175](https://github.com/getpaseo/paseo/pull/11175))

### 修复

- 修复 iOS 软键盘弹出时 Composer 按钮忽略点击，以及在展开的宽屏设备上模型选择器被键盘遮挡的问题 ([#11276](https://github.com/getpaseo/paseo/pull/11276))
- 修复在移动端 Composer 中点击全屏或退出全屏时收起键盘并闪烁错位帧的问题 ([#11326](https://github.com/getpaseo/paseo/pull/11326))
- 修复手机照片和大量 Android 图片批次发送失败的问题，改为以分块文件上传图片并将 HEIC 照片降采样为 JPEG ([#11137](https://github.com/getpaseo/paseo/pull/11137), [#9328](https://github.com/getpaseo/paseo/pull/9328), [#11281](https://github.com/getpaseo/paseo/pull/11281)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复 Android 系统开启粗体文字设置后应用内末尾字符和标签被截断的问题 ([#11162](https://github.com/getpaseo/paseo/pull/11162)，贡献者：[@JustinJoshi](https://github.com/JustinJoshi))
- 修复 Android 的 Provider 设置中已发现的模型列表无法滚动的问题 ([#11350](https://github.com/getpaseo/paseo/pull/11350)，贡献者：[@ilteoood](https://github.com/ilteoood))
- 修复移动端仍为当前正在查看的对话发送推送通知的问题，将原生触摸与输入计入在线活跃状态 ([#8070](https://github.com/getpaseo/paseo/pull/8070)，贡献者：[@truelecter](https://github.com/truelecter))
- 修复 iOS 和 Android 上打开 SVG 文件预览显示空白的问题 ([#9094](https://github.com/getpaseo/paseo/pull/9094))
- 修复在包含大量工作区的主机上重连时导致移动端卡顿和 60 秒请求超时的问题 ([#11145](https://github.com/getpaseo/paseo/pull/11145)，贡献者：[@TheUnlimited64](https://github.com/TheUnlimited64))
- 修复由 Agent 控制的桌面端浏览器标签页抢占对话 Composer 键盘焦点的问题 ([#11158](https://github.com/getpaseo/paseo/pull/11158)，贡献者：[@puchkoff](https://github.com/puchkoff))
- 修复在网页端和桌面端切换到其他会话后图片灯箱仍卡在屏幕上的问题 ([#11358](https://github.com/getpaseo/paseo/pull/11358)，贡献者：[@matchy233](https://github.com/matchy233))
- 修复桌面端和网页端长对话在滚动重新测量时触发 React 错误 #185 崩溃的问题 ([#11138](https://github.com/getpaseo/paseo/pull/11138)，贡献者：[@kogekiplay](https://github.com/kogekiplay))
- 修复时间线插件跨消息复用输出 ID 时，滚动较早历史记录导致桌面端崩溃的问题 ([#8498](https://github.com/getpaseo/paseo/pull/8498)，贡献者：[@kevinle128](https://github.com/kevinle128), [@ykurilov](https://github.com/ykurilov))
- 修复在变更视图中开启长行换行时桌面端卡死的问题 ([#11113](https://github.com/getpaseo/paseo/pull/11113))
- 修复流式输出代码块在闭合围栏尚未完整到达时高度增加一行又缩回的问题 ([#7006](https://github.com/getpaseo/paseo/pull/7006)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复在 Agent 流式回复过程中发送引导消息将回复截成两半的问题 ([#5267](https://github.com/getpaseo/paseo/pull/5267))
- 修复另一个已保存主机离线或仍在连接时，定时任务页面一直停留在加载状态的问题 ([#11361](https://github.com/getpaseo/paseo/pull/11361)，贡献者：[@agenore](https://github.com/agenore))
- 修复在另一台主机上启动新会话时提交上次记住但该主机不可用的模型，而未自动选择可用模型的问题 ([#9052](https://github.com/getpaseo/paseo/pull/9052)，贡献者：[@mcowger](https://github.com/mcowger))
- 修复 Agent 的思考强度不在其模型选项列表中时，Composer 显示错误思考强度的问题 ([#10937](https://github.com/getpaseo/paseo/pull/10937)，贡献者：[@ortschun](https://github.com/ortschun))
- 修复对话中未展开的 Windows 环境变量路径（如 `%TEMP%\file.md`）被渲染为失效链接的问题 ([#11228](https://github.com/getpaseo/paseo/pull/11228)，贡献者：[@suniceman](https://github.com/suniceman))
- 修复 macOS 上“在 Antigravity 中打开”启动 `agy` CLI 而不是 Antigravity IDE 的问题 ([#10893](https://github.com/getpaseo/paseo/pull/10893)，贡献者：[@wangfh5](https://github.com/wangfh5))
- 修复打开内置插件设置页面时显示“未安装或未列出”错误的问题 ([#11308](https://github.com/getpaseo/paseo/pull/11308))
- 修复插件 Markdown 界面中的本地主机图片无法内联渲染的问题 ([#11171](https://github.com/getpaseo/paseo/pull/11171))
- 修复重新加载应用后插件视图中 Agent 元数据消失的问题 ([#11265](https://github.com/getpaseo/paseo/pull/11265))
- 修复 Android 终端输入重复字符、丢失退格键、破坏韩语/拼音/Gboard 候选词以及误处理实体回车键的问题 ([#11146](https://github.com/getpaseo/paseo/pull/11146), [#11318](https://github.com/getpaseo/paseo/pull/11318)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang), [@lennartschoch](https://github.com/lennartschoch), [@jasonmarkperez](https://github.com/jasonmarkperez))
- 修复浅色模式终端向终端程序报告深色配色的问题，并新增实时浅色/深色主题切换通知 ([#11163](https://github.com/getpaseo/paseo/pull/11163), [#11312](https://github.com/getpaseo/paseo/pull/11312)，贡献者：[@gstamp](https://github.com/gstamp))
- 修复网页端和桌面端终端在 DOM 渲染器下使用界面字体而不是已配置代码字体的问题 ([#11099](https://github.com/getpaseo/paseo/pull/11099)，贡献者：[@sh0nuff](https://github.com/sh0nuff))
- 修复在负载较高的 Windows 机器上 ConPTY 启动超过五秒时终端立即退出的问题 ([#11238](https://github.com/getpaseo/paseo/pull/11238))
- 修复在 Windows 上关闭终端或停止 daemon 时终端内程序仍在后台运行的问题 ([#11147](https://github.com/getpaseo/paseo/pull/11147))
- 修复 Cursor 使用情况在 macOS 钥匙串、加密桌面存储和 Windows 上返回 HTTP 401 或缺失卡片的问题 ([#11148](https://github.com/getpaseo/paseo/pull/11148)，贡献者：[@jasonhnd](https://github.com/jasonhnd), [@KronixDev](https://github.com/KronixDev), [@kiawin](https://github.com/kiawin), [@ChicorSun](https://github.com/ChicorSun), [@kbitz](https://github.com/kbitz))
- 修复 OpenCode v2 Agent 在对话用量指示器中不显示套餐用量窗口，以及 Codex 使用情况读取过期 OpenCode v1 登录态的问题 ([#11153](https://github.com/getpaseo/paseo/pull/11153)，贡献者：[@Wu-Jiayang](https://github.com/Wu-Jiayang))
- 修复使用情况遗漏配置了独立凭据目录的自定义 Claude 和 Codex Provider 的问题 ([#11149](https://github.com/getpaseo/paseo/pull/11149)，贡献者：[@QichangZheng](https://github.com/QichangZheng))
- 修复使用包装命令或环境变量令牌的 Claude 和 Codex 在使用情况中显示不匹配的本地账号的问题 ([#11154](https://github.com/getpaseo/paseo/pull/11154))
- 修复 Claude 进度更新被隐藏在折叠的思考行内，以及多块消息重复显示最后一块的问题 ([#11160](https://github.com/getpaseo/paseo/pull/11160)，贡献者：[@ThePharmer](https://github.com/ThePharmer))
- 修复并发恢复或提前取消时泄漏孤立 Claude CLI 子进程的问题，并限制无头元数据生成的并发 ([#11143](https://github.com/getpaseo/paseo/pull/11143)，贡献者：[@desmond-rai](https://github.com/desmond-rai), [@nickmaglowsch](https://github.com/nickmaglowsch))
- 修复空闲 Claude Agent 进程以退出码 0 正常退出时被标记为失败的问题 ([#11273](https://github.com/getpaseo/paseo/pull/11273)，贡献者：[@lucamzanon](https://github.com/lucamzanon))
- 修复重建对话历史时 Claude Advisor 工具调用一直停留在未完成状态的问题 ([#11202](https://github.com/getpaseo/paseo/pull/11202)，贡献者：[@LucasValeQueiroz](https://github.com/LucasValeQueiroz), [@SirisZheng](https://github.com/SirisZheng))
- 修复更新后的插件系统提示词指令未能送达已恢复的 Claude 会话的问题 ([#10917](https://github.com/getpaseo/paseo/pull/10917)，贡献者：[@Tomblarom](https://github.com/Tomblarom))
- 修复 Paseo 注入 MCP 服务器时 Codex 别名的 `-c mcp_servers.*` 覆盖配置丢失的问题 ([#11142](https://github.com/getpaseo/paseo/pull/11142))
- 修复 OpenCode v2 模型缺少 Default 思考选项、无法恢复模型默认行为的问题 ([#11184](https://github.com/getpaseo/paseo/pull/11184)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复 Pi 和 OMP 实时流式输出时思考块和回复块顺序错乱分割的问题 ([#11159](https://github.com/getpaseo/paseo/pull/11159))
- 修复包含未关联标题或模型变更元数据的 Pi 对话历史打开为空的问题 ([#11379](https://github.com/getpaseo/paseo/pull/11379))
- 修复在轮次进行中发送 Pi 扩展斜杠命令会中止当前回复的问题 ([#11341](https://github.com/getpaseo/paseo/pull/11341)，贡献者：[@tridao](https://github.com/tridao))
- 修复被拒绝的 Pi 历史读取或回退扩展提示导致 daemon 工作进程崩溃的问题 ([#11329](https://github.com/getpaseo/paseo/pull/11329)，贡献者：[@thomasvan](https://github.com/thomasvan))
- 修复已完成的 Pi Tintinweb 后台子 Agent 仍一直显示为运行中的问题 ([#11168](https://github.com/getpaseo/paseo/pull/11168)，贡献者：[@amcfague](https://github.com/amcfague))
- 修复后台 OMP 目录刷新触发被取消的启动模型请求的问题 ([#11129](https://github.com/getpaseo/paseo/pull/11129)，贡献者：[@mcowger](https://github.com/mcowger))
- 修复 OMP 轮次在持续流式输出或等待提问卡片超过十分钟后超时失败的问题 ([#11079](https://github.com/getpaseo/paseo/pull/11079)，贡献者：[@LiebeLee](https://github.com/LiebeLee))
- 修复 Antigravity 延迟轮次在发出中间回复后，最后一个后台工具完成时提前结束轮次的问题 ([#10924](https://github.com/getpaseo/paseo/pull/10924)，贡献者：[@Juns-g](https://github.com/Juns-g))
- 修复停止无响应的 ACP Agent 后，后续提示词一直卡在活跃前台轮次之后的问题 ([#11152](https://github.com/getpaseo/paseo/pull/11152))
- 修复恢复的 Muse 会话丢失 daemon 和插件系统指令的问题 ([#10915](https://github.com/getpaseo/paseo/pull/10915)，贡献者：[@Tomblarom](https://github.com/Tomblarom))
- 修复监听 Unix 套接字、命名管道、非回环地址或处于 HTTP 代理后的 daemon 丢失内置 Paseo MCP 工具注入和终端活动上报的问题 ([#11144](https://github.com/getpaseo/paseo/pull/11144))
- 修复重复重启 daemon 在临时目录中不断复制 Provider 图片附件的问题 ([#7895](https://github.com/getpaseo/paseo/pull/7895)，贡献者：[@cleiter](https://github.com/cleiter))
- 修复并发重载同一个 Agent 时返回“Unknown agent”错误的问题 ([#8369](https://github.com/getpaseo/paseo/pull/8369)，贡献者：[@tieo](https://github.com/tieo))
- 修复 `paseo agent logs --tail` 在超长对话历史上超时的问题 ([#10723](https://github.com/getpaseo/paseo/pull/10723)，贡献者：[@minamorl](https://github.com/minamorl))
- 修复 `paseo agent logs` 在 daemon 请求超时后挂起不退出的问题 ([#11360](https://github.com/getpaseo/paseo/pull/11360))
- 修复 `paseo permit ls` 遗漏后台 Agent 以及前 200 个之后 Agent 的待处理权限的问题 ([#10655](https://github.com/getpaseo/paseo/pull/10655)，贡献者：[@NightMachinery](https://github.com/NightMachinery))
- 修复 `paseo --host host:port` 遇到 HTTP 400 时只提示检查凭据而未建议对 TLS 端点使用 `wss://` 的问题 ([#11383](https://github.com/getpaseo/paseo/pull/11383))

### 插件

- 为 Paseo MCP 和 `PluginWorkspaceSnapshot` 新增 `update_workspace` 和工作区 `metadata` 支持 ([#11166](https://github.com/getpaseo/paseo/pull/11166))
- 修复依赖的类型声明导入 Node 环境类型时服务端插件编译失败的问题 ([#8618](https://github.com/getpaseo/paseo/pull/8618)，贡献者：[@nkwib](https://github.com/nkwib))

## 0.18.1 - 2026-11-27

- **主机元数据指令**：设置一次主机级指令，即可统一控制自动生成的工作区标题、分支名、提交信息和 PR 的语言、语气与格式。([#11064](https://github.com/getpaseo/paseo/pull/11064))
- **企业消费用量**：使用情况现已显示 Claude 额外消费用量以及 Codex 个人消费限额和重置时间。([#8976](https://github.com/getpaseo/paseo/pull/8976)，贡献者：[@mcowger](https://github.com/mcowger), [@JasprW](https://github.com/JasprW))

### 修复

- 修复 Android 在 Doze 休眠模式下 Agent 推送通知延迟数分钟送达的问题 ([#8501](https://github.com/getpaseo/paseo/pull/8501)，贡献者：[@truelecter](https://github.com/truelecter))
- 修复在命令中心输入时结果顺序在单词输入中途跳动的问题 ([#11085](https://github.com/getpaseo/paseo/pull/11085))
- 修复关闭网页浮层后 Composer 的斜杠与 `@` 自动补全失效，以及提交提示词时自动补全弹出的问题 ([#11041](https://github.com/getpaseo/paseo/pull/11041))
- 修复在“新建工作区”中首次打开“起始 ref”浮层时高度跳动和行位偏移的问题 ([#11042](https://github.com/getpaseo/paseo/pull/11042))
- 修复宽屏布局下 iOS 主屏幕网页应用的状态栏遮挡专注模式标签栏、覆盖侧边栏和 Mermaid 全屏查看器的问题 ([#9970](https://github.com/getpaseo/paseo/pull/9970)，贡献者：[@mywaffles](https://github.com/mywaffles))
- 修复将工作区标记为已读时未清除已完成终端提醒的问题 ([#11040](https://github.com/getpaseo/paseo/pull/11040))
- 修复 GitLab 合并请求的流水线运行在 fork 项目中时，检查状态和流水线详情返回 404 的问题 ([#11074](https://github.com/getpaseo/paseo/pull/11074))
- 修复 Pi 运行其自行启动的轮次时发送的消息直接失败而不是排队的问题 ([#11077](https://github.com/getpaseo/paseo/pull/11077))
- 修复 OpenCode v2 已丢弃工具审批请求后，审批卡片仍一直卡住的问题 ([#11061](https://github.com/getpaseo/paseo/pull/11061)，贡献者：[@rhettjay](https://github.com/rhettjay))
- 修复共享服务器上运行其他会话时，空闲清理不会卸载闲置 OpenCode v2 对话的问题 ([#11039](https://github.com/getpaseo/paseo/pull/11039))
- 修复空闲 ACP Agent 的进程意外退出后永久失败，而不是在下一条消息时重新打开会话的问题 ([#11047](https://github.com/getpaseo/paseo/pull/11047))
- 修复使用全局 `kimi.ai` 账号登录时 Kimi 用量加载失败或显示登录已过期的问题 ([#8505](https://github.com/getpaseo/paseo/pull/8505)，贡献者：[@benthecarman](https://github.com/benthecarman))
- 修复通过 `Z_AI_API_KEY` 或凭据文件登录 GLM Agent 时缺少 Z.ai 使用情况卡片的问题 ([#8376](https://github.com/getpaseo/paseo/pull/8376)，贡献者：[@Peanut-HZM](https://github.com/Peanut-HZM))

### 插件

- 为时间线插件在 `item.metadata.intent` 中新增 OMP 工具调用意图 ([#10727](https://github.com/getpaseo/paseo/pull/10727)，贡献者：[@mcowger](https://github.com/mcowger))

## 0.18.0 - 2026-11-27

- **远程工作区浏览器代理**：远程工作区中的桌面端浏览器标签页现在会通过该工作区的 daemon 转发流量，远程 `localhost` 服务可以直接在 Paseo 中打开。([#10944](https://github.com/getpaseo/paseo/pull/10944)，贡献者：[@airon-assustadus](https://github.com/airon-assustadus))
- **按设备配置通知偏好**：每台设备都可以分别选择哪些 Agent、终端和插件事件发送通知，插件现在也可以发送通知并处理点击。([#10888](https://github.com/getpaseo/paseo/pull/10888))
- **智能体配置文件系统提示词**：在智能体配置文件中保存可选的系统提示词，以便在通过该配置启动新 Agent 时应用。([#10996](https://github.com/getpaseo/paseo/pull/10996))
- **更多语法高亮语言**：语法高亮现已支持 diff 和 patch 文件，以及 Ruby、Kotlin、TOML、SQL、Lua、Protobuf、PowerShell、Groovy、Gradle、Scala、CMake、Properties、INI、R、Perl 和 LaTeX。([#11026](https://github.com/getpaseo/paseo/pull/11026)，贡献者：[@hmalaspina](https://github.com/hmalaspina), [@kukicola](https://github.com/kukicola), [@MaximeConan](https://github.com/MaximeConan), [@singleton11](https://github.com/singleton11), [@chandlerok](https://github.com/chandlerok))

### 变更

- ACP Provider 现在会在 daemon 重启间将已发现的模型目录缓存到磁盘，不再在后台轮询，同时清理了多余的 Antigravity ACP 参数和元数据。需要 [Antigravity CLI 1.5.1 或更高版本](https://paseo.sh/zh-CN/docs/supported-providers/antigravity) ([#10992](https://github.com/getpaseo/paseo/pull/10992))

### 修复

- 修复已启用的客户端插件导入 `react-native` 时，Paseo iOS 在连接后不久崩溃的问题 ([#11011](https://github.com/getpaseo/paseo/pull/11011))
- 修复流事件丢失或对话历史较大时，OpenCode v2 Agent 在点击停止后仍停留在运行中的问题 ([#10955](https://github.com/getpaseo/paseo/pull/10955))
- 修复在 Pi Agent 运行其自行启动的轮次时发送引导消息会中止该轮次而不是引导它的问题 ([#10977](https://github.com/getpaseo/paseo/pull/10977)，贡献者：[@viiqswim](https://github.com/viiqswim))
- 修复在 fork 克隆中根据 PR 创建工作区时，检出到 fork 中同编号 PR 的问题 ([#10987](https://github.com/getpaseo/paseo/pull/10987))
- 修复向 Composer 拖放图片或文件后输入框未获得焦点的问题 ([#11022](https://github.com/getpaseo/paseo/pull/11022))

## 0.17.6 - 2026-11-27

### 改进

- 将设置重组为设备和主机两个范围，并合并了内容较少的页面 ([#10933](https://github.com/getpaseo/paseo/pull/10933))
- 为模型选择器中的模型、Provider 和配置文件新增方向键导航 ([#10929](https://github.com/getpaseo/paseo/pull/10929), [#10962](https://github.com/getpaseo/paseo/pull/10962))
- 在主机设置和初始设置中新增就地刷新 Tailscale 可用性的按钮 ([#10903](https://github.com/getpaseo/paseo/pull/10903))

### 变更

- 移除了在后台运行 `agy -p /usage` 的 Antigravity 用量数据源 ([#10953](https://github.com/getpaseo/paseo/pull/10953)，贡献者：[@luoph](https://github.com/luoph))

### 修复

- 修复对话中出现代码块或引用时 Paseo Android 在三星设备上崩溃的问题 ([#10964](https://github.com/getpaseo/paseo/pull/10964))
- 修复在 Android 上使用鼠标点击无法选择模型选择器行的问题 ([#10972](https://github.com/getpaseo/paseo/pull/10972))
- 修复 macOS 桌面端因 Dock 进度条更新在启动时卡死的问题 ([#10939](https://github.com/getpaseo/paseo/pull/10939))
- 修复 Linux AppImage 将其运行时环境变量泄漏到 Shell 和子进程的问题 ([#10920](https://github.com/getpaseo/paseo/pull/10920))
- 修复 Linux 上后台 Git fetch 启动孤立 D-Bus 进程并在认证失败后循环重试的问题 ([#10921](https://github.com/getpaseo/paseo/pull/10921))
- 修复恢复已归档工作区和 Agent 时的界面闪烁问题，并新增恢复中状态提示 ([#10928](https://github.com/getpaseo/paseo/pull/10928))
- 修复 worktree 所有权超出已配置 worktrees 根目录的问题 ([#10878](https://github.com/getpaseo/paseo/pull/10878))
- 修复另一个标签页淘汰目录缓存后，新打开的网页标签页丢失 project 的问题 ([#10942](https://github.com/getpaseo/paseo/pull/10942))
- 修复 rewind epoch 变更时时间线丢失行的问题 ([#8794](https://github.com/getpaseo/paseo/pull/8794)，贡献者：[@LiebeLee](https://github.com/LiebeLee))

## 0.17.5 - 2026-11-26

- **批量归档工作区**：在侧边栏按住 Cmd/Ctrl 点击工作区即可多选，一步归档。([#10798](https://github.com/getpaseo/paseo/pull/10798), [#10821](https://github.com/getpaseo/paseo/pull/10821))
- **复制引用草稿**：一键复制回复中的引用内容，不带 `>` 标记。([#10608](https://github.com/getpaseo/paseo/pull/10608)，贡献者：[@pedrovieira](https://github.com/pedrovieira), [@dinhphieu](https://github.com/dinhphieu))
- **重新设计的智能体配置文件页面**：智能体配置文件现在有专属的设置页面，模型选择器一键即可保存新的配置文件。([#10789](https://github.com/getpaseo/paseo/pull/10789), [#10824](https://github.com/getpaseo/paseo/pull/10824))
- **重新设计的添加 project**：“添加 project”直接打开文件夹搜索，克隆和新建文件夹只需切换一个标签页。([#10767](https://github.com/getpaseo/paseo/pull/10767))
- **选择桌面端的更新方式**：桌面端可以自动下载更新、仅通知你，或完全不检查。([#10785](https://github.com/getpaseo/paseo/pull/10785))
- **全面支持 Tailscale**：在主机设置或初始设置中为主机开启 Tailscale，无需编辑配置。([#10801](https://github.com/getpaseo/paseo/pull/10801))

### 新增

- 在主机选择器中新增主机图标、连接类型和延迟 ([#10702](https://github.com/getpaseo/paseo/pull/10702)，贡献者：[@artile](https://github.com/artile))
- 在模型选择器搜索和命令中心中新增智能体配置文件 ([#10774](https://github.com/getpaseo/paseo/pull/10774))
- 为 `paseo schedule create`、`paseo schedule update` 和定时任务 MCP 工具新增“完成后归档”选项 ([#8479](https://github.com/getpaseo/paseo/pull/8479)，贡献者：[@ArnoldHueteG](https://github.com/ArnoldHueteG))
- 将 Factory Droid 的目录条目更新到 Droid 1.20.0，新增其较新的模型 ([#10779](https://github.com/getpaseo/paseo/pull/10779)，贡献者：[@dsingal0](https://github.com/dsingal0))

### 变更

- 桌面端稳定版的自动更新改为最多每 6 小时检查一次，每次更新后等待 24 小时 ([#10882](https://github.com/getpaseo/paseo/pull/10882), [#10901](https://github.com/getpaseo/paseo/pull/10901))

### 修复

- 修复 Agent 将自己创建的子 Agent 从标签页和子 Agent 列表中隐藏的问题 ([#10887](https://github.com/getpaseo/paseo/pull/10887))
- 修复 Claude 子 Agent 等待后台任务时，父 Agent 收到的是中间回复而不是最终回复的问题 ([#10864](https://github.com/getpaseo/paseo/pull/10864))
- 修复监视 PR 的 Agent 在轮次结束后仍显示为运行中的问题 ([#10740](https://github.com/getpaseo/paseo/pull/10740)，贡献者：[@drgould](https://github.com/drgould))
- 修复远程名称不是 `origin` 时“变更”面板不显示推送或拉取的问题 ([#10679](https://github.com/getpaseo/paseo/pull/10679))
- 修复拆分窗格或移出当前标签后，原窗格切换到错误标签的问题 ([#10716](https://github.com/getpaseo/paseo/pull/10716))
- 修复在“新建工作区”中选择 project 后，焦点停留在 project 按钮上的问题 ([#10632](https://github.com/getpaseo/paseo/pull/10632))
- 修复已归档的对话在窗口重新加载前一直占用内存的问题 ([#10866](https://github.com/getpaseo/paseo/pull/10866))
- 修复应用长时间运行后悬停卡片等浮层变慢的问题 ([#10778](https://github.com/getpaseo/paseo/pull/10778)，贡献者：[@maci0](https://github.com/maci0))
- 修复打开最后一轮包含数百次工具调用的对话时桌面端卡顿的问题 ([#8661](https://github.com/getpaseo/paseo/pull/8661)，贡献者：[@luoph](https://github.com/luoph))
- 修复在慢速网络上加载大型时间线时直接连接断开的问题 ([#10651](https://github.com/getpaseo/paseo/pull/10651)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复大型 Git 工作区在文件监视器扫描时阻塞 daemon 的问题 ([#10788](https://github.com/getpaseo/paseo/pull/10788), [#10602](https://github.com/getpaseo/paseo/pull/10602))
- 修复一个仓库中的 Git 变更导致所有检出重新扫描的问题 ([#10863](https://github.com/getpaseo/paseo/pull/10863)，贡献者：[@viiqswim](https://github.com/viiqswim))
- 修复待回答问题高于屏幕时 iOS 对话一直空白的问题 ([#10759](https://github.com/getpaseo/paseo/pull/10759))
- 修复 Android 上在对话中长按选择文本后放大镜卡在屏幕上的问题 ([#10844](https://github.com/getpaseo/paseo/pull/10844))
- 修复移动端弹窗底部栏在键盘收起时落到系统栏后面的问题 ([#10827](https://github.com/getpaseo/paseo/pull/10827))
- 修复 macOS 上侧边栏切换按钮遮挡插件页面标题的问题 ([#10773](https://github.com/getpaseo/paseo/pull/10773))
- 修复 Windows 上盘符前带斜杠的文件链接无法打开的问题 ([#7711](https://github.com/getpaseo/paseo/pull/7711))
- 修复导入会话在 Provider 响应慢时提前放弃并隐藏 Provider 错误的问题 ([#10516](https://github.com/getpaseo/paseo/pull/10516)，贡献者：[@chirag127](https://github.com/chirag127), [@derek-geekdive](https://github.com/derek-geekdive))
- 修复 OMP 19.1 的 `ask` 问题不显示问题卡片的问题 ([#10862](https://github.com/getpaseo/paseo/pull/10862)，贡献者：[@gtoxlili](https://github.com/gtoxlili))
- 修复共享 OpenCode 服务器运行时，带有自己 MCP 服务器的 OpenCode 2 Agent 启动失败的问题。需要 OpenCode 2.0.29 或更高版本 ([#10752](https://github.com/getpaseo/paseo/pull/10752))
- 修复已删除的 OpenCode 子 Agent 一直留在子 Agent 列表中的问题 ([#8332](https://github.com/getpaseo/paseo/pull/8332))
- 修复重新打开父 Agent 后，已停止的 Claude 后台子 Agent 显示为运行中的问题 ([#9013](https://github.com/getpaseo/paseo/pull/9013))
- 修复插件和 Paseo 的指令替换 Codex Agent 自身 `developer_instructions` 的问题 ([#10792](https://github.com/getpaseo/paseo/pull/10792))
- 修复 Go 密钥保存在 OpenCode 的 `auth.json` 中时 OpenCode Go 用量卡片消失的问题 ([#10678](https://github.com/getpaseo/paseo/pull/10678))
- 修复 Windows 上 GitHub、GitLab 和 Gitea 命令破坏多行参数并展开 `%VAR%` 文本的问题 ([#10685](https://github.com/getpaseo/paseo/pull/10685))
- 修复 `paseo hub login` 输出的链接不包含验证码的问题 ([#10751](https://github.com/getpaseo/paseo/pull/10751))
- 修复 Hub 触发器在 Antigravity 等不支持工具策略的插件 Provider 上运行失败的问题 ([#10889](https://github.com/getpaseo/paseo/pull/10889))
- 修复 Hub 会话读取 daemon 的 Provider 控件时被拒绝的问题 ([#10794](https://github.com/getpaseo/paseo/pull/10794))
- 修复模型列表刷新超时后，Hermes 等插件 ACP Provider 留下进程继续运行的问题 ([#10867](https://github.com/getpaseo/paseo/pull/10867))
- 修复插件在轮次进行中重新加载后，其 Agent 工具返回 `Tool not found` 的问题 ([#10106](https://github.com/getpaseo/paseo/pull/10106)，贡献者：[@tomgrin10](https://github.com/tomgrin10))
- 修复被时间线插件改写的回复缺少复制、分叉和轮次耗时的问题 ([#10795](https://github.com/getpaseo/paseo/pull/10795)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复空闲的插件会话每 10 秒唤醒一次 daemon 的问题 ([#9363](https://github.com/getpaseo/paseo/pull/9363)，贡献者：[@Brandon168](https://github.com/Brandon168))

### 安全

- Claude Code 2.1.326 或更高版本现在通过 stdin 接收 MCP 服务器令牌，不再放在其他本地用户可读取的进程参数中 ([#10698](https://github.com/getpaseo/paseo/pull/10698)，贡献者：[@mdbraber](https://github.com/mdbraber))
- 修复归档未批准设置的 PR worktree 时仍运行仓库 teardown 命令的问题 ([#10694](https://github.com/getpaseo/paseo/pull/10694))

### 插件

- 新增启动包装，插件可以在沙箱中运行 Agent、终端和 worktree 命令 ([#10786](https://github.com/getpaseo/paseo/pull/10786)，贡献者：[@clkao](https://github.com/clkao), [@bendavid](https://github.com/bendavid))
- 在插件的工作区快照中新增父工作区 ([#10781](https://github.com/getpaseo/paseo/pull/10781)，贡献者：[@spatenotte](https://github.com/spatenotte))
- 将内置的 `paseo-plugin` 技能更新到当前的插件 API ([#10793](https://github.com/getpaseo/paseo/pull/10793))

## 0.17.4 - 2026-11-23

### 修复

- 修复 Android 上嵌套编号列表的编号与正文重叠，以及列表中的引用与后续消息重叠的问题 ([#10499](https://github.com/getpaseo/paseo/pull/10499))
- 修复 Android 终端输入，要求键盘不将输入内容用于个性化学习 ([#10586](https://github.com/getpaseo/paseo/pull/10586))
- 修复在不区分大小写的文件系统上，目录路径大小写不一致导致对话消失的问题 ([#10555](https://github.com/getpaseo/paseo/pull/10555)，贡献者：[@yzim](https://github.com/yzim))
- 修复发给已归档 Agent 的中断和引导消息进入队列后未启动新轮次的问题 ([#10611](https://github.com/getpaseo/paseo/pull/10611)，贡献者：[@thomasvan](https://github.com/thomasvan))
- 修复 Hermes 的 Shell 工具行只显示命令摘要的问题，现在会显示完整命令 ([#10614](https://github.com/getpaseo/paseo/pull/10614))
- 修复使用 OpenCode 2 数据库中保存的登录凭据时的 Go 用量显示，涵盖 Console 登录和 API 密钥 ([#8729](https://github.com/getpaseo/paseo/pull/8729), [#10612](https://github.com/getpaseo/paseo/pull/10612))
- 修复 Paseo 工具定义变更后无法重新打开已有 OpenCode 会话的问题 ([#10533](https://github.com/getpaseo/paseo/pull/10533)，贡献者：[@Peanut-HZM](https://github.com/Peanut-HZM))
- 修复使用 MCP 协议版本 `2026-07-28` 的 Agent 缺少 Paseo 工具的问题 ([#10558](https://github.com/getpaseo/paseo/pull/10558)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复 Codex MCP 启动失败时 daemon 未记录警告的问题 ([#10566](https://github.com/getpaseo/paseo/pull/10566))
- 修复插件进程停止后 daemon 在关闭会话时退出的问题 ([#10585](https://github.com/getpaseo/paseo/pull/10585))
- 修复目录结构与裸仓库相同时 Git 命令选错仓库的问题 ([#10587](https://github.com/getpaseo/paseo/pull/10587))
- 修复在 Bedrock 和 Vertex 上无法选择 Claude Auto 权限模式的问题 ([#6904](https://github.com/getpaseo/paseo/pull/6904))
- 修复侧边栏的主机设置按钮需要点击两次才能打开设置的问题 ([#10562](https://github.com/getpaseo/paseo/pull/10562)，贡献者：[@ShalokShalom](https://github.com/ShalokShalom))
- 修复普通检出中从未推送过的新分支在“变更”面板中不显示“推送”的问题 ([#10631](https://github.com/getpaseo/paseo/pull/10631))
- 修复 Hub 在验证触发器时传入工作区目录后，daemon 使用错误模型目录的问题 ([#10582](https://github.com/getpaseo/paseo/pull/10582))

## 0.17.3 - 2026-11-22

### 修复

- 修复 iPhone 上“Workspace 标签”等弹窗忽略主体滑动、无法展开、滚动或收起的问题 ([#10525](https://github.com/getpaseo/paseo/pull/10525))
- 修复 Antigravity 将默认模型的思考级别套用到所有模型，导致无法打开 Orchestrator 对话的问题 ([#10524](https://github.com/getpaseo/paseo/pull/10524))
- 修复通过窗口历史记录返回工作区后，`/` 和 `@` 选择器在刷新前一直消失的问题 ([#8954](https://github.com/getpaseo/paseo/pull/8954)，贡献者：[@viking1201](https://github.com/viking1201))

## 0.17.2 - 2026-11-22

- **回合和会话统计**：查看 Claude、OpenCode v2、Pi、Oh My Pi 和插件 Provider 的单轮及会话耗时、token、缓存和费用指标。([#10496](https://github.com/getpaseo/paseo/pull/10496), [#10510](https://github.com/getpaseo/paseo/pull/10510))
- **自动刷新模型列表**：已启用的 Provider 每 30 分钟在后台刷新一次模型列表。([#10481](https://github.com/getpaseo/paseo/pull/10481))
- **默认显示侧边栏用量**：侧边栏用量摘要现在默认开启，未启用 Provider 的用量来源默认隐藏，来源开关移至“来源”列表。([#10491](https://github.com/getpaseo/paseo/pull/10491))
- **Agent 可引导进行中的轮次**：Agent 除了排队或中断外，现在可以引导另一个 Agent 正在运行的轮次，并在响应中收到投递指引。([#10483](https://github.com/getpaseo/paseo/pull/10483))

### 新增

- 在移动端工作区操作菜单中新增“归档工作区” ([#10507](https://github.com/getpaseo/paseo/pull/10507))
- 在 Provider 设置中新增文档链接、更完整的诊断报告，以及带内联刷新按钮的可滚动 Models 列表 ([#10487](https://github.com/getpaseo/paseo/pull/10487))

### 变更

- 移除 OpenCode v2 对话中的“This chat uses OpenCode v2.”提示行 ([#10490](https://github.com/getpaseo/paseo/pull/10490))

### 修复

- 修复在斜杠菜单中按 Tab 或 Enter 时误触发过期的 `/exit` 选项并归档 Agent 的问题 ([#10484](https://github.com/getpaseo/paseo/pull/10484)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复保存了多个主机连接时，繁忙的正常连接会断开重连的问题 ([#10395](https://github.com/getpaseo/paseo/pull/10395))
- 修复新建工作区启动失败后，修改表单再重试时出现冲突错误的问题，并统一了 Composer 错误提示 ([#10482](https://github.com/getpaseo/paseo/pull/10482))
- 修复 Antigravity 创建循环定时任务后轮次一直停留在运行状态的问题 ([#10469](https://github.com/getpaseo/paseo/pull/10469))
- 修复启动 daemon 和重载本地目录插件后遗留僵尸子进程的问题 ([#10470](https://github.com/getpaseo/paseo/pull/10470))

## 0.17.1 - 2026-11-21

- **Antigravity 审批和历史记录**：选择权限模式、回复工具审批，以及导入或重新打开会话。需要 [Antigravity CLI 1.5.0 或更高版本](https://paseo.sh/zh-CN/docs/supported-providers/antigravity)。([#10193](https://github.com/getpaseo/paseo/pull/10193))
- **使用现有 worktree**：在已有的 worktree 中启动工作区，或从分支或 PR 创建 worktree。([#10190](https://github.com/getpaseo/paseo/pull/10190))
- **在 Paseo 中更新 Provider**：查看各 Provider 的状态和已安装版本，并在应用内更新受支持的 CLI。([#9568](https://github.com/getpaseo/paseo/pull/9568), [#9661](https://github.com/getpaseo/paseo/pull/9661))
- **Provider 配额预测**：“使用情况”页面会显示配额按当前使用速度将在重置前何时用完。([#10289](https://github.com/getpaseo/paseo/pull/10289), [#10385](https://github.com/getpaseo/paseo/pull/10385))
- **监视 PR 和 MR**：让 Agent 监视 PR 或 MR 的检查、审查和评论更新。([#10148](https://github.com/getpaseo/paseo/pull/10148), [#10279](https://github.com/getpaseo/paseo/pull/10279), [#10280](https://github.com/getpaseo/paseo/pull/10280))
- **在后台任务中查看 heartbeat**：在 Agent 的后台任务旁查看和停止 heartbeat。([#10097](https://github.com/getpaseo/paseo/pull/10097), [#10216](https://github.com/getpaseo/paseo/pull/10216))
- **Agent 消息排队等待**：默认情况下，其他 Agent 的消息会等当前轮次结束后再送达。([#9757](https://github.com/getpaseo/paseo/pull/9757), [#10404](https://github.com/getpaseo/paseo/pull/10404))
- **更多 goose 模型**：从 goose 中已配置的所有 Provider 选择模型。([#9719](https://github.com/getpaseo/paseo/pull/9719)，贡献者：[@i386](https://github.com/i386))
- **插件 Agent 指令**：插件可以向 Agent 添加自己的指令。([#9781](https://github.com/getpaseo/paseo/pull/9781))

### 新增

- 在“使用情况”页面和 `paseo usage` 中新增 OpenRouter 余额和 API 密钥支出 ([#10269](https://github.com/getpaseo/paseo/pull/10269))
- 在“使用情况”页面新增 Antigravity 账号配额 ([#10232](https://github.com/getpaseo/paseo/pull/10232)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 在 `/` 建议中新增 Antigravity 技能 ([#10383](https://github.com/getpaseo/paseo/pull/10383))
- 为 Antigravity 新增内置编排技能 ([#10273](https://github.com/getpaseo/paseo/pull/10273))
- 新增 Cmd/Ctrl+/ 和 Cmd/Ctrl+Shift+/ 快捷键，用于打开模型选择器和切换思考级别 ([#10147](https://github.com/getpaseo/paseo/pull/10147))
- 新增在发送第一条消息前通过命令中心搜索 Agent 设置 ([#10182](https://github.com/getpaseo/paseo/pull/10182)，贡献者：[@cleiter](https://github.com/cleiter))
- 新增在命令中心回退最近轮次的操作 ([#10144](https://github.com/getpaseo/paseo/pull/10144))
- 新增 Claude 的独立 Ultracode 开关 ([#10150](https://github.com/getpaseo/paseo/pull/10150)，贡献者：[@fivetaku](https://github.com/fivetaku))
- 新增 Codex Flex 速度选项 ([#9809](https://github.com/getpaseo/paseo/pull/9809)，贡献者：[@qjqqyy](https://github.com/qjqqyy))
- 新增 shell 脚本和 Dockerfile 的语法高亮 ([#10178](https://github.com/getpaseo/paseo/pull/10178))
- 为 Hub 会话新增列出已连接 daemon 项目的能力 ([#10392](https://github.com/getpaseo/paseo/pull/10392))
- 新增 `paseo ls --json` 输出的标签和工作区 ID ([#10076](https://github.com/getpaseo/paseo/pull/10076))

### 变更

- 将内容宽度改为默认、宽版和全宽预设，并同时调整已打开对话和 Markdown 预览的宽度 ([#10231](https://github.com/getpaseo/paseo/pull/10231))
- Antigravity 工具卡片现在显示 shell 命令、输出和文件 diff ([#10379](https://github.com/getpaseo/paseo/pull/10379))
- 从 GitHub 克隆时，优先显示匹配的私有仓库 ([#10264](https://github.com/getpaseo/paseo/pull/10264))
- “使用情况”页面中健康的配额进度条改为绿色 ([#10397](https://github.com/getpaseo/paseo/pull/10397))
- worktree 清理命令超时时保留 worktree ([#9852](https://github.com/getpaseo/paseo/pull/9852)，贡献者：[@ragokan](https://github.com/ragokan))
- 手机端工作区导航更快响应点击 ([#9887](https://github.com/getpaseo/paseo/pull/9887))
- 短暂重连且文件未更改时，工作区 Git 状态不再重新加载 ([#10142](https://github.com/getpaseo/paseo/pull/10142)，贡献者：[@VladimirGVP](https://github.com/VladimirGVP))
- 连接多个 Desktop 时，`browser_new_tab` 会让 Agent 选择打开标签页的 Desktop ([#10189](https://github.com/getpaseo/paseo/pull/10189))

### 修复

- 修复在线主机的工作区不显示的问题 ([#10318](https://github.com/getpaseo/paseo/pull/10318))
- 修复重新连接后多个已打开的对话同时刷新时，历史记录加载超时的问题 ([#10368](https://github.com/getpaseo/paseo/pull/10368))
- 修复 daemon 繁忙时，重新打开较长的 Claude 对话速度慢的问题 ([#10369](https://github.com/getpaseo/paseo/pull/10369))
- 修复当前回复中的图片等待另一个对话的历史图片加载的问题 ([#10371](https://github.com/getpaseo/paseo/pull/10371))
- 修复用 Ctrl+C 停止前台 daemon 后 Agent 恢复失败的问题 ([#10381](https://github.com/getpaseo/paseo/pull/10381))
- 修复 daemon 重启后较长的 Antigravity 对话丢失末尾历史记录的问题 ([#10428](https://github.com/getpaseo/paseo/pull/10428))
- 修复 Antigravity 后台命令仍在运行时轮次就已结束的问题 ([#10310](https://github.com/getpaseo/paseo/pull/10310))
- 修复保存自定义模型后“添加模型”弹窗一直保持打开的问题 ([#10432](https://github.com/getpaseo/paseo/pull/10432))
- 修复 Provider 返回重复命令名称时，斜杠建议列表出错的问题 ([#10275](https://github.com/getpaseo/paseo/pull/10275))
- 修复恢复的 Codex 会话的配置和 MCP 服务器仍沿用旧工作目录的问题 ([#10390](https://github.com/getpaseo/paseo/pull/10390)，贡献者：[@tabulius-ux](https://github.com/tabulius-ux))
- 修复重新打开或回退父对话后，Codex 子 Agent 状态未更新的问题 ([#10171](https://github.com/getpaseo/paseo/pull/10171)，贡献者：[@AnalyticETH](https://github.com/AnalyticETH))
- 修复切换 Claude 账号后，“使用情况”页面仍显示上一个账号配额的问题 ([#10236](https://github.com/getpaseo/paseo/pull/10236))
- 修复固定多个用量窗口时，侧边栏用量行隐藏周期标签的问题 ([#10274](https://github.com/getpaseo/paseo/pull/10274))
- 修复恢复 worktree 后，“更改”无法立即识别检出目录的问题 ([#10224](https://github.com/getpaseo/paseo/pull/10224), [#10304](https://github.com/getpaseo/paseo/pull/10304), [#10406](https://github.com/getpaseo/paseo/pull/10406))
- 修复拖动分屏分隔条时卡住或跟手缓慢的问题 ([#5996](https://github.com/getpaseo/paseo/pull/5996))
- 修复 diff 中双击选词和三击选行的问题 ([#10252](https://github.com/getpaseo/paseo/pull/10252)，贡献者：[@pedrovieira](https://github.com/pedrovieira))
- 修复启用聊天大纲时，Composer 与对话栏对不齐的问题 ([#10277](https://github.com/getpaseo/paseo/pull/10277))
- 修复网页版 Composer 的聚焦快捷键提示遮挡占位符文字的问题 ([#6200](https://github.com/getpaseo/paseo/pull/6200))
- 修复当前工作区所在的侧边栏分组折叠时，归档快捷键失效的问题 ([#10356](https://github.com/getpaseo/paseo/pull/10356)，贡献者：[@hiennd-ctrl](https://github.com/hiennd-ctrl), [@neihyud](https://github.com/neihyud))
- 修复一个会话正在归档工作区时，其他会话和插件仍将其显示为活跃状态的问题 ([#10391](https://github.com/getpaseo/paseo/pull/10391)，贡献者：[@tabulius-ux](https://github.com/tabulius-ux))
- 修复在 Android 上输入文字或缩放对话图片后，首次点击 Composer 按钮无效的问题 ([#10057](https://github.com/getpaseo/paseo/pull/10057), [#10308](https://github.com/getpaseo/paseo/pull/10308))
- 修复在 Android 浏览器中滑动终端时弹出键盘的问题 ([#10225](https://github.com/getpaseo/paseo/pull/10225)，贡献者：[@tonylt](https://github.com/tonylt))
- 修复启用“折叠轮次”时，空闲的 Provider 通知导致已完成的 OMP 或 Pi 回复被隐藏的问题 ([#10135](https://github.com/getpaseo/paseo/pull/10135))
- 修复 Agent 响应后台任务时重复发送完成通知的问题 ([#10200](https://github.com/getpaseo/paseo/pull/10200))
- 修复空对话在回复中途重连后丢失提示词和回复开头的问题 ([#9723](https://github.com/getpaseo/paseo/pull/9723)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复切换 Claude 思考级别时停止后台任务的问题 ([#10008](https://github.com/getpaseo/paseo/pull/10008)，贡献者：[@gilad-rubin](https://github.com/gilad-rubin))
- 修复共享 OpenCode 服务停止后轮次一直显示为运行中的问题 ([#10187](https://github.com/getpaseo/paseo/pull/10187))
- 修复 OMP 提供会话或授权选项时拒绝已批准工具调用的问题 ([#10126](https://github.com/getpaseo/paseo/pull/10126)，贡献者：[@dsingal0](https://github.com/dsingal0))
- 修复 Codex 消息在轮次开始前停止时显示错误而非已取消的问题 ([#9931](https://github.com/getpaseo/paseo/pull/9931)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复 Git 元数据监听达到上限时无法打开“更改”的问题 ([#10188](https://github.com/getpaseo/paseo/pull/10188))
- 修复将选中的回复复制到纯文本目标时出现多余 Markdown 语法的问题 ([#10079](https://github.com/getpaseo/paseo/pull/10079)，贡献者：[@danberindei](https://github.com/danberindei))
- 修复在预览和源码之间切换时 Markdown 预览和源码视图丢失滚动位置的问题 ([#10195](https://github.com/getpaseo/paseo/pull/10195)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 修复拆分窗格中的文件标签页显示或聚焦错误文件的问题 ([#9888](https://github.com/getpaseo/paseo/pull/9888)，贡献者：[@KosmoCHE](https://github.com/KosmoCHE))
- 修复触摸屏上的子菜单打开后立即关闭的问题 ([#10175](https://github.com/getpaseo/paseo/pull/10175)，贡献者：[@christiantwu](https://github.com/christiantwu))
- 修复关闭另一个使用过麦克风的对话后无法听写的问题 ([#10185](https://github.com/getpaseo/paseo/pull/10185)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复 Samsung DeX 上的文字被裁剪的问题 ([#9995](https://github.com/getpaseo/paseo/pull/9995)，贡献者：[@easyhunjune](https://github.com/easyhunjune))
- 修复主机连接缓慢后对话中的工作区图片无法加载的问题 ([#10111](https://github.com/getpaseo/paseo/pull/10111)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复桌面浏览器截图返回全透明图片的问题 ([#9807](https://github.com/getpaseo/paseo/pull/9807)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya))
- 修复 Mermaid 流程图标签含有 `@` 时显示源码而非图表的问题 ([#10165](https://github.com/getpaseo/paseo/pull/10165)，贡献者：[@monarchmaisuriya](https://github.com/monarchmaisuriya))
- 修复隐藏的后台工作区触发程序坞徽标和网站图标状态的问题 ([#9983](https://github.com/getpaseo/paseo/pull/9983))
- 修复桌面侧边栏导航占满工作区列表空间的问题 ([#9903](https://github.com/getpaseo/paseo/pull/9903)，贡献者：[@pentatonic-alex](https://github.com/pentatonic-alex))
- 修复仓库默认分支显示已关闭 PR 徽标的问题 ([#10053](https://github.com/getpaseo/paseo/pull/10053))
- 修复 Provider 关闭会话后插件 Agent 无法重新打开的问题 ([#10153](https://github.com/getpaseo/paseo/pull/10153))
- 修复插件页面和设置无法使用插件状态钩子的问题 ([#10049](https://github.com/getpaseo/paseo/pull/10049))

### 插件

- 新增插件对 worktree 创建、移除和恢复的管理能力 ([#10278](https://github.com/getpaseo/paseo/pull/10278))
- 新增插件导航 `focusHost` 选项，用于在侧边栏选中目标主机 ([#5574](https://github.com/getpaseo/paseo/pull/5574)，贡献者：[@discwl](https://github.com/discwl))

## 0.16.2 - 2026-11-18

### 修复

- 修复启用“折叠轮次”时，Claude 回复后续后台任务通知导致上一条已完成的回复被折叠的问题 ([#10092](https://github.com/getpaseo/paseo/pull/10092))
- 修复归档工作区时丢失分离 HEAD 的 worktree 提交的问题 ([#10009](https://github.com/getpaseo/paseo/pull/10009)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复 Desktop 更新后，由上一次 Desktop 会话启动的旧版 daemon 仍在运行的问题 ([#10067](https://github.com/getpaseo/paseo/pull/10067))
- 修复更改执行权限后 daemon 与 Hub 断开连接的问题 ([#10113](https://github.com/getpaseo/paseo/pull/10113))
- 修复一条已保存的主机记录无法读取时，其他主机也消失的问题 ([#9847](https://github.com/getpaseo/paseo/pull/9847)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复创建 worktree 时，扫描 `.worktreeinclude` 未指定的大型忽略目录导致超时的问题 ([#10020](https://github.com/getpaseo/paseo/pull/10020)，贡献者：[@mgranderath](https://github.com/mgranderath))
- 修复发送引导消息时取消 Claude 正在进行的上下文压缩的问题 ([#10028](https://github.com/getpaseo/paseo/pull/10028)，贡献者：[@NightMachinery](https://github.com/NightMachinery))
- 修复 Provider 重用已取消的轮次 ID 时，再次停止导致 Agent 卡住的问题 ([#9774](https://github.com/getpaseo/paseo/pull/9774)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复 Desktop 渲染进程意外退出后窗口一直空白的问题 ([#10035](https://github.com/getpaseo/paseo/pull/10035))
- 修复 Web 和 Desktop 上文件下载失败时，错误页面占据应用窗口的问题 ([#9937](https://github.com/getpaseo/paseo/pull/9937)，贡献者：[@panta82](https://github.com/panta82))
- 修复在“导入会话”中选择“加载更多”时丢失滚动位置的问题 ([#9974](https://github.com/getpaseo/paseo/pull/9974))
- 修复主目录所在的文件系统拒绝 Unix 套接字时无法打开终端的问题，例如 AFS ([#9214](https://github.com/getpaseo/paseo/pull/9214)，贡献者：[@bendavid](https://github.com/bendavid))
- 修复 Git 监视器设置超时后反复扫描大型仓库的问题 ([#9828](https://github.com/getpaseo/paseo/pull/9828)，贡献者：[@Spshulem](https://github.com/Spshulem))
- 修复 `paseo workspace create --path .` 使用本地 daemon 的目录而非命令所在目录的问题 ([#10010](https://github.com/getpaseo/paseo/pull/10010))
- 修复针对空闲 Agent 查询 MCP 状态或列表时漏报后台任务的问题 ([#10022](https://github.com/getpaseo/paseo/pull/10022)，贡献者：[@ortschun](https://github.com/ortschun))
- 修复 OMP 更改思考级别后，选择器仍显示旧级别的问题 ([#9841](https://github.com/getpaseo/paseo/pull/9841)，贡献者：[@dsingal0](https://github.com/dsingal0))

## 0.16.1 - 2026-11-17

### 修复

- 修复 `permissions.ask` 规则或返回 `ask` 的钩子要求确认时，Claude Bypass 不显示权限卡片就批准操作的问题 ([#9927](https://github.com/getpaseo/paseo/pull/9927))
- 修复触屏笔记本以触控板或鼠标为主要输入时，控件仍使用触控尺寸的问题 ([#9909](https://github.com/getpaseo/paseo/pull/9909)，贡献者：[@michaelhthomas](https://github.com/michaelhthomas))
- 修复 Claude Code 正在续期已过期的访问令牌时，Paseo 刷新 Claude 模型列表导致 Claude 会话在执行 `/login` 前一直失败的问题 ([#9855](https://github.com/getpaseo/paseo/pull/9855)，贡献者：[@daysun-k](https://github.com/daysun-k))
- 修复 Web 端“添加主机”的文本字段没有输入框，导致主机密码字段不可见的问题 ([#9865](https://github.com/getpaseo/paseo/pull/9865)，贡献者：[@angusb93](https://github.com/angusb93))
- 修复新消息引导当前回合后，OpenCode 提问既无法回答也无法关闭的问题 ([#9891](https://github.com/getpaseo/paseo/pull/9891))
- 修复名称包含 `/` 的 Pi 和 OMP 模型被截成最后一个斜杠之后文本的问题 ([#9823](https://github.com/getpaseo/paseo/pull/9823), [#9836](https://github.com/getpaseo/paseo/pull/9836)，贡献者：[@rms523](https://github.com/rms523))
- 修复文件暂存后在同一秒内以相同大小保存时，“更改”遗漏该修改的问题 ([#9854](https://github.com/getpaseo/paseo/pull/9854))
- 修复将对话标记为已读失败后，错误提示一直不关闭的问题 ([#9837](https://github.com/getpaseo/paseo/pull/9837))
- 修复 daemon 重启后，等待结果和完成通知把 Agent 自行开始的回复与上一条回复拼接在一起的问题 ([#9846](https://github.com/getpaseo/paseo/pull/9846))
- 修复客户端仅为读取历史而打开的 Codex 对话一直加载在 daemon 中直到重启的问题 ([#9859](https://github.com/getpaseo/paseo/pull/9859)，贡献者：[@Spshulem](https://github.com/Spshulem))

## 0.16.0 - 2026-11-16

- **后台任务**：在 Composer 上方查看并停止 Claude Code、Codex 和 OpenCode v2 的后台任务。 ([#6220](https://github.com/getpaseo/paseo/pull/6220), [#9162](https://github.com/getpaseo/paseo/pull/9162), [#9635](https://github.com/getpaseo/paseo/pull/9635)，贡献者：[@fxlelouarn](https://github.com/fxlelouarn))
- **内置插件库**：无需离开 Paseo，即可浏览、搜索和安装插件，并在同一页面管理插件设置和更新。 ([#9752](https://github.com/getpaseo/paseo/pull/9752))
- **命令中心标签页**：在工作区、文件和操作之间切换，最近使用的工作区优先显示。搜索现在包含已归档工作区，还可匹配工作区内的 Agent 标题。 ([#9689](https://github.com/getpaseo/paseo/pull/9689))
- **插件侧边栏视图**：插件可以用自己的布局替换侧边栏，展示已连接主机上的工作区和 Agent。在“设置 → 侧边栏”中为每台设备选择视图。 ([#8906](https://github.com/getpaseo/paseo/pull/8906))
- **插件 Composer 控件**：插件可以添加 Composer 控件、编辑草稿和附件，以及更改 Agent 设置。插件还可以添加“新建工作区”条目，并在 Agent 和工作区上保存元数据。 ([#8744](https://github.com/getpaseo/paseo/pull/8744), [#9209](https://github.com/getpaseo/paseo/pull/9209), [#9207](https://github.com/getpaseo/paseo/pull/9207), [#9734](https://github.com/getpaseo/paseo/pull/9734)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- **排列用量卡片**：拖动 Provider 卡片来调整顺序，并关闭不想在侧边栏摘要中显示的卡片。在用量设置中选择主机。 ([#9660](https://github.com/getpaseo/paseo/pull/9660), [#9740](https://github.com/getpaseo/paseo/pull/9740), [#9748](https://github.com/getpaseo/paseo/pull/9748), [#9780](https://github.com/getpaseo/paseo/pull/9780))
- **fx Provider**：在 Paseo 中运行 Vercel Labs 的编程 Agent [fx](https://paseo.sh/zh-CN/docs/supported-providers/fx)。在“设置 → Hosts → 提供方”的 Provider 目录中添加。 ([#9160](https://github.com/getpaseo/paseo/pull/9160))
- **返回应用时更少提示**：返回没有变化的聊天时，不再闪现“正在更新消息”。Paseo 会保留可用的连接，并在你返回时恢复断开的连接。重连后，已是最新状态的聊天也不再显示额外的更新提示。 ([#9242](https://github.com/getpaseo/paseo/pull/9242), [#8651](https://github.com/getpaseo/paseo/pull/8651), [#9086](https://github.com/getpaseo/paseo/pull/9086), [#8855](https://github.com/getpaseo/paseo/pull/8855), [#9116](https://github.com/getpaseo/paseo/pull/9116), [#9558](https://github.com/getpaseo/paseo/pull/9558)，贡献者：[@adamcstephens](https://github.com/adamcstephens))
- **重建移动端聊天**：在 iOS 和 Android 上展开轮次摘要、待办卡片和工具组时，阅读位置保持不变。滚动期间发送消息会移到新提示词处。 ([#8717](https://github.com/getpaseo/paseo/pull/8717), [#9085](https://github.com/getpaseo/paseo/pull/9085), [#9806](https://github.com/getpaseo/paseo/pull/9806), [#9693](https://github.com/getpaseo/paseo/pull/9693))
- **更快的 diff 加载**：“更改”在文件内容加载完成前先显示文件树。大型 diff 分批加载，且优先于后台 worktree 扫描。 ([#8907](https://github.com/getpaseo/paseo/pull/8907), [#9241](https://github.com/getpaseo/paseo/pull/9241), [#9243](https://github.com/getpaseo/paseo/pull/9243), [#9584](https://github.com/getpaseo/paseo/pull/9584))
- **更快的 Composer 菜单**：大型列表中的命令和文件建议更快打开，并随 Composer 尺寸变化保持贴合。 ([#9657](https://github.com/getpaseo/paseo/pull/9657), [#9647](https://github.com/getpaseo/paseo/pull/9647), [#9642](https://github.com/getpaseo/paseo/pull/9642))
- **移动端键盘快捷键**：连接键盘后，iPad 和 Android 可使用与桌面端相同的快捷键，包括自定义绑定。在 iPad Composer 中按 Shift+Tab 会切换模式，不再输入制表符。 ([#8625](https://github.com/getpaseo/paseo/pull/8625), [#9561](https://github.com/getpaseo/paseo/pull/9561)，贡献者：[@jeroenfrenken](https://github.com/jeroenfrenken), [@lstroud](https://github.com/lstroud))
- **适合触控的平板控件**：触屏设备上的宽屏布局使用更大的按钮和行。空间不足时，Composer 会将控件收进模型菜单。 ([#8748](https://github.com/getpaseo/paseo/pull/8748), [#8885](https://github.com/getpaseo/paseo/pull/8885), [#8891](https://github.com/getpaseo/paseo/pull/8891), [#8909](https://github.com/getpaseo/paseo/pull/8909), [#9151](https://github.com/getpaseo/paseo/pull/9151), [#9238](https://github.com/getpaseo/paseo/pull/9238), [#8739](https://github.com/getpaseo/paseo/pull/8739)，贡献者：[@zeyugao](https://github.com/zeyugao))
- **撤销工作区归档**：在六秒提示期间，点击“撤销”或按 Cmd/Ctrl+Z 可恢复已归档的工作区。Paseo 在移除 worktree 前会检查未保存的文件和未推送的提交。 ([#8904](https://github.com/getpaseo/paseo/pull/8904), [#9104](https://github.com/getpaseo/paseo/pull/9104), [#9625](https://github.com/getpaseo/paseo/pull/9625), [#9753](https://github.com/getpaseo/paseo/pull/9753)，贡献者：[@ragokan](https://github.com/ragokan))

### 新增

- 为 worktree 的 diff、提交和 Git 操作新增基准分支选择器（Change base） ([#8642](https://github.com/getpaseo/paseo/pull/8642), [#8934](https://github.com/getpaseo/paseo/pull/8934)，贡献者：[@Myasuka](https://github.com/Myasuka))
- 新增可解析 SSH 别名和 fork 上游仓库的 Issue 和 PR 链接 ([#8636](https://github.com/getpaseo/paseo/pull/8636), [#9576](https://github.com/getpaseo/paseo/pull/9576))
- 新增 iPhone Duo 布局，侧边栏和工作区分列折痕两侧 ([#8741](https://github.com/getpaseo/paseo/pull/8741), [#8901](https://github.com/getpaseo/paseo/pull/8901)，贡献者：[@zeyugao](https://github.com/zeyugao))
- 新增后台 Agent，不占用标签页、不发送通知，也不出现在默认 Agent 列表中 ([#8683](https://github.com/getpaseo/paseo/pull/8683))
- 新增 Terraform 和 HCL 文件（`.tf`、`.tfvars`、`.hcl`）的语法高亮 ([#9106](https://github.com/getpaseo/paseo/pull/9106))
- 在每个 Agent 的环境中新增 `PASEO_WORKSPACE_ID`，Agent 可据此识别、重命名或归档自己的工作区 ([#8939](https://github.com/getpaseo/paseo/pull/8939)，贡献者：[@DTTerastar](https://github.com/DTTerastar))
- 为侧边栏工作区行新增插件徽章 ([#7645](https://github.com/getpaseo/paseo/pull/7645)，贡献者：[@jtomaszewski](https://github.com/jtomaszewski))
- 为无法预览的文件新增“下载”按钮 ([#9640](https://github.com/getpaseo/paseo/pull/9640))
- 在用量中新增 Copilot 高级请求用量和剩余额度 ([#8489](https://github.com/getpaseo/paseo/pull/8489)，贡献者：[@thisisryanswift](https://github.com/thisisryanswift))

### 变更

- 打开工作区时恢复你离开时的标签页，不再跳转到需要关注的 Agent ([#8935](https://github.com/getpaseo/paseo/pull/8935))
- 问题卡片在选择选项后等待点击“下一步”或“提交” ([#8525](https://github.com/getpaseo/paseo/pull/8525))
- 斜杠命令菜单不再默认选中 `/exit` ([#8905](https://github.com/getpaseo/paseo/pull/8905))
- 调整工作区页眉控件以适应较窄的分屏窗格 ([#8740](https://github.com/getpaseo/paseo/pull/8740), [#9088](https://github.com/getpaseo/paseo/pull/9088)，贡献者：[@zeyugao](https://github.com/zeyugao))
- 向进程已退出的 Pi Agent 发送消息时立即失败，并提示重新加载该 Agent ([#8718](https://github.com/getpaseo/paseo/pull/8718))
- 在桌面端和宽屏网页布局中，侧边栏的“重命名 workspace”改为在原处编辑标题，不再打开对话框 ([#9280](https://github.com/getpaseo/paseo/pull/9280))
- “更新内容”先显示亮点，完整列表收在“显示全部变更”之后 ([#9281](https://github.com/getpaseo/paseo/pull/9281))
- Claude Bypass 现在批准来自 ask 规则和钩子的执行请求，提问和计划审核仍保留交互 ([#9760](https://github.com/getpaseo/paseo/pull/9760))
- Claude 权限卡片现在显示 Provider 提供的原因 ([#3950](https://github.com/getpaseo/paseo/pull/3950)，贡献者：[@codebutler](https://github.com/codebutler))
- PR 窗格中的“活动”可调整大小或折叠，为检查结果留出更多空间 ([#9656](https://github.com/getpaseo/paseo/pull/9656))
- macOS 桌面端的标签页切换快捷键改为 Cmd+Shift+[ 和 Cmd+Shift+] ([#7692](https://github.com/getpaseo/paseo/pull/7692)，贡献者：[@jtomaszewski](https://github.com/jtomaszewski))
- 在“新建工作区”按 Cmd/Ctrl+N 会打开项目选择器，同时保留草稿 ([#9741](https://github.com/getpaseo/paseo/pull/9741))
- 移动端设置导航现在恢复侧边栏之前的位置 ([#9641](https://github.com/getpaseo/paseo/pull/9641))

### 修复

- 修复较长的工具详情隐藏折叠标题或无法滚动查看输出的问题 ([#9770](https://github.com/getpaseo/paseo/pull/9770))
- 修复图片预览加载时短暂显示错误或拉伸图片的问题 ([#9698](https://github.com/getpaseo/paseo/pull/9698))
- 修复网页端和桌面端聊天在较早历史记录进入虚拟化后跳到开头的问题 ([#9664](https://github.com/getpaseo/paseo/pull/9664)，贡献者：[@luoph](https://github.com/luoph))
- 修复滚动到顶部后仍需再次滚动鼠标滚轮才能加载更早聊天记录的问题 ([#9570](https://github.com/getpaseo/paseo/pull/9570))
- 修复跨越部分代码块复制选区时丢失缩进和换行的问题 ([#9515](https://github.com/getpaseo/paseo/pull/9515)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 修复 Mermaid XY 图表的轴标题重叠和标签被裁切的问题 ([#9483](https://github.com/getpaseo/paseo/pull/9483)，贡献者：[@FluidXin](https://github.com/FluidXin))
- 修复 iOS 上点击命令后命令菜单仍保持打开的问题 ([#9755](https://github.com/getpaseo/paseo/pull/9755))
- 修复 Agent 启动失败后无法重试已编辑草稿的问题 ([#9534](https://github.com/getpaseo/paseo/pull/9534)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 修复 Android 平板上模型配置按钮不响应点按的问题 ([#9526](https://github.com/getpaseo/paseo/pull/9526)，贡献者：[@moevis](https://github.com/moevis))
- 修复更改外观后设置页面丢失滚动位置和编辑内容的问题 ([#9605](https://github.com/getpaseo/paseo/pull/9605))
- 修复浅色插件主题中选中行难以阅读、Pure Black 中高亮几乎不可见的问题 ([#9579](https://github.com/getpaseo/paseo/pull/9579)，贡献者：[@nathansgreen](https://github.com/nathansgreen))
- 修复网页端和桌面端页眉及工具栏图标按钮缺少键盘焦点框的问题 ([#9745](https://github.com/getpaseo/paseo/pull/9745)，贡献者：[@junjzhang](https://github.com/junjzhang))
- 修复 iOS 和 Android 上拖动后侧边栏行短暂出现在错误位置的问题 ([#9681](https://github.com/getpaseo/paseo/pull/9681))
- 修复桌面端在 daemon 仍启动时报告启动失败的问题 ([#9043](https://github.com/getpaseo/paseo/pull/9043)，贡献者：[@magiclaw](https://github.com/magiclaw))
- 修复网页端和桌面端终端恢复画面时丢失输入字符的问题 ([#9533](https://github.com/getpaseo/paseo/pull/9533))
- 修复 Android 终端中实体方向键失效并丢失下一个输入字符的问题 ([#9407](https://github.com/getpaseo/paseo/pull/9407)，贡献者：[@moevis](https://github.com/moevis))
- 修复非 Git 工作区在命令中心缺少“归档工作区”的问题 ([#9777](https://github.com/getpaseo/paseo/pull/9777)，贡献者：[@andheiberg](https://github.com/andheiberg))
- 修复后续配置读取超时后工作区脚本消失的问题 ([#9477](https://github.com/getpaseo/paseo/pull/9477)，贡献者：[@dinhphieu](https://github.com/dinhphieu))
- 修复账号用量刷新失败后侧边栏用量隐藏该账号的问题 ([#9594](https://github.com/getpaseo/paseo/pull/9594))
- 修复 Provider 会话已不存在时，已关闭 Agent 仍保持未读的问题 ([#9737](https://github.com/getpaseo/paseo/pull/9737)，贡献者：[@luoph](https://github.com/luoph))
- 修复 Agent 自主运行一轮后完成通知显示旧回复的问题 ([#9793](https://github.com/getpaseo/paseo/pull/9793))
- 修复中断消息因“already has an active run”而失败的问题 ([#9537](https://github.com/getpaseo/paseo/pull/9537)，贡献者：[@michaelmwu](https://github.com/michaelmwu))
- 修复消息在交给 Provider 前失败后无法重试的问题 ([#9580](https://github.com/getpaseo/paseo/pull/9580)，贡献者：[@tmad4000](https://github.com/tmad4000))
- 修复刚重新打开的 Agent 在下一次空闲清理时失去 Provider 进程的问题 ([#8857](https://github.com/getpaseo/paseo/pull/8857)，贡献者：[@fdkevin0](https://github.com/fdkevin0))
- 修复空闲运行时清理导致 Claude 会话 cron 和 /loop 唤醒丢失的问题 ([#9744](https://github.com/getpaseo/paseo/pull/9744)，贡献者：[@KronixDev](https://github.com/KronixDev))
- 修复工具在回复之前开始、之后结束时无法从该回复分叉的问题 ([#9627](https://github.com/getpaseo/paseo/pull/9627)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复大型 Codex 历史页面在单个条目仍符合大小限制时阻断历史加载的问题 ([#9432](https://github.com/getpaseo/paseo/pull/9432)，贡献者：[@RockStone](https://github.com/RockStone))
- 修复 OpenCode 使用 Bun 时，daemon 重启后会话无法重新连接的问题 ([#9653](https://github.com/getpaseo/paseo/pull/9653)，贡献者：[@quickwind](https://github.com/quickwind))
- 修复 OpenCode 升级到 v2 后刷新 Provider 仍保留 v1 的问题 ([#9593](https://github.com/getpaseo/paseo/pull/9593)，贡献者：[@tkfka1](https://github.com/tkfka1))
- 修复 OpenCode v2 无法发现仅对其会话可用的插件工具的问题 ([#9426](https://github.com/getpaseo/paseo/pull/9426)，贡献者：[@dptsolutions](https://github.com/dptsolutions))
- 修复 ACP Provider 按模型提供思考等级时，模型共用错误等级的问题 ([#9717](https://github.com/getpaseo/paseo/pull/9717)，贡献者：[@AlfredRR](https://github.com/AlfredRR), [@doskoi](https://github.com/doskoi))
- 修复没有输出的失败 ACP 工具阻止对话历史加载的问题 ([#9467](https://github.com/getpaseo/paseo/pull/9467)，贡献者：[@Myasuka](https://github.com/Myasuka))
- 修复带有 null 可选参数的 Pi 和 OMP 工具调用显示为未知工具的问题 ([#9506](https://github.com/getpaseo/paseo/pull/9506)，贡献者：[@papag00se](https://github.com/papag00se))
- 修复导入 OMP 会话时保存文件路径而非会话 ID 的问题 ([#8854](https://github.com/getpaseo/paseo/pull/8854)，贡献者：[@LiebeLee](https://github.com/LiebeLee))
- 修复跨主机子 Agent 与调用者使用相同 Provider 时丢失调用者模式的问题 ([#9512](https://github.com/getpaseo/paseo/pull/9512)，贡献者：[@ortschun](https://github.com/ortschun))
- 修复插件子 Agent 在会话关闭时从失败或已取消变为已完成的问题 ([#8563](https://github.com/getpaseo/paseo/pull/8563)，贡献者：[@hadan8977](https://github.com/hadan8977))
- 修复完整 Agent ID 不存在时，CLI 命令误操作标题与该 ID 相同的其他 Agent 的问题 ([#9680](https://github.com/getpaseo/paseo/pull/9680), [#9731](https://github.com/getpaseo/paseo/pull/9731)，贡献者：[@ese111](https://github.com/ese111))
- 修复无法归档、分离或重新加载未出现在 CLI 列表中的 Agent 的问题 ([#9726](https://github.com/getpaseo/paseo/pull/9726)，贡献者：[@xunWhale](https://github.com/xunWhale))
- 修复 `paseo agent wait` 在没有 Agent 匹配 ID 时仍成功退出的问题 ([#9782](https://github.com/getpaseo/paseo/pull/9782)，贡献者：[@Eapp1e](https://github.com/Eapp1e))
- 修复语音输入和输出都使用 OpenAI 时无法启动语音模式的问题 ([#9779](https://github.com/getpaseo/paseo/pull/9779)，贡献者：[@Huyvux12](https://github.com/Huyvux12))
- 修复听写流错误被 30 秒交付超时掩盖的问题 ([#9784](https://github.com/getpaseo/paseo/pull/9784)，贡献者：[@tieo](https://github.com/tieo))
- 修复插件 Provider 在 All 模式下拒绝 Review 附件的问题 ([#9590](https://github.com/getpaseo/paseo/pull/9590)，贡献者：[@ese111](https://github.com/ese111))
- 修复插件时间线写入接受应用无法显示的类型的问题 ([#7677](https://github.com/getpaseo/paseo/pull/7677)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复一轮结束时聊天位置移动的问题 ([#8944](https://github.com/getpaseo/paseo/pull/8944), [#9175](https://github.com/getpaseo/paseo/pull/9175))
- 修复 Claude 和 OpenCode 工具行随参数到达而更改标题和图标的问题 ([#9248](https://github.com/getpaseo/paseo/pull/9248))
- 修复用量加载前上下文窗口浮层提前打开的问题 ([#9212](https://github.com/getpaseo/paseo/pull/9212))
- 修复多个侧边栏悬停卡片同时打开的问题 ([#9071](https://github.com/getpaseo/paseo/pull/9071))

- 修复 Agent 在你离开期间完成后，返回聊天时工作指示器消失的问题 ([#9170](https://github.com/getpaseo/paseo/pull/9170))
- 修复空闲的 Claude、Codex 或 OpenCode Agent 恢复后，“折叠轮次”把较早的回复藏进后一轮摘要行的问题 ([#9098](https://github.com/getpaseo/paseo/pull/9098))
- 修复紧跟在段落之后、中间没有空行的 Markdown 表格显示为原始竖线的问题 ([#8485](https://github.com/getpaseo/paseo/pull/8485)，贡献者：[@ragokan](https://github.com/ragokan)、[@suk-6](https://github.com/suk-6)、[@thsrite](https://github.com/thsrite))
- 修复网页版和桌面端中与文字同行的带链接徽章图片被渲染成整行宽度的问题 ([#8530](https://github.com/getpaseo/paseo/pull/8530))
- 修复“查看源码”后点击“查看图表”会打开全屏、而不是回到内联 Mermaid 图表的问题 ([#8932](https://github.com/getpaseo/paseo/pull/8932)，贡献者：[@luoph](https://github.com/luoph))
- 修复 Android 上聊天中鼠标滚轮滚动方向相反的问题 ([#8693](https://github.com/getpaseo/paseo/pull/8693)，贡献者：[@sjeon87](https://github.com/sjeon87))
- 修复关闭 Agent 标签页时未发送的 Composer 文本和附件被删除的问题 ([#9079](https://github.com/getpaseo/paseo/pull/9079))
- 修复向 Composer 粘贴带超链接的文本时丢失链接地址的问题；链接现在以 Markdown 形式粘贴 ([#8972](https://github.com/getpaseo/paseo/pull/8972))
- 修复用鼠标点击“发送”后 Composer 失去焦点的问题 ([#9015](https://github.com/getpaseo/paseo/pull/9015))
- 修复从侧边栏和“新建工作区”点击“添加主机”会跳转到“设置”的问题 ([#8512](https://github.com/getpaseo/paseo/pull/8512))
- 修复打开失败的 Agent 或选择 Mark as read 后，其红点和“失败”分组仍留在侧边栏的问题 ([#8831](https://github.com/getpaseo/paseo/pull/8831))
- 修复取消归档工作区时未恢复随之归档的 Agent 的问题 ([#9210](https://github.com/getpaseo/paseo/pull/9210))
- 修复流式回复期间聊天一滚动上下文窗口浮层就自行关闭的问题 ([#8742](https://github.com/getpaseo/paseo/pull/8742)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复侧边栏用量摘要只在打开“使用情况”时才更新的问题 ([#7806](https://github.com/getpaseo/paseo/pull/7806)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复在“历史”页面刷新网页版后显示“无法加载历史”的问题 ([#9029](https://github.com/getpaseo/paseo/pull/9029))
- 修复 HTML 文件预览中的章节链接把预览替换成 Paseo 应用、而不是在文件内滚动的问题 ([#8559](https://github.com/getpaseo/paseo/pull/8559)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复“文件”刷新期间文件夹处于折叠状态时，新建的文件一直不显示的问题 ([#8582](https://github.com/getpaseo/paseo/pull/8582)，贡献者：[@hadan8977](https://github.com/hadan8977))
- 修复分支仍在加载或请求失败时，分支切换器显示“没有找到分支。”的问题 ([#8938](https://github.com/getpaseo/paseo/pull/8938))
- 修复文件被移到上一级目录时，提交历史显示双斜杠、没有重命名状态也没有 diff 的问题 ([#8509](https://github.com/getpaseo/paseo/pull/8509)，贡献者：[@hadan8977](https://github.com/hadan8977))
- 修复网页版或桌面端重连后，被放弃的连接最多保持打开 45 秒的问题 ([#9067](https://github.com/getpaseo/paseo/pull/9067))
- 修复通过另一台主机路由的连接在获取超大时间线时以“The receiving client cannot keep up with host output”关闭的问题 ([#9109](https://github.com/getpaseo/paseo/pull/9109))
- 修复已连接的主机在更新到受支持的版本后仍停留在错误状态的问题 ([#8423](https://github.com/getpaseo/paseo/pull/8423)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复连接不可达主机的尝试超时后，握手重试和每秒一次的 `relay_e2ee_channel_error` 警告仍在继续的问题 ([#9025](https://github.com/getpaseo/paseo/pull/9025), [#9038](https://github.com/getpaseo/paseo/pull/9038))
- 修复应用诊断对曾经连接后又断开的主机报告 `Last online: never` 的问题 ([#9054](https://github.com/getpaseo/paseo/pull/9054), [#9058](https://github.com/getpaseo/paseo/pull/9058))
- 修复 Codex 轮次被停止或中断后，该轮次启动的 shell 命令仍继续运行的问题 ([#7525](https://github.com/getpaseo/paseo/pull/7525)，贡献者：[@thomasvan](https://github.com/thomasvan))
- 修复因 API 错误（例如会话限额或 API key 无效）而停止的 Claude 轮次被报告为已完成而非失败的问题 ([#8480](https://github.com/getpaseo/paseo/pull/8480)，贡献者：[@RRD-dev](https://github.com/RRD-dev)、[@luoph](https://github.com/luoph))
- 修复重新打开空闲聊天但未发送提示词时，Claude 进程一直留在内存中直到 daemon 重启的问题 ([#9019](https://github.com/getpaseo/paseo/pull/9019)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复开启 Agent 恢复后，daemon 正常停止或重启时 Claude Agent 不恢复的问题 ([#8686](https://github.com/getpaseo/paseo/pull/8686)，贡献者：[@babo-jeonguk](https://github.com/babo-jeonguk))
- 修复来自 Claude `settings.json` 的 Claude 模型在 Composer 中缺少推理强度控件的问题 ([#8699](https://github.com/getpaseo/paseo/pull/8699)，贡献者：[@ragokan](https://github.com/ragokan)、[@yahao123](https://github.com/yahao123))
- 修复对话记录非常大时导入 Claude 会话因 `Invalid string length` 失败的问题 ([#8457](https://github.com/getpaseo/paseo/pull/8457)，贡献者：[@qwist1233-cpu](https://github.com/qwist1233-cpu))
- 修复在最大轮次限制处结束的 Claude 轮次丢失最终 token 数和费用的问题 ([#8519](https://github.com/getpaseo/paseo/pull/8519))
- 修复 Codex 的“Apply file changes”审批在你接受之前不显示文件名和 diff 的问题 ([#8585](https://github.com/getpaseo/paseo/pull/8585)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复 Codex 在一个补丁中编辑多个文件时，时间线只显示第一个文件的 diff 的问题 ([#8613](https://github.com/getpaseo/paseo/pull/8613)，贡献者：[@ragokan](https://github.com/ragokan))
- 修复多个 Codex 操作同时启动时，Codex 会话发现和启动偶发 SQLite 初始化错误的问题 ([#9008](https://github.com/getpaseo/paseo/pull/9008)，贡献者：[@colonelpanic8](https://github.com/colonelpanic8)、[@michaelmwu](https://github.com/michaelmwu))
- 修复 Codex 的重连尝试和警告未显示在时间线中的问题 ([#9370](https://github.com/getpaseo/paseo/pull/9370)，贡献者：[@whatamelon](https://github.com/whatamelon))
- 修复 daemon 重启时正处于轮次中的 OpenCode 对话显示为空闲并忽略“停止”的问题 ([#8698](https://github.com/getpaseo/paseo/pull/8698))
- 修复审批待处理期间你发送消息时，OpenCode 被告知你拒绝了工具调用的问题 ([#8477](https://github.com/getpaseo/paseo/pull/8477))
- 修复重新打开的 Pi 对话缺少上下文压缩之前的消息的问题 ([#8523](https://github.com/getpaseo/paseo/pull/8523))
- 修复工作文件夹被移除后，已归档的 Pi 聊天因 `spawn pi ENOENT` 无法打开的问题 ([#8442](https://github.com/getpaseo/paseo/pull/8442)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复关闭空闲运行时清理的情况下，读取已归档的 Pi 聊天会遗留一个 Pi 进程的问题 ([#8554](https://github.com/getpaseo/paseo/pull/8554)，贡献者：[@rylwin](https://github.com/rylwin))
- 修复恢复的 pi-subagents 运行未出现在 Subagent 栏中的问题 ([#9261](https://github.com/getpaseo/paseo/pull/9261)，贡献者：[@xxachangxx](https://github.com/xxachangxx))
- 修复向进程已退出的 ACP Agent 发送提示词后一直停留在运行中、而不是报错失败的问题 ([#8406](https://github.com/getpaseo/paseo/pull/8406)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复 ACP Agent 放弃审批请求并结束轮次后一直卡在“waiting for permission”的问题 ([#8548](https://github.com/getpaseo/paseo/pull/8548)，贡献者：[@3ae3ae](https://github.com/3ae3ae))
- 修复 ACP Agent 发送配置更新后，更改其模式因 `invalid_params` 失败的问题 ([#8912](https://github.com/getpaseo/paseo/pull/8912)，贡献者：[@a-sh](https://github.com/a-sh))
- 修复在运行中的 ACP Agent 上选择不可用的模型后，Paseo 仍显示并保存该模型的问题 ([#8957](https://github.com/getpaseo/paseo/pull/8957))
- 修复导入会话时把它从自身的模型切换为 Provider 默认模型的问题 ([#8948](https://github.com/getpaseo/paseo/pull/8948))
- 修复来自其他 Agent 的消息在你作答之前取消接收方待处理的提问或审批的问题 ([#8453](https://github.com/getpaseo/paseo/pull/8453)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复向已连接主机上已关闭或已归档的 Agent 发送提示词后，发送方 Agent 一直收不到完成通知的问题 ([#8575](https://github.com/getpaseo/paseo/pull/8575))
- 修复 daemon 重启后，在打开父聊天之前创建子 Agent 因“Caller agent not found”失败的问题 ([#8714](https://github.com/getpaseo/paseo/pull/8714))
- 修复 Agent 从 Provider 错误中恢复并完成下一轮次后仍显示为失败的问题 ([#8083](https://github.com/getpaseo/paseo/pull/8083)，贡献者：[@luoph](https://github.com/luoph))
- 修复已分离的子 Agent 在刷新之前仍显示在其已归档的父 Agent 之下的问题 ([#8903](https://github.com/getpaseo/paseo/pull/8903)，贡献者：[@luoph](https://github.com/luoph))
- 修复打开 Agent 时因“Working directory does not exist”失败、而不是显示其已保存对话的问题 ([#8737](https://github.com/getpaseo/paseo/pull/8737))
- 修复 daemon 在每次工作区更新时重新读取全部已归档 Agent 和工作区历史的问题 ([#8735](https://github.com/getpaseo/paseo/pull/8735))
- 修复工作区文件夹在其文件监视器处于回退轮询期间被删除后，daemon 仍反复在其中运行 Git 命令的问题 ([#8462](https://github.com/getpaseo/paseo/pull/8462)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复浏览器标签页关闭或刷新后，工作区服务连接仍保持打开的问题 ([#8421](https://github.com/getpaseo/paseo/pull/8421)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复 daemon 网页界面对不存在的 `/.well-known/*` 请求返回应用页面而非 404 的问题 ([#8622](https://github.com/getpaseo/paseo/pull/8622)，贡献者：[@HomicideZero](https://github.com/HomicideZero))
- 修复定时任务接受单个数字后的 cron 步长（例如 `0/15 * * * *`）并按每小时运行的问题；现在会拒绝这类表达式 ([#8607](https://github.com/getpaseo/paseo/pull/8607)，贡献者：[@Mar-garet](https://github.com/Mar-garet))
- 修复同时设置了日期和星期的 cron 定时任务只在两者都匹配时运行、而不是任一匹配即运行的问题 ([#8611](https://github.com/getpaseo/paseo/pull/8611)，贡献者：[@Mar-garet](https://github.com/Mar-garet))
- 修复 `paseo logs --json` 输出纯文本对话记录而非 JSON 的问题 ([#8589](https://github.com/getpaseo/paseo/pull/8589)，贡献者：[@hadan8977](https://github.com/hadan8977))
- 修复 `create_agent` 工具没有告知 Agent 在其他 Provider 上创建 Agent 需要指定模式的问题 ([#8483](https://github.com/getpaseo/paseo/pull/8483)，贡献者：[@guerinnoah](https://github.com/guerinnoah))
- 修复在 Windows PowerShell 无法运行 `Get-CimInstance` 的 Windows 机器上终端无法打开的问题 ([#8818](https://github.com/getpaseo/paseo/pull/8818))
- 修复程序查询终端版本时，终端把版本应答输入到 shell 中的问题 ([#8419](https://github.com/getpaseo/paseo/pull/8419)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复在网页版终端中用手指拖动时，历史滚动距离约为拖动距离两倍的问题 ([#8776](https://github.com/getpaseo/paseo/pull/8776)，贡献者：[@sinomoe](https://github.com/sinomoe))
- 修复切换离开终端再返回后，Copilot CLI 等终端程序中的鼠标滚动失效的问题 ([#9004](https://github.com/getpaseo/paseo/pull/9004)，贡献者：[@imink](https://github.com/imink))
- 修复向远程终端拖入多个文件时，粘贴的路径之间没有空格的问题 ([#8946](https://github.com/getpaseo/paseo/pull/8946)，贡献者：[@sebastianarena](https://github.com/sebastianarena))
- 修复 `browser_fill` 工具在未更新 React 受控输入框和文本域的情况下报告成功的问题 ([#9022](https://github.com/getpaseo/paseo/pull/9022))
- 修复 `browser_evaluate` 在内容安全策略未包含 `unsafe-eval` 的页面上失败的问题 ([#8973](https://github.com/getpaseo/paseo/pull/8973)，贡献者：[@amustapha](https://github.com/amustapha))
- 修复 `browser_logs` 缺少每个网络请求的 HTTP 状态的问题 ([#8956](https://github.com/getpaseo/paseo/pull/8956)，贡献者：[@amustapha](https://github.com/amustapha))

### 插件

- 新增插件订阅，可将 daemon 的实时事件流式推送到插件面板；插件 RPC 和事件支持二进制（`Uint8Array`）负载 ([#8527](https://github.com/getpaseo/paseo/pull/8527))
- 插件的 Agent 快照新增后台任务数量（`backgroundWork.count`）和 `background` 标记，Agent 钩子新增 `background` 标记 ([#9362](https://github.com/getpaseo/paseo/pull/9362))
- “设置 → 插件”改为通过齿轮按钮打开插件设置，每个设置页面对应一个标签页 ([#8675](https://github.com/getpaseo/paseo/pull/8675))
- 为会打开菜单或浮层的插件 Composer 胶囊按钮新增向上的箭头 ([#8673](https://github.com/getpaseo/paseo/pull/8673))
- daemon 启动时改为并发启动已配置的插件，不再逐个启动 ([#8427](https://github.com/getpaseo/paseo/pull/8427)，贡献者：[@DAnaeto](https://github.com/DAnaeto))
- 修复主机的 npm 使用镜像源时，从插件库安装插件因“npm artifact changed since review”失败的问题 ([#8756](https://github.com/getpaseo/paseo/pull/8756)，贡献者：[@tlipoca9](https://github.com/tlipoca9))
- 修复 daemon 因无效消息终止插件后，该插件仍留在列表中且未报告退出的问题 ([#9285](https://github.com/getpaseo/paseo/pull/9285)，贡献者：[@Brandon168](https://github.com/Brandon168))
- 修复 ACP Provider 插件丢弃 Agent 在提示词响应中报告的 token 用量的问题 ([#9396](https://github.com/getpaseo/paseo/pull/9396)，贡献者：[@Myasuka](https://github.com/Myasuka))
- 修复已发布的 `@getpaseo/*` npm 包未声明许可证的问题；现在声明为 Apache-2.0 ([#7816](https://github.com/getpaseo/paseo/pull/7816)，贡献者：[@mdlawson](https://github.com/mdlawson)、[@ragokan](https://github.com/ragokan))
- 修复由插件渲染最终回复时，“折叠轮次”让轮次保持展开或折叠到较早回复的问题 ([#8811](https://github.com/getpaseo/paseo/pull/8811)，贡献者：[@geoqiao](https://github.com/geoqiao))
- 修复应用刷新后插件目录仍在加载时，插件页面显示“This plugin surface is unavailable”的问题 ([#8123](https://github.com/getpaseo/paseo/pull/8123)，贡献者：[@vs-tahir](https://github.com/vs-tahir))
- 修复插件添加了许多导航项时，矮屏上的工作区列表被挤出移动端侧边栏的问题 ([#8727](https://github.com/getpaseo/paseo/pull/8727)，贡献者：[@jaredwang](https://github.com/jaredwang))
- 修复时间线插件在 Agent 消息工具调用上收不到发送方、事件和原始文本的问题 ([#8492](https://github.com/getpaseo/paseo/pull/8492)，贡献者：[@RRD-dev](https://github.com/RRD-dev)、[@luoph](https://github.com/luoph))
- 修复输入或输出 schema 使用 transform 时插件 RPC 失败的问题 ([#8550](https://github.com/getpaseo/paseo/pull/8550))

### 破坏性变更

- 移除已弃用且始终返回空列表的 `agent.turn.after.timeline` SDK 字段 ([#9573](https://github.com/getpaseo/paseo/pull/9573)，贡献者：[@jtomaszewski](https://github.com/jtomaszewski))

### 说明

- 使用插件库、后台任务、Change base、归档撤销、后台 Agent、插件订阅和 fx 时，请同时更新主机和应用
- 读取 `agent.turn.after.timeline` 的插件作者必须改用 `timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })`，并按 `event.turnId` 筛选条目
- 归档撤销会恢复工作区，但不会恢复随 worktree 一起移除的未提交文件

## 0.15.4 - 2026-11-10

### 新增

- 新增 Claude Fable 5.2 和 Mythos 5.2，默认推理强度为 medium ([#9233](https://github.com/getpaseo/paseo/pull/9233)，贡献者：[@gengjiawen](https://github.com/gengjiawen)、[@gudcks](https://github.com/gudcks))

### 说明

- 两个模型均需 Claude Code 2.1.321 或更高版本；仅在 Claude Code 提供访问权限时显示 Mythos 5.2

## 0.15.3 - 2026-11-06

### 修复

- 修复了 iOS 26 及更高版本中打开或收起键盘时聊天内容变模糊的问题 ([#8918](https://github.com/getpaseo/paseo/pull/8918)，贡献者：[@dgreensp](https://github.com/dgreensp))

## 0.15.2 - 2026-11-05

### 新增

- 在 Paseo 桌面版和网页版新增首次运行引导，依次带新用户设置主题、提供商、项目、Agent 编排和移动端应用，并可通过“设置 → 通用 → Show setup again”重新打开 ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- 在引导的“项目”步骤中，根据你运行过 Claude Code、Codex、OpenCode 或 Pi 的文件夹推荐项目 ([#8363](https://github.com/getpaseo/paseo/pull/8363))

### 改进

- 将主题选择器改为带各主题预览的图块网格 ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- 将“提供商”设置中的“Loading…”文字替换为骨架占位行 ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- 将控件统一为两种尺寸：默认控件在桌面端高 32px、在手机上高 44px，紧凑控件高 28px ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- 将首次启动改为从加载界面直接进入引导，不再先显示空白的主页 ([#8824](https://github.com/getpaseo/paseo/pull/8824))
- 将桌面端和网页版的对话框改为约 160 毫秒的淡入 ([#8824](https://github.com/getpaseo/paseo/pull/8824))
- 将弹窗和面板的背景改为与屏幕背景一致 ([#8363](https://github.com/getpaseo/paseo/pull/8363))
- 将“设置”各分区的文档链接改为分区标题旁的 `Label ↗` 链接 ([#8363](https://github.com/getpaseo/paseo/pull/8363))

## 0.15.1 - 2026-11-05

### 修复

- 修复终端工作进程无法读取自身进程标识时 daemon 无法启动的问题；此前在 Windows PowerShell 5.1 无法运行 `Get-CimInstance` 的 Windows 机器上，Paseo 桌面版因此没有可用的 daemon ([#8810](https://github.com/getpaseo/paseo/pull/8810))

## 0.15.0 - 2026-11-03

daemon 重启后，终端中的程序继续运行。开启 Agent 恢复后，被中断的 Agent 会在原有会话中恢复工作。

移动端终端采用原生渲染，并提供可拖动的文本选择手柄。重新连接时最多恢复 10,000 行终端历史。

worktree 初始化支持复制被忽略的文件，并在 Agent 启动前使用插件指定的位置。

### 新增

- 点击回复中的已知 Agent 命令，将其插入 Composer 草稿 ([#8371](https://github.com/getpaseo/paseo/pull/8371))
- 复用已运行的 OpenCode v2 服务 ([#7435](https://github.com/getpaseo/paseo/pull/7435)，贡献者：[@mcowger](https://github.com/mcowger))
- 让终端中的程序在 daemon 重启、崩溃和支持的更新过程中继续运行 ([#7644](https://github.com/getpaseo/paseo/pull/7644), [#8155](https://github.com/getpaseo/paseo/pull/8155)，贡献者：[@sebastianarena](https://github.com/sebastianarena))
- 新增可选设置，在主机重启后于原有会话中恢复被中断的 Agent ([#8127](https://github.com/getpaseo/paseo/pull/8127), [#8619](https://github.com/getpaseo/paseo/pull/8619)，贡献者：[@coolwindX](https://github.com/coolwindX), [@suntianc](https://github.com/suntianc))
- 在 iOS 和 Android 终端中新增可拖动的文本选择手柄 ([#8348](https://github.com/getpaseo/paseo/pull/8348))
- 让手机和平板遵循系统屏幕旋转设置 ([#8256](https://github.com/getpaseo/paseo/pull/8256)，贡献者：[@magiclaw](https://github.com/magiclaw), [@yzim](https://github.com/yzim))
- 通过 `.worktreeinclude` 选择要复制到新 worktree 的被忽略文件，在初始化和 Agent 启动前完成复制 ([#8100](https://github.com/getpaseo/paseo/pull/8100)，贡献者：[@cprecioso](https://github.com/cprecioso))
- 让 daemon 的网络请求支持 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY` ([#8177](https://github.com/getpaseo/paseo/pull/8177))
- 仅在显示用量时查询用量，并提供主机设置以完全关闭用量查询 ([#8181](https://github.com/getpaseo/paseo/pull/8181))

### 改进

- 更换移动端终端文本渲染方式，让中日韩字符、表情符号、带样式文本和光标对齐终端列 ([#8336](https://github.com/getpaseo/paseo/pull/8336), [#8375](https://github.com/getpaseo/paseo/pull/8375))
- 重新连接时恢复设置指定的终端回滚历史，最多保留 10,000 行 ([#8282](https://github.com/getpaseo/paseo/pull/8282)，贡献者：[@DrakenKor](https://github.com/DrakenKor), [@lennartschoch](https://github.com/lennartschoch))
- 导入或重新打开 Codex 会话时加载分页历史 ([#8171](https://github.com/getpaseo/paseo/pull/8171)，贡献者：[@dundunHa](https://github.com/dundunHa), [@hr95savage](https://github.com/hr95savage))
- 重新打开已有缓存的 Codex 聊天时，不再重复读取并保留未使用的历史副本 ([#8132](https://github.com/getpaseo/paseo/pull/8132))
- 将 daemon 的大型响应拆分为多个 relay 帧，避免达到单帧限制时断开连接 ([#8302](https://github.com/getpaseo/paseo/pull/8302))
- 向应用发送聊天条目前截断超大内容，包括大型工具结果和内嵌数据 ([#8274](https://github.com/getpaseo/paseo/pull/8274))
- 在子 Agent 自己的面板中显示活动，不再在父 Agent 的工具卡片中重复显示 ([#8276](https://github.com/getpaseo/paseo/pull/8276))
- 在更精确的倒计时旁显示用量限制的具体重置时间 ([#8162](https://github.com/getpaseo/paseo/pull/8162))

### 插件

- 修复了插件会话回退后已丢弃的消息重新出现的问题 ([#8368](https://github.com/getpaseo/paseo/pull/8368)，贡献者：[@mcowger](https://github.com/mcowger), [@omercnet](https://github.com/omercnet))
- 通过缩小客户端代码包并在重连和应用启动时复用缓存，减少插件下载量 ([#8040](https://github.com/getpaseo/paseo/pull/8040), [#8076](https://github.com/getpaseo/paseo/pull/8076)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 在主机暂时断开连接期间保留插件页面和本地状态 ([#8105](https://github.com/getpaseo/paseo/pull/8105)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 让插件通过 `worktree.create.before` 指定 worktree 的位置和创建选项 ([#8117](https://github.com/getpaseo/paseo/pull/8117)，贡献者：[@mcowger](https://github.com/mcowger))
- 新增 `server.addHook`，并在工作区初始化和 Agent 启动前等待 `worktree.create.after` hook 完成 ([#8081](https://github.com/getpaseo/paseo/pull/8081))
- 释放多余的插件流式快照，不再将其保留到会话结束 ([#7675](https://github.com/getpaseo/paseo/pull/7675)，贡献者：[@suntianc](https://github.com/suntianc))

### 修复

- 修复了无法将 Claude 会话回退到运行过程中发送的消息的问题 ([#8372](https://github.com/getpaseo/paseo/pull/8372)，贡献者：[@tieo](https://github.com/tieo))
- 修复了重新打开会话后恢复 Claude 子 Agent 时出现重复行和回复缺失的问题 ([#8408](https://github.com/getpaseo/paseo/pull/8408)，贡献者：[@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev))
- 修复了未发送提示词的 Codex Agent 在运行时重新打开后无法使用的问题 ([#8393](https://github.com/getpaseo/paseo/pull/8393)，贡献者：[@babo-jeonguk](https://github.com/babo-jeonguk))
- 修复了刚开始运行的 Agent 在创建后立即显示为已完成的问题 ([#8396](https://github.com/getpaseo/paseo/pull/8396)，贡献者：[@luoph](https://github.com/luoph))
- 修复了 ACP 启动进程退出后仍等待超时而未及时报告错误的问题 ([#8384](https://github.com/getpaseo/paseo/pull/8384)，贡献者：[@Peanut-HZM](https://github.com/Peanut-HZM))
- 修复了命令分批到达时新 ACP Agent 的技能列表不完整的问题 ([#8387](https://github.com/getpaseo/paseo/pull/8387)，贡献者：[@Peanut-HZM](https://github.com/Peanut-HZM))
- 修复了目录订阅释放后侧栏标题和状态停止更新的问题 ([#8403](https://github.com/getpaseo/paseo/pull/8403)，贡献者：[@ragokan](https://github.com/ragokan))
- 在折叠的侧栏分组中保持当前工作区可见 ([#8395](https://github.com/getpaseo/paseo/pull/8395)，贡献者：[@0xroylee](https://github.com/0xroylee))
- 修复了聊天中的相对链接未打开嵌套仓库中的文件而指向不存在文件的问题 ([#8361](https://github.com/getpaseo/paseo/pull/8361)，贡献者：[@apple-ouyang](https://github.com/apple-ouyang))
- 在直接连接的主机字段中支持 host:port 和粘贴的 URL ([#8223](https://github.com/getpaseo/paseo/pull/8223)，贡献者：[@DaydreamCoding](https://github.com/DaydreamCoding))
- 修复了非 Mac 键盘通过普通 HTTP 访问网页终端时 Ctrl+V 无法粘贴的问题 ([#8230](https://github.com/getpaseo/paseo/pull/8230)，贡献者：[@DaydreamCoding](https://github.com/DaydreamCoding))
- 停止在历史加载失败后反复重新打开 Provider，可在聊天中手动重试 ([#8278](https://github.com/getpaseo/paseo/pull/8278))
- 修复了 Paseo 添加自身启动设置时丢弃 Claude 设置文件的问题 ([#8148](https://github.com/getpaseo/paseo/pull/8148)，贡献者：[@yayugu](https://github.com/yayugu))
- 修复了引导消息替换尚在启动的轮次并丢失原始提示词的问题 ([#6192](https://github.com/getpaseo/paseo/pull/6192))
- 修复了 Pi 工具结果中的图片在流式输出和重新打开聊天后缺失的问题 ([#8280](https://github.com/getpaseo/paseo/pull/8280)，贡献者：[@duyiliu](https://github.com/duyiliu))
- 修复了 `edxeth/pi-subagents` 子 Agent 完成后仍显示为工作中的问题 ([#8176](https://github.com/getpaseo/paseo/pull/8176)，贡献者：[@Zeno2019](https://github.com/Zeno2019))
- 修复了重新打开会话后的 Claude 后台子 Agent 状态 ([#6259](https://github.com/getpaseo/paseo/pull/6259))
- 修复了复用的插件子 Agent 开始新任务时仍显示上次已完成状态的问题 ([#8080](https://github.com/getpaseo/paseo/pull/8080)，贡献者：[@bccy](https://github.com/bccy))
- 修复了使用 `ollama` 等保留名称的自定义 Codex Provider ([#6954](https://github.com/getpaseo/paseo/pull/6954)，贡献者：[@mr860819](https://github.com/mr860819))
- 修复了 MiniMax Code 目录命令无法选定可执行文件的问题 ([#8201](https://github.com/getpaseo/paseo/pull/8201)，贡献者：[@Peanut-HZM](https://github.com/Peanut-HZM))
- 修复了 Android 应用在后台折叠或展开后保留错误布局的问题 ([#8285](https://github.com/getpaseo/paseo/pull/8285))
- 修复了 Android 屏幕旋转后工作区布局和顶栏渐变保留旧尺寸的问题 ([#8349](https://github.com/getpaseo/paseo/pull/8349), [#8377](https://github.com/getpaseo/paseo/pull/8377))
- 修复了 iOS 和 Android 手机聊天中重新连接和更新状态被顶栏遮挡的问题 ([#8568](https://github.com/getpaseo/paseo/pull/8568))
- 修复了删除 Agent 后，另一个窗口留下无法关闭的标签页的问题 ([#8248](https://github.com/getpaseo/paseo/pull/8248)，贡献者：[@loganmeyer](https://github.com/loganmeyer))
- 修复了窗口隐藏期间切换主题后，聊天文本保留旧主题颜色的问题 ([#8199](https://github.com/getpaseo/paseo/pull/8199)，贡献者：[@Nurshot](https://github.com/Nurshot), [@dansabin](https://github.com/dansabin))
- 修复了网页菜单加载内容后跳回加载时尺寸的问题 ([#8180](https://github.com/getpaseo/paseo/pull/8180)，贡献者：[@babo-jeonguk](https://github.com/babo-jeonguk))
- 修复了拖动分隔线时，分隔线偏离指针的问题 ([#6011](https://github.com/getpaseo/paseo/pull/6011))
- 修复了原生文件监听器启动延迟导致 Git 更新未被监听的问题 ([#8107](https://github.com/getpaseo/paseo/pull/8107))
- 修复了内置 skill 参数未正确传递给 Codex 和 Pi 的问题 ([#8252](https://github.com/getpaseo/paseo/pull/8252)，贡献者：[@AspireOne](https://github.com/AspireOne))

### 说明

- 首次从 0.14.0 升级时仍会关闭终端；安装新 daemon 后才支持保留终端，Windows 桌面应用升级仍会关闭终端
- Agent 恢复默认关闭；在主机设置 → Agent 中开启 **重启后恢复智能体**，即可发送 `Resume working.` 或自定义提示词
- 降级到 0.14.0 前，请恢复备份的 `config.json`，或删除已保存的 Agent 恢复和用量查询设置

## 0.14.0 - 2026-10-29

插件现在可以为单个 Agent 添加工具，并在会话打开时配置其 MCP 服务器。

已完成的对话轮次可以折叠为摘要，也可以展开查看完整对话。

语音设置现在支持配置语音服务商并一键下载本地模型，包括可用于中文听写的 SenseVoice 和 Whisper。语音模式现在需要主动开启。

### 新增

- 插件现在可以为特定 Agent 提供工具 ([#7938](https://github.com/getpaseo/paseo/pull/7938))
- 新增“聊天显示”设置，可将工具调用分组或折叠已完成的对话轮次 ([#7785](https://github.com/getpaseo/paseo/pull/7785), [#7990](https://github.com/getpaseo/paseo/pull/7990), [#8026](https://github.com/getpaseo/paseo/pull/8026), [#8042](https://github.com/getpaseo/paseo/pull/8042), [#8109](https://github.com/getpaseo/paseo/pull/8109) by [@akaready](https://github.com/akaready), [@Dey11](https://github.com/Dey11), [@Sebeb](https://github.com/Sebeb), [@Waishnav](https://github.com/Waishnav))
- 插件现在可以在每次打开 Agent 会话时添加 MCP 服务器 ([#7983](https://github.com/getpaseo/paseo/pull/7983))
- 语音设置新增可下载的本地语音模型，支持使用 SenseVoice 和 Whisper 进行中文听写 ([#7295](https://github.com/getpaseo/paseo/pull/7295))
- 新增 Enter 或 ⌘/Ctrl+Enter 发送消息的快捷键选项 ([#5503](https://github.com/getpaseo/paseo/pull/5503) by [@lukelabonte](https://github.com/lukelabonte))
- 新增在网页和桌面端的空 Composer 中按上下键回顾已发送消息 ([#7710](https://github.com/getpaseo/paseo/pull/7710))
- 新增长按发送按钮排队发送或立即发送消息 ([#7897](https://github.com/getpaseo/paseo/pull/7897) by [@bjspi](https://github.com/bjspi))
- 新增按项目记忆编辑器的功能，macOS 支持 Xcode ([#7898](https://github.com/getpaseo/paseo/pull/7898) by [@kinoroy](https://github.com/kinoroy))

### 改进

- 符合条件的 Agent 运行时空闲一小时后释放，下次发送提示词时恢复已保存的会话 ([#7782](https://github.com/getpaseo/paseo/pull/7782))
- 在子 Agent 窗格中新增返回父 Agent 的链接 ([#7784](https://github.com/getpaseo/paseo/pull/7784))
- 在手机上从子 Agent 列表打开子 Agent 时直接替换列表，点按“返回”可回到列表 ([#8093](https://github.com/getpaseo/paseo/pull/8093))
- 问题卡片新增可点击链接和可选中的描述文本 ([#7419](https://github.com/getpaseo/paseo/pull/7419) by [@NoSync](https://github.com/NoSync))
- 减少网页端长会话导入列表的操作卡顿 ([#7872](https://github.com/getpaseo/paseo/pull/7872) by [@royenheart](https://github.com/royenheart))
- 增大手机上项目和工作区菜单按钮的点击区域 ([#7928](https://github.com/getpaseo/paseo/pull/7928))
- 隐藏的聊天不再渲染收到的文本更新 ([#7901](https://github.com/getpaseo/paseo/pull/7901))
- 减少大型 diff 高亮和自动换行时的卡顿 ([#8006](https://github.com/getpaseo/paseo/pull/8006), [#7945](https://github.com/getpaseo/paseo/pull/7945))
- 减少打开和分页加载大型 Claude 和 OMP 历史时的 daemon 卡顿 ([#7789](https://github.com/getpaseo/paseo/pull/7789), [#7940](https://github.com/getpaseo/paseo/pull/7940), [#7948](https://github.com/getpaseo/paseo/pull/7948), [#7958](https://github.com/getpaseo/paseo/pull/7958) by [@ragokan](https://github.com/ragokan))
- 减少插件构建、图片处理和重新加载配置时的 daemon 卡顿 ([#7967](https://github.com/getpaseo/paseo/pull/7967), [#7954](https://github.com/getpaseo/paseo/pull/7954), [#7959](https://github.com/getpaseo/paseo/pull/7959))
- 减少刷新工作区和项目时由文件系统操作造成的阻塞 ([#7941](https://github.com/getpaseo/paseo/pull/7941), [#7943](https://github.com/getpaseo/paseo/pull/7943), [#7944](https://github.com/getpaseo/paseo/pull/7944))

### 修复

- 修复共享 WebGL 纹理图集变化时终端字符显示错误的问题 ([#8013](https://github.com/getpaseo/paseo/pull/8013) by [@donghyeonan](https://github.com/donghyeonan))
- 修复手机启动时没有打开聊天的已恢复工作区停留在加载状态的问题 ([#7918](https://github.com/getpaseo/paseo/pull/7918))
- 修复已恢复的 Agent 标签出现在无关工作区中的问题 ([#7956](https://github.com/getpaseo/paseo/pull/7956) by [@odoo-mvds](https://github.com/odoo-mvds))
- 修复后台 Git 拉取弹出凭据提示的问题 ([#8019](https://github.com/getpaseo/paseo/pull/8019))
- 修复 SSH 隧道失败时未处理的 EPIPE 导致调用方崩溃的问题 ([#7876](https://github.com/getpaseo/paseo/pull/7876))
- 修复 Windows 短暂文件锁导致原子保存失败的问题 ([#7955](https://github.com/getpaseo/paseo/pull/7955))
- 修复 ACP 终端产生大量输出时阻塞 daemon 的问题 ([#7953](https://github.com/getpaseo/paseo/pull/7953) by [@bbtfr](https://github.com/bbtfr))
- 修复 Pi 手动压缩上下文期间发送消息直接失败而不等待的问题 ([#7848](https://github.com/getpaseo/paseo/pull/7848) by [@itssimon](https://github.com/itssimon))
- 修复轮次重叠时较晚的工具更新产生重复行的问题 ([#8010](https://github.com/getpaseo/paseo/pull/8010) by [@luoph](https://github.com/luoph))
- 修复插件 ACP 推理和回复的消息 ID 相同时，推理内容混入回复的问题 ([#7272](https://github.com/getpaseo/paseo/pull/7272) by [@cncolder](https://github.com/cncolder))
- 修复工作区外的文件夹链接使 Files 显示访问错误的问题 ([#7726](https://github.com/getpaseo/paseo/pull/7726) by [@jtomaszewski](https://github.com/jtomaszewski))
- 修复手机上命令建议与不断增高的 Composer 重叠的问题 ([#7910](https://github.com/getpaseo/paseo/pull/7910))
- 修复 Markdown 裸链接丢失端口或在路径冒号处截断的问题 ([#7859](https://github.com/getpaseo/paseo/pull/7859) by [@mariotaku](https://github.com/mariotaku))
- 修复强调、链接和标题中行内代码的字号问题 ([#7889](https://github.com/getpaseo/paseo/pull/7889), [#8088](https://github.com/getpaseo/paseo/pull/8088))
- 修复宽度 600–719 的停靠布局使用紧凑导航尺寸、设置详情面板过窄的问题 ([#8052](https://github.com/getpaseo/paseo/pull/8052) by [@zeyugao](https://github.com/zeyugao))
- 修复切换设置页面时丢失已选主机或侧栏滚动位置的问题 ([#7893](https://github.com/getpaseo/paseo/pull/7893), [#7899](https://github.com/getpaseo/paseo/pull/7899) by [@bingqilinweimaotai](https://github.com/bingqilinweimaotai), [@wangnan0916](https://github.com/wangnan0916))
- 修复 OpenCode v2 子 Agent 行缺少模型和 token 详情的问题 ([#7799](https://github.com/getpaseo/paseo/pull/7799) by [@Davnn1](https://github.com/Davnn1))
- 修复离开聊天后文件链接提示仍遮挡预览的问题 ([#7842](https://github.com/getpaseo/paseo/pull/7842))
- 修复模型发现错误信息紧贴模型选择器边缘的问题 ([#8039](https://github.com/getpaseo/paseo/pull/8039) by [@ilteoood](https://github.com/ilteoood))
- 修复模型选择器在打开设置后仍然显示的问题 ([#7783](https://github.com/getpaseo/paseo/pull/7783) by [@ragokan](https://github.com/ragokan))

### 说明

- 语音模式默认关闭，可在语音设置中启用
- 如果通过环境变量选择 OpenAI 语音，请将仅保存在旧版 `providers.openai` 中的密钥和服务地址移至语音设置
- 降级至 0.13.2 前，请恢复备份的 `config.json` 或转换 0.14.0 保存的语音凭据和空闲清理设置
- 安装可选的 [Claude Code entrypoint 插件](https://paseo.sh/plugins/getpaseo/claude-code-entrypoint-env)，即可使用 `CLAUDE_CODE_ENTRYPOINT=Paseo` 启动 Claude 会话；这是针对订阅额度消耗过快问题的社区变通方案 ([#7976](https://github.com/getpaseo/paseo/pull/7976), [#8164](https://github.com/getpaseo/paseo/pull/8164) by [@david828019-oss](https://github.com/david828019-oss))

## 0.13.2 - 2026-10-26

### 修复

- 修复 Android 对已卸载视图反复抛出动画异常的问题 ([#7907](https://github.com/getpaseo/paseo/pull/7907))
- 修复 Android 应用进入后台后动画运行循环仍持续执行的问题 ([#7914](https://github.com/getpaseo/paseo/pull/7914))
- 修复 Android 在流式更新时反复测量已完成聊天消息的问题 ([#7914](https://github.com/getpaseo/paseo/pull/7914))
- 修复底部面板关闭后仍保留窗口尺寸监听器的问题 ([#7914](https://github.com/getpaseo/paseo/pull/7914))

## 0.13.1 - 2026-10-26

### 修复

- 修复开启“显示后台工作区”且项目包含至少八个工作区时的启动崩溃（[#7896](https://github.com/getpaseo/paseo/pull/7896)，由 [@budivoogt](https://github.com/budivoogt) 贡献）

## 0.13.0 - 2026-10-24

折叠屏手机布局、可将工作委派给其他机器的 Agent、插件文件面板，以及插件翻译。

将你的 daemon 连接到另一台机器，然后让 Agent 把工作委派过去：

```sh
paseo host add 192.168.1.20:6767 --label studio
paseo host add 'ssh://me@build-box' --label build-box
paseo host add 'relay://...' --label laptop
```

### 新增

- 新增对 iPhone Duo 等折叠屏手机的支持，展开后切换到宽屏布局 ([#7424](https://github.com/getpaseo/paseo/pull/7424), [#7705](https://github.com/getpaseo/paseo/pull/7705))
- 新增已连接主机，Agent 可以在其他机器上创建、提示和监控 Agent，并在 Subagents 中查看它们 ([#7370](https://github.com/getpaseo/paseo/pull/7370), [#7593](https://github.com/getpaseo/paseo/pull/7593))
- 新增简体中文版 paseo.sh，地址为 [paseo.sh/zh-CN](https://paseo.sh/zh-CN) ([#7373](https://github.com/getpaseo/paseo/pull/7373))
- Changes 窗格新增 All changes 并设为默认，在一个 diff 中显示自分支基点以来已提交和未提交的工作 ([#7576](https://github.com/getpaseo/paseo/pull/7576))
- 如果进入 Plan 前开启了 Auto，Claude 计划审批新增 Implement with Auto mode ([#7453](https://github.com/getpaseo/paseo/pull/7453))
- 新增在终端中粘贴图片和拖放文件，Claude Code、Codex 等 Agent TUI 可以读取它们，远程主机同样适用 ([#3795](https://github.com/getpaseo/paseo/pull/3795) by [@gerardbalaoro](https://github.com/gerardbalaoro))

### 改进

- 侧边栏工作区改为按“创建时间”排序，可在“显示”→“排序”中选择“最近提示词”或“手动” ([#7635](https://github.com/getpaseo/paseo/pull/7635), [#7771](https://github.com/getpaseo/paseo/pull/7771))
- 侧边栏中较长的项目分组现在显示七个工作区，以及所有需要处理或正在运行的工作区，其余的可通过“显示更多”查看 ([#7635](https://github.com/getpaseo/paseo/pull/7635))
- Command Center 中的 Agent 和工作区结果现在显示与标签页和侧边栏相同的图标和状态 ([#7690](https://github.com/getpaseo/paseo/pull/7690))
- 手动元数据生成现在只使用你选择的模型，不再回退到默认模型 ([#7611](https://github.com/getpaseo/paseo/pull/7611))
- 新建工作区中的 Host 字段现在始终显示，其菜单末尾为 Add host ([#7580](https://github.com/getpaseo/paseo/pull/7580))
- Explorer 在手机、平板和桌面上使用相同的标签页和启动器 ([#7424](https://github.com/getpaseo/paseo/pull/7424))
- 手机上的 Explorer 标签页保留完整标签并可滚动，关闭操作移到了长按菜单中 ([#7589](https://github.com/getpaseo/paseo/pull/7589))
- 如果 daemon 设置了密码，relay 连接现在需要该密码；请重新添加保存时未带密码的 relay 主机 ([#7668](https://github.com/getpaseo/paseo/pull/7668) by [@nickmaglowsch](https://github.com/nickmaglowsch))
- 在手机上取消搜索、导入会话或添加项目时，侧边栏保持打开 ([#7693](https://github.com/getpaseo/paseo/pull/7693))
- 已固定版本的 ACP Agent 更新到最新版本 ([#7781](https://github.com/getpaseo/paseo/pull/7781) by [@JunWeiUp](https://github.com/JunWeiUp), [@LouisDeconinck](https://github.com/LouisDeconinck))
- 移除了旧版终端渲染器；iOS 和 Android 始终使用原生终端渲染器 ([#7639](https://github.com/getpaseo/paseo/pull/7639))
- 用量行现在用应用的语言说明百分比是已用还是剩余 ([#7376](https://github.com/getpaseo/paseo/pull/7376) by [@michaelmwu](https://github.com/michaelmwu))
- Agent 的报告和完成通知现在合并为一条消息发送给父 Agent ([#7561](https://github.com/getpaseo/paseo/pull/7561))
- 不再向未显示该工作区 Setup 面板的应用发送工作区的 Setup 输出 ([#7407](https://github.com/getpaseo/paseo/pull/7407), [#7473](https://github.com/getpaseo/paseo/pull/7473))
- iOS 和 Android 上隐藏面板中的状态环动画现在会暂停 ([#7423](https://github.com/getpaseo/paseo/pull/7423) by [@peterkeen](https://github.com/peterkeen))
- 应用启动时只加载所选语言的翻译，减少了启动工作量 ([#7410](https://github.com/getpaseo/paseo/pull/7410) by [@colonelpanic8](https://github.com/colonelpanic8))
- 工作区布局未变化时不再重复保存 ([#7358](https://github.com/getpaseo/paseo/pull/7358) by [@colonelpanic8](https://github.com/colonelpanic8))

### 插件

- 新增[文件面板](https://paseo.sh/zh-CN/docs/plugins/reference#file-panels)，插件可以在文件标签页中打开匹配的文件，例如 PDF 查看器或富文本 Markdown 编辑器 ([#7411](https://github.com/getpaseo/paseo/pull/7411), [#7366](https://github.com/getpaseo/paseo/pull/7366), [#7614](https://github.com/getpaseo/paseo/pull/7614))
- 新增 `useTabState`，用于保存每个标签页的面板状态并在重新加载后恢复，并新增 `addAgentPanel`；工作区、Agent 和文件面板共用 `workspaceId`、`params`、`revision` 和 `tab` 属性 ([#7685](https://github.com/getpaseo/paseo/pull/7685))
- 新增[插件翻译](https://paseo.sh/zh-CN/docs/plugins/reference#runtime-translations)，插件内容和标签会跟随应用的语言 ([#7478](https://github.com/getpaseo/paseo/pull/7478))
- 新增插件列表翻译，可通过 `paseo-plugin.json` 中的 `translations` 和 `OVERVIEW.zh-CN.md` 提供 ([#7373](https://github.com/getpaseo/paseo/pull/7373))
- `@getpaseo/plugin/client/ui` 新增 `Markdown`，可使用 Paseo 的渲染器渲染 Markdown ([#7579](https://github.com/getpaseo/paseo/pull/7579))
- 所有插件 `icon` 新增对内联 SVG 和组件图标的支持 ([#7368](https://github.com/getpaseo/paseo/pull/7368))
- 所有插件 UI 导入改为 `@getpaseo/plugin/client/ui`；原入口（包括 `useRevealedText`）仍可使用，但已弃用 ([#7474](https://github.com/getpaseo/paseo/pull/7474), [#7780](https://github.com/getpaseo/paseo/pull/7780) by [@luoph](https://github.com/luoph), [@RRD-dev](https://github.com/RRD-dev), [@mcowger](https://github.com/mcowger))
- 弃用面板的 `context` 和 `agentId` 属性，以及 `addWorkspacePanel` 的 `context` 字段；请改用 `params.agentId` 和 `addAgentPanel` ([#7685](https://github.com/getpaseo/paseo/pull/7685))
- turn-ended hook 现在发送空的 `timeline`；请改用 `timeline.refetch` 获取最近的历史记录 ([#7477](https://github.com/getpaseo/paseo/pull/7477))
- 修复了插件标题栏按钮在手机和窄窗口中不显示的问题；它们现在显示在工作区的 ··· 菜单中 ([#7630](https://github.com/getpaseo/paseo/pull/7630))
- 修复了重新打开的 ACP 插件 Agent 聊天为空的问题 ([#7717](https://github.com/getpaseo/paseo/pull/7717) by [@nistream](https://github.com/nistream))
- 修复了 notification 时间线转换器加载失败并报错 "invalid item type: notification" 的问题 ([#7582](https://github.com/getpaseo/paseo/pull/7582) by [@Gavinchen92](https://github.com/Gavinchen92))

### 修复

- 修复了 daemon 重启后 Agent 仍显示为运行中的问题 ([#7573](https://github.com/getpaseo/paseo/pull/7573))
- 修复了 daemon 重启后父 Agent 收不到 `notifyOnFinish` 子 Agent 通知的问题 ([#7683](https://github.com/getpaseo/paseo/pull/7683))
- 修复了打开大型 Claude 会话时聊天为空或 daemon 崩溃的问题 ([#7431](https://github.com/getpaseo/paseo/pull/7431) by [@ZouYusheng](https://github.com/ZouYusheng))
- 修复了 Claude 历史记录较大时导入会话导致 daemon 崩溃的问题 ([#7626](https://github.com/getpaseo/paseo/pull/7626) by [@lanej](https://github.com/lanej))
- 修复了直连断开后主机停留在错误状态、不切换到已保存的 relay 连接的问题 ([#7616](https://github.com/getpaseo/paseo/pull/7616) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了 iOS 上点击通知打开过期工作区，以及 Android 每次重新打开应用都会再次打开通知对应 Agent 的问题 ([#7612](https://github.com/getpaseo/paseo/pull/7612) by [@kassamkhoja](https://github.com/kassamkhoja))
- 修复了应用重新连接后侧边栏中的 PR 状态和检查消失的问题 ([#7638](https://github.com/getpaseo/paseo/pull/7638))
- 修复了没有应用显示工作区时，工作区 diff 统计和已合并 PR 的自动归档不更新的问题 ([#7681](https://github.com/getpaseo/paseo/pull/7681))
- 修复了 iPhone 上 `/` 和 `@` 选择器遮挡输入框、并把最佳匹配项藏在键盘后面的问题 ([#7679](https://github.com/getpaseo/paseo/pull/7679) by [@masz77](https://github.com/masz77))
- 修复了在手机上重新打开标记为未读的工作区后 Agent 一直加载的问题 ([#7608](https://github.com/getpaseo/paseo/pull/7608))
- 修复了新工作区的置顶或标题在下次更新前从侧边栏消失的问题 ([#7758](https://github.com/getpaseo/paseo/pull/7758) by [@stv1024](https://github.com/stv1024))
- 修复了 daemon 重启后 Claude 后台命令通知出现两次的问题 ([#7737](https://github.com/getpaseo/paseo/pull/7737))
- 修复了使用 OpenAI 兼容语音服务时语音回复跳过后续句子的问题 ([#7756](https://github.com/getpaseo/paseo/pull/7756) by [@grueneisfabian](https://github.com/grueneisfabian))
- 修复了 Cursor 用量将赠送额度消费显示为超额、而不是配额百分比的问题 ([#7778](https://github.com/getpaseo/paseo/pull/7778) by [@kbitz](https://github.com/kbitz), [@stackia](https://github.com/stackia))
- 修复了 Android 平板任务栏遮挡侧边栏中添加项目、主机、帮助和设置的问题 ([#7768](https://github.com/getpaseo/paseo/pull/7768))
- 修复了滚动时 Command Center 跳回所选结果的问题 ([#7688](https://github.com/getpaseo/paseo/pull/7688))
- 修复了导入或恢复的聊天中 Claude 系统上下文显示为助手消息的问题 ([#7590](https://github.com/getpaseo/paseo/pull/7590) by [@khevamann](https://github.com/khevamann), [@rogerluan](https://github.com/rogerluan))
- 修复了应用加载后立即离开或重新加载时已保存的工作区标签页丢失的问题 ([#7547](https://github.com/getpaseo/paseo/pull/7547))
- 修复了 Markdown 预览中的相对链接从工作区根目录而不是文档所在文件夹解析的问题 ([#7538](https://github.com/getpaseo/paseo/pull/7538))
- 修复了 Android 上更改字体大小后添加图片失败并提示“选择图片失败”的问题 ([#7546](https://github.com/getpaseo/paseo/pull/7546) by [@RRD-dev](https://github.com/RRD-dev), [@idoyana](https://github.com/idoyana), [@luoph](https://github.com/luoph))
- 修复了 Android 上弹出框、提示和上下文菜单在触发元素下方偏移一个状态栏高度打开的问题 ([#7589](https://github.com/getpaseo/paseo/pull/7589))
- 修复了浅色主题中当前 Explorer 标签页不可见的问题 ([#7589](https://github.com/getpaseo/paseo/pull/7589))
- 修复了 Android 上不受信任的证书显示 "Host not found"、无法解析的主机名显示 TLS 建议的问题 ([#7429](https://github.com/getpaseo/paseo/pull/7429), [#7701](https://github.com/getpaseo/paseo/pull/7701))
- 修复了 Android 上键盘遮挡已聚焦的设置字段的问题 ([#7362](https://github.com/getpaseo/paseo/pull/7362))
- 修复了紧凑 Changes 菜单中 Pull 或 Push 出现两次的问题 ([#7355](https://github.com/getpaseo/paseo/pull/7355) by [@az33zy](https://github.com/az33zy))
- 修复了“跳转到标签”和“跳转到 workspace”可以保存不以数字结尾的快捷键的问题 ([#7365](https://github.com/getpaseo/paseo/pull/7365))
- 修复了 `paseo agent archive` 对前 200 个之后的 Agent 报告 `AGENT_NOT_FOUND` 的问题 ([#7535](https://github.com/getpaseo/paseo/pull/7535) by [@L4XB](https://github.com/L4XB), [@hteo1337](https://github.com/hteo1337))
- 修复了读取历史记录后已归档的 Agent 重新出现在 MCP `list_agents` 中的问题 ([#7532](https://github.com/getpaseo/paseo/pull/7532) by [@thomasvan](https://github.com/thomasvan))
- 修复了使用 `notifyOnFinish` 创建的分离 Agent 从不通知其创建者的问题 ([#7528](https://github.com/getpaseo/paseo/pull/7528) by [@thomasvan](https://github.com/thomasvan))
- 修复了 OpenCode Agent 被告知 `notifyOnFinish` 默认关闭的问题 ([#7383](https://github.com/getpaseo/paseo/pull/7383) by [@gszep](https://github.com/gszep))
- 修复了恢复被拒绝时 Pi 子 Agent 行仍显示为运行中的问题 ([#7369](https://github.com/getpaseo/paseo/pull/7369))
- 修复了 Android 源码构建下载第二个 NDK 的问题 ([#7403](https://github.com/getpaseo/paseo/pull/7403) by [@dwyanewang](https://github.com/dwyanewang))
- 修复了 Nix 包将许可证报告为 AGPL 而不是 Apache-2.0 的问题 ([#7415](https://github.com/getpaseo/paseo/pull/7415))

## 0.12.0 - 2026-10-19

后台工作区、新的 Markdown 渲染器（手机上可跨段落选择文本）、重新设计的手机布局，以及超过 120 项修复。

**升级前须知**：`paseo run --background` 已弃用，请改用 `--no-wait`；当 daemon 在 15 秒内未确认时，`paseo permit allow` 和 `deny` 现在会以非零状态退出

### 新增

- 新增后台工作区，除非开启 Show background，否则不会显示在侧边栏中 ([#5039](https://github.com/getpaseo/paseo/pull/5039), [#7141](https://github.com/getpaseo/paseo/pull/7141) by [@gpambrozio](https://github.com/gpambrozio), [@marvin-ambrozio](https://github.com/marvin-ambrozio))
- 在 diff 窗格中新增 Send feedback 按钮，无需打开 Agent 的聊天即可把审查评论发送给它 ([#6455](https://github.com/getpaseo/paseo/pull/6455))
- 在手机上新增全屏 Composer ([#6531](https://github.com/getpaseo/paseo/pull/6531), [#6902](https://github.com/getpaseo/paseo/pull/6902), [#6945](https://github.com/getpaseo/paseo/pull/6945), [#6987](https://github.com/getpaseo/paseo/pull/6987), [#7130](https://github.com/getpaseo/paseo/pull/7130), [#7170](https://github.com/getpaseo/paseo/pull/7170))
- 一个 Agent 发给另一个 Agent 的消息现在会显示发送者的名称 ([#6373](https://github.com/getpaseo/paseo/pull/6373))
- 当已安装的 Claude Code 提供 Claude Mythos 5.1 时新增该模型 ([#6403](https://github.com/getpaseo/paseo/pull/6403))
- Claude 问题卡片新增选项预览 ([#6171](https://github.com/getpaseo/paseo/pull/6171) by [@gabrielgiordan](https://github.com/gabrielgiordan))
- 新增 `paseo usage`，可在 CLI 中查看账号配额、余额和重置时间 ([#6474](https://github.com/getpaseo/paseo/pull/6474))

### 改进

- iOS 和 Android 上回复中的文本选择现在可以跨越段落、标题和列表 ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- iOS 和 Android 上的代码块新增复制按钮 ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- iOS 和 Android 上较宽的 Markdown 表格现在可以横向滚动 ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- 手机布局改为浮动的标题栏 ([#6431](https://github.com/getpaseo/paseo/pull/6431))
- 手机上的 New agent 和 New terminal 移到了标签页切换器中 ([#6431](https://github.com/getpaseo/paseo/pull/6431))
- 手机上的工作区脚本移到了 ⋯ → Scripts 中，并显示正在运行的内容 ([#7122](https://github.com/getpaseo/paseo/pull/7122))
- 手机上的文件和子 Agent 改为在可关闭的底部面板中打开，子 Agent 还可以 Open as tab ([#6827](https://github.com/getpaseo/paseo/pull/6827), [#6885](https://github.com/getpaseo/paseo/pull/6885), [#6958](https://github.com/getpaseo/paseo/pull/6958))
- 手机上的 diff 评论改为在底部面板中打开，而不是在代码中嵌入编辑器 ([#6455](https://github.com/getpaseo/paseo/pull/6455))
- 手机上的 Settings 改为大图块，并分为 App 和 Host 两组 ([#7129](https://github.com/getpaseo/paseo/pull/7129))
- Command Center 现在按匹配度和最近使用对工作区和 Agent 排序，并显示时间戳、项目图标和高亮的匹配内容 ([#7277](https://github.com/getpaseo/paseo/pull/7277))
- 子 Agent 列表中每个 Paseo 子 Agent 的标题下方新增其模型、思考、模式和上下文 ([#7290](https://github.com/getpaseo/paseo/pull/7290))
- 手机上 Subagents 面板中的子 Agent 行更高了，其归档和分离按钮也使用了标准的按压高亮 ([#7364](https://github.com/getpaseo/paseo/pull/7364))
- 聊天中的 Paseo 工具调用现在以操作及其上下文开头，例如 Send message · 提示词的第一行 ([#7283](https://github.com/getpaseo/paseo/pull/7283))
- 手机上的 New workspace 表单改为全宽字段，Import session 移到了标题栏 ([#7239](https://github.com/getpaseo/paseo/pull/7239))
- 减少了回复流式输出时长聊天的渲染工作量 ([#7052](https://github.com/getpaseo/paseo/pull/7052) by [@colonelpanic8](https://github.com/colonelpanic8), [#7342](https://github.com/getpaseo/paseo/pull/7342))
- 重新打开侧边栏的速度提升约 45% ([#7157](https://github.com/getpaseo/paseo/pull/7157))
- 应用重新连接后，项目和工作区加载更快 ([#7242](https://github.com/getpaseo/paseo/pull/7242))
- 一个 Agent 通过 CLI 或 MCP 发给另一个 Agent 的消息现在会引导其正在进行的回合，而不是中断它 ([#5164](https://github.com/getpaseo/paseo/pull/5164) by [@derwells](https://github.com/derwells))
- Gitea 和 Forgejo 的 fork PR 检出现在会在分支名中包含 fork 所有者，例如 `bob/patch-1` ([#6829](https://github.com/getpaseo/paseo/pull/6829) by [@alexanderadam](https://github.com/alexanderadam))

### 插件

- 修复了导入 Paseo 协议类型的插件安装失败并提示 "Could not resolve type dependency" 的问题 ([#7023](https://github.com/getpaseo/paseo/pull/7023))
- 修复了移动应用上的插件中 `providers.waitForReady` 抛出错误的问题 ([#6760](https://github.com/getpaseo/paseo/pull/6760) by [@GeorgeR](https://github.com/GeorgeR))
- 修复了聊天大纲无法跳转到由时间线插件渲染的提示词的问题 ([#6690](https://github.com/getpaseo/paseo/pull/6690) by [@lukeRRD](https://github.com/lukeRRD))
- 修复了按 Escape 会停止正在运行的 Agent，而不是先关闭打开的插件预览的问题 ([#7110](https://github.com/getpaseo/paseo/pull/7110) by [@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- 修复了 `paseo plugin reload` 在重新加载仍在进行时因 60 秒超时而失败的问题 ([#6306](https://github.com/getpaseo/paseo/pull/6306) by [@Mtuchel](https://github.com/Mtuchel))
- 修复了插件 ACP Agent 运行期间发送的后续消息失败并提示 "Provider does not support prompt.steer" 的问题 ([#7270](https://github.com/getpaseo/paseo/pull/7270) by [@simonepri](https://github.com/simonepri))
- 修复了 Find 在时间线插件绘制的提示词文本中找不到匹配的问题 ([#7253](https://github.com/getpaseo/paseo/pull/7253) by [@a-grasso](https://github.com/a-grasso))
- 修复了重新打开聊天后，延迟加载的 Composer 插件胶囊遮挡 Copy 和 Fork 的问题 ([#7341](https://github.com/getpaseo/paseo/pull/7341) by [@sholiday](https://github.com/sholiday))

### 修复

- 修复了 iOS 回复中的列表项渲染为空白，以及调整大小或旋转后文本保持旧宽度的问题 ([#6973](https://github.com/getpaseo/paseo/pull/6973))
- 修复了插件宿主、CLI 和桌面应用运行 30 到 75 分钟后内存增长到约 1 GB 的问题 ([#6847](https://github.com/getpaseo/paseo/pull/6847) by [@babo-jeonguk](https://github.com/babo-jeonguk))
- 修复了 OpenCode v2 长时间的回复或推理流导致 daemon 内存耗尽的问题 ([#6262](https://github.com/getpaseo/paseo/pull/6262))
- 修复了已归档的 ACP Agent 每次加载时间线都会启动一个持续运行的 Provider 进程的问题 ([#6766](https://github.com/getpaseo/paseo/pull/6766) by [@apple-ouyang](https://github.com/apple-ouyang))
- 修复了过大的附件导致主机循环断开连接，而不是报告大小错误的问题 ([#6285](https://github.com/getpaseo/paseo/pull/6285))
- 修复了通过中继、SSH 或 socket 连接的主机上 Files 中的 Download 失败的问题 ([#6595](https://github.com/getpaseo/paseo/pull/6595) by [@odoo-mvds](https://github.com/odoo-mvds), [@YASICJUNWOO](https://github.com/YASICJUNWOO), [@JrDw0](https://github.com/JrDw0))
- 修复了使用自定义 Git diff 设置（例如 `color.diff=always` 或外部 diff 命令）时 Changes 不显示 diff 行的问题 ([#6536](https://github.com/getpaseo/paseo/pull/6536), [#6562](https://github.com/getpaseo/paseo/pull/6562) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了在 Appearance 中输入不完整的字体名称会破坏应用样式的问题 ([#6695](https://github.com/getpaseo/paseo/pull/6695))
- 修复了隐藏窗口没有渲染任何帧时 Linux 桌面窗口始终不出现的问题 ([#6726](https://github.com/getpaseo/paseo/pull/6726) by [@EhEo](https://github.com/EhEo))
- 修复了同一主机上另一个 Agent 正在流式输出时，打开其他 Agent 或工作区会卡住的问题 ([#7074](https://github.com/getpaseo/paseo/pull/7074) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了项目的新建工作区按钮选中第一个主机，而不是当前工作区所在主机的问题 ([#7308](https://github.com/getpaseo/paseo/pull/7308))
- 修复了在触屏浏览器中用键盘快捷键切换标签页后，Composer 仍保持聚焦的问题 ([#7352](https://github.com/getpaseo/paseo/pull/7352))
- 修复了在大型目录树上同时进行多个目录搜索时 daemon 内存耗尽的问题 ([#7265](https://github.com/getpaseo/paseo/pull/7265))
- 修复了打开多个窗格时拖动 Explorer 边缘卡顿的问题 ([#7284](https://github.com/getpaseo/paseo/pull/7284) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了 Provider 拒绝第一条提示词时，创建 Agent 显示错误和重试草稿的问题 ([#6379](https://github.com/getpaseo/paseo/pull/6379))
- 修复了主机断开时新 Agent 草稿一直停留在 "Loading…" 的问题；现在会显示 "Host is not connected" 并保留你的草稿 ([#7303](https://github.com/getpaseo/paseo/pull/7303) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了在流式回复期间重新加载聊天会在实时回复上方显示一份冻结的副本并丢失结尾的问题 ([#7256](https://github.com/getpaseo/paseo/pull/7256))
- 修复了答案发送失败时问题卡片一直转圈的问题；现在会显示错误并保留你的答案 ([#7098](https://github.com/getpaseo/paseo/pull/7098) by [@xzthemeofsss](https://github.com/xzthemeofsss))
- 修复了子 Agent 很快完成第一个回合时父 Agent 收不到完成通知的问题 ([#6008](https://github.com/getpaseo/paseo/pull/6008) by [@ahmet-izgi](https://github.com/ahmet-izgi))
- 修复了子 Agent 的任务被停止或重新加载时父 Agent 被告知子 Agent 已完成的问题 ([#6660](https://github.com/getpaseo/paseo/pull/6660) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了包含 U+2028 或 U+2029 的 Codex 聊天在 Node 24 上无法重新打开的问题 ([#5999](https://github.com/getpaseo/paseo/pull/5999) by [@grahameger](https://github.com/grahameger), [@jtsang4](https://github.com/jtsang4), [@kotusenka](https://github.com/kotusenka))
- 修复了恢复的 Codex 目标在继续执行后显示为空闲、且无法停止的问题 ([#7339](https://github.com/getpaseo/paseo/pull/7339) by [@hemaaanth](https://github.com/hemaaanth))
- 修复了 macOS 上 Add Project 的目录搜索进入 `~/Library` 后导致 daemon 挂起的问题 ([#5789](https://github.com/getpaseo/paseo/pull/5789) by [@lardissone](https://github.com/lardissone))
- 修复了保存的模式不被 Provider 提供时 New workspace 失败并提示 "Invalid mode" 的问题 ([#5847](https://github.com/getpaseo/paseo/pull/5847) by [@mcowger](https://github.com/mcowger))
- 修复了回答 OpenCode v2 的多选问题失败并提示 "Invalid answer" 的问题 ([#6149](https://github.com/getpaseo/paseo/pull/6149) by [@gammons](https://github.com/gammons))
- 修复了 OpenCode v2 Agent 上浏览器截图导致回合失败的问题 ([#6330](https://github.com/getpaseo/paseo/pull/6330))
- 修复了 OpenCode v2 Agent 收到 "HTTP 500" 而不是 Paseo 工具错误的问题 ([#6519](https://github.com/getpaseo/paseo/pull/6519))
- 修复了 OpenCode Agent 使用无效参数或未知名称调用 Paseo 工具时收到 "HTTP 500" 而不是可读错误的问题 ([#7183](https://github.com/getpaseo/paseo/pull/7183))
- 修复了 Provider 设置了 `CLAUDE_CONFIG_DIR` 时回退 Claude 对话失败并提示 "Session not found" 的问题 ([#6325](https://github.com/getpaseo/paseo/pull/6325))
- 修复了先修改正在运行的 Claude Agent 的思考级别、再修改其模式会终止其正在运行的命令的问题 ([#7179](https://github.com/getpaseo/paseo/pull/7179))
- 修复了 Provider 命令是包装脚本时需要较新 Claude Code 的 Claude 模型被隐藏的问题 ([#7209](https://github.com/getpaseo/paseo/pull/7209) by [@SulthanZahran1](https://github.com/SulthanZahran1))
- 修复了后台 Claude 子 Agent 卡片在子 Agent 工作期间（包括父 Agent 完成之后）一直为空的问题 ([#6242](https://github.com/getpaseo/paseo/pull/6242), [#7266](https://github.com/getpaseo/paseo/pull/7266))
- 修复了选择 Allow All 之后 Copilot 仍停留在 Plan 模式并拒绝编辑的问题 ([#7234](https://github.com/getpaseo/paseo/pull/7234))
- 修复了导入的 Claude Code 会话以第一条提示词而不是 `/rename` 标题作为名称的问题 ([#6930](https://github.com/getpaseo/paseo/pull/6930) by [@platanus-kr](https://github.com/platanus-kr))
- 修复了对 Claude 问题给出格式错误的答案时报告成功并丢弃该问题的问题 ([#6936](https://github.com/getpaseo/paseo/pull/6936) by [@thomasvan](https://github.com/thomasvan))
- 修复了 Cursor Agent 的上下文详情中不显示套餐用量的问题 ([#6353](https://github.com/getpaseo/paseo/pull/6353) by [@gengjiawen](https://github.com/gengjiawen))
- 修复了代理在响应结束时报告输入用量时，Claude 上下文计量只统计输出 token 的问题 ([#6703](https://github.com/getpaseo/paseo/pull/6703) by [@kywoo26](https://github.com/kywoo26))
- 修复了切换回 200k 模型后 Claude 上下文计量仍显示 1M 上限的问题 ([#6814](https://github.com/getpaseo/paseo/pull/6814))
- 修复了自定义 Claude `[1m]` 模型在第一个回合期间上下文计量一直为空的问题 ([#6767](https://github.com/getpaseo/paseo/pull/6767))
- 修复了定时任务的某次运行无法记录后该定时任务再也不运行的问题 ([#6334](https://github.com/getpaseo/paseo/pull/6334))
- 修复了共享同一 cron 分钟的定时任务会把一个时段运行两次并跳过下一次的问题 ([#6532](https://github.com/getpaseo/paseo/pull/6532) by [@keithpk](https://github.com/keithpk))
- 修复了从已有分支创建的 worktree 在 Committed 中不显示更改的问题 ([#6462](https://github.com/getpaseo/paseo/pull/6462) by [@cr-2takumax](https://github.com/cr-2takumax))
- 修复了在仓库子目录打开的工作区中 Changes 的 Discard 和提交 diff 的问题 ([#6777](https://github.com/getpaseo/paseo/pull/6777), [#6801](https://github.com/getpaseo/paseo/pull/6801), [#6882](https://github.com/getpaseo/paseo/pull/6882) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了重命名并编辑过的文件在 Changes 中每一行都显示为新增的问题 ([#6559](https://github.com/getpaseo/paseo/pull/6559))
- 修复了从某个提交打开的重命名文件显示为新文件的问题 ([#6895](https://github.com/getpaseo/paseo/pull/6895))
- 修复了文件名包含引号、反斜杠或制表符时 Changes 不显示 diff 的问题 ([#6583](https://github.com/getpaseo/paseo/pull/6583) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了 Changes 丢失以 `--` 开头的删除行（例如 SQL 注释）的问题 ([#6569](https://github.com/getpaseo/paseo/pull/6569) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了干净的工作区在第一次编辑后 Diff 标签页一直转圈的问题 ([#6745](https://github.com/getpaseo/paseo/pull/6745))
- 修复了在添加时还不是 Git 仓库的项目中运行 `git init` 后创建 worktree 失败的问题 ([#6785](https://github.com/getpaseo/paseo/pull/6785))
- 修复了新 worktree 在设置完成后不打开 `paseo.json` 中配置的终端的问题 ([#6999](https://github.com/getpaseo/paseo/pull/6999) by [@davidyang](https://github.com/davidyang))
- 修复了新添加到 `paseo.json` 的服务在 daemon 重启之前无法启动的问题 ([#6542](https://github.com/getpaseo/paseo/pull/6542))
- 修复了服务只监听 IPv6 localhost 时工作区服务 URL 返回 502 的问题 ([#6753](https://github.com/getpaseo/paseo/pull/6753) by [@marcelocastrobarbosa](https://github.com/marcelocastrobarbosa))
- 修复了命令缺失或立即退出时终端无法关闭的问题 ([#6792](https://github.com/getpaseo/paseo/pull/6792) by [@KiraPC](https://github.com/KiraPC))
- 修复了 MCP 终端按键命令输入方向键和修饰键的名称，而不是发送这些按键的问题 ([#7343](https://github.com/getpaseo/paseo/pull/7343) by [@Aling33](https://github.com/Aling33))
- 修复了返回工作区后，原生终端中 CJK 文本的字符之间多出空格的问题 ([#6452](https://github.com/getpaseo/paseo/pull/6452) by [@jasonhnd](https://github.com/jasonhnd), [@liujin0506](https://github.com/liujin0506), [@seob717](https://github.com/seob717))
- 修复了在 iOS 和 Android 上从终端复制韩文文本时字符之间多出空格或丢失第一个字符的问题 ([#7254](https://github.com/getpaseo/paseo/pull/7254), [#7260](https://github.com/getpaseo/paseo/pull/7260) by [@helloimdevman](https://github.com/helloimdevman))
- 修复了在 iOS 和 Android 上长按终端中的韩文单词时只选中一个字符、而不是整个单词的问题 ([#7353](https://github.com/getpaseo/paseo/pull/7353))
- 修复了自托管的 Web 应用通过 80 或 443 端口上的反向代理连接失败的问题 ([#6638](https://github.com/getpaseo/paseo/pull/6638) by [@kiawin](https://github.com/kiawin))
- 修复了网络静默故障后 Hub 连接再也不会重连的问题 ([#7315](https://github.com/getpaseo/paseo/pull/7315))
- 修复了另一个解析出的地址不可达时，远程连接在慢速网络上失败的问题 ([#7336](https://github.com/getpaseo/paseo/pull/7336))
- 修复了助手回复中包含空格或非 ASCII 字符的文件链接以 ENOENT 失败的问题 ([#6520](https://github.com/getpaseo/paseo/pull/6520) by [@apple-ouyang](https://github.com/apple-ouyang), [@sunshinehomeyu-blip](https://github.com/sunshinehomeyu-blip))
- 修复了 Agent 回复中路径包含空格或非 ASCII 字符的本地图片无法加载的问题 ([#6877](https://github.com/getpaseo/paseo/pull/6877))
- 修复了 Markdown 文件预览不显示通过相对路径引用的图片的问题 ([#6750](https://github.com/getpaseo/paseo/pull/6750) by [@apple-ouyang](https://github.com/apple-ouyang))
- 修复了聊天和 Markdown 预览中的文件夹链接打开错误标签页或没有反应的问题；现在会打开 Files 并显示该文件夹的内容 ([#7205](https://github.com/getpaseo/paseo/pull/7205), [#7210](https://github.com/getpaseo/paseo/pull/7210), [#7229](https://github.com/getpaseo/paseo/pull/7229))
- 修复了指向某些类型文件的 Markdown 链接（例如 `[Capture](capture.png)`）没有反应的问题 ([#7233](https://github.com/getpaseo/paseo/pull/7233))
- 修复了 iOS 侧边栏行在短暂按住后保持高亮并吞掉下一次点击的问题 ([#7159](https://github.com/getpaseo/paseo/pull/7159) by [@kassamkhoja](https://github.com/kassamkhoja))
- 修复了 Android 上长按选择文本时聊天会滚动的问题 ([#7131](https://github.com/getpaseo/paseo/pull/7131) by [@RRD-dev](https://github.com/RRD-dev), [@luoph](https://github.com/luoph))
- 修复了在触摸设备上点击侧边栏行、底部按钮和 Settings 项时没有反馈的问题 ([#7150](https://github.com/getpaseo/paseo/pull/7150))
- 修复了较矮的手机屏幕上主屏幕操作被截断的问题 ([#7167](https://github.com/getpaseo/paseo/pull/7167))
- 修复了其他应用播放音频时 Android 语音输入停止并提示 "Dictation was interrupted by another audio source" 的问题 ([#7200](https://github.com/getpaseo/paseo/pull/7200))
- 修复了点击消息或关闭 Find 之后 Page Up 和 Page Down 无法滚动聊天的问题 ([#7033](https://github.com/getpaseo/paseo/pull/7033), [#7263](https://github.com/getpaseo/paseo/pull/7263) by [@panta82](https://github.com/panta82))
- 修复了 Add Project 的键盘选择移动到滚出视图的目录的问题 ([#7081](https://github.com/getpaseo/paseo/pull/7081) by [@superheher](https://github.com/superheher))
- 修复了按 Enter 会把 Composer 中的电子邮件地址替换为文件提及的问题 ([#6471](https://github.com/getpaseo/paseo/pull/6471) by [@jasonhnd](https://github.com/jasonhnd))
- 修复了使用俄语等非拉丁键盘布局时字母快捷键不生效的问题 ([#6755](https://github.com/getpaseo/paseo/pull/6755))
- 修复了在 Dvorak 等布局上录制快捷键时保存的是 QWERTY 键而不是输入的字母的问题 ([#6652](https://github.com/getpaseo/paseo/pull/6652))
- 修复了重新绑定 Jump to tab 或 Jump to workspace 时只保留按下的数字而不是 1–9 的问题；请重新录制已有的覆盖设置 ([#7065](https://github.com/getpaseo/paseo/pull/7065) by [@dbunk903](https://github.com/dbunk903))
- 修复了 Previous 和 Next workspace 快捷键在第 9 个工作区处停止的问题 ([#6586](https://github.com/getpaseo/paseo/pull/6586) by [@IEatCodeDaily](https://github.com/IEatCodeDaily))
- 修复了 Light 主题下以及系统主题变化后 Android 状态栏图标难以辨认的问题 ([#6707](https://github.com/getpaseo/paseo/pull/6707) by [@terayang](https://github.com/terayang))
- 修复了 iOS 和 Android 上配对二维码被裁切的问题 ([#6758](https://github.com/getpaseo/paseo/pull/6758) by [@fdkevin0](https://github.com/fdkevin0))
- 修复了启动器停止读取控制台输出时 Linux 桌面端出现 `write EPIPE` 错误对话框的问题 ([#6639](https://github.com/getpaseo/paseo/pull/6639))
- 修复了通过 SSH 执行 `paseo permit allow` 和 `deny` 时报告成功但请求仍处于待处理状态的问题 ([#6607](https://github.com/getpaseo/paseo/pull/6607) by [@budivoogt](https://github.com/budivoogt))
- 修复了名称以两个点开头的文件和文件夹（例如 `..notes.txt`）被隐藏和拒绝的问题 ([#6604](https://github.com/getpaseo/paseo/pull/6604), [#6720](https://github.com/getpaseo/paseo/pull/6720) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了 Markdown 预览在非 HTML 的 `<`（例如 `List<Item>`）之后丢失表格行的问题 ([#6370](https://github.com/getpaseo/paseo/pull/6370) by [@gengjiawen](https://github.com/gengjiawen))
- 修复了 HTML 标题包含带链接的图片时显示字面标题标签的问题 ([#6650](https://github.com/getpaseo/paseo/pull/6650))
- 修复了包含空 `{}` 表达式的 Astro diff 无法渲染的问题 ([#6763](https://github.com/getpaseo/paseo/pull/6763))
- 修复了 ACP Provider 的自动补全中缺少斜杠命令参数提示的问题 ([#6920](https://github.com/getpaseo/paseo/pull/6920) by [@bwestlund17](https://github.com/bwestlund17))
- 修复了配置为 `agy` 图标的终端配置显示通用机器人图标而不是 Antigravity 图标的问题 ([#6938](https://github.com/getpaseo/paseo/pull/6938) by [@noahg9](https://github.com/noahg9))
- 修复了 Pi 扩展修改 Pi 思考级别后该级别没有更新的问题 ([#6741](https://github.com/getpaseo/paseo/pull/6741))
- 修复了来自 `@tintinweb/pi-subagents` 的 Pi 子 Agent 在达到回合上限后仍保持运行的问题 ([#6594](https://github.com/getpaseo/paseo/pull/6594) by [@Chen-DaYi](https://github.com/Chen-DaYi))
- 修复了在 OMP Agent 上手动执行 `/compact` 时不显示进度并且上下文计量不更新的问题 ([#6106](https://github.com/getpaseo/paseo/pull/6106))
- 修复了发给空闲 OMP Agent 的后续消息一直排队而不是启动该 Agent 的问题 ([#7169](https://github.com/getpaseo/paseo/pull/7169) by [@nhthung](https://github.com/nhthung))
- 修复了语音模式的 TTS 拒绝来自 OpenAI 兼容服务器的模型和声音名称的问题 ([#6060](https://github.com/getpaseo/paseo/pull/6060) by [@khimaros](https://github.com/khimaros))
- 修复了 xhigh 思考选项显示 "Extra high" 而不是其配置的标签的问题 ([#6005](https://github.com/getpaseo/paseo/pull/6005) by [@EliorFureraj](https://github.com/EliorFureraj))
- 修复了 Provider 设置中自定义模型名称较长时 Remove 按钮超出屏幕的问题 ([#6507](https://github.com/getpaseo/paseo/pull/6507))
- 修复了起始 ref 选择器无法按编号找到 GitLab 合并请求和 issue 的问题 ([#6525](https://github.com/getpaseo/paseo/pull/6525))
- 修复了起始 ref 选择器隐藏只在描述中匹配的变更请求的问题 ([#6558](https://github.com/getpaseo/paseo/pull/6558))
- 修复了 @ 提及找不到 `.cursor/plans` 下的计划文件的问题 ([#6641](https://github.com/getpaseo/paseo/pull/6641) by [@chyendongnhanh338](https://github.com/chyendongnhanh338))
- 修复了保存设置时 Paseo 把作为符号链接的 `config.json` 替换为普通文件的问题 ([#6023](https://github.com/getpaseo/paseo/pull/6023))
- 修复了发布的配置 schema 拒绝 `agentProfiles` 和 `plugins` 等有效设置的问题 ([#6621](https://github.com/getpaseo/paseo/pull/6621) by [@ragokan](https://github.com/ragokan))
- 修复了复制文件夹会把其中的相对符号链接变成指向原始位置的绝对链接的问题 ([#6771](https://github.com/getpaseo/paseo/pull/6771) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了当某个已跟踪文件把未跟踪文件（例如 `[id].tsx`）当作模式匹配时，重命名该文件失败的问题 ([#6573](https://github.com/getpaseo/paseo/pull/6573) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了保存名称较长的工作区文件时以 `ENAMETOOLONG` 失败的问题 ([#6658](https://github.com/getpaseo/paseo/pull/6658) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了文件夹名称以空格结尾的项目创建 worktree 和使用 Changes 失败的问题 ([#6686](https://github.com/getpaseo/paseo/pull/6686))
- 修复了基础分支的 worktree 路径包含换行符或以空格结尾时合并 worktree 的问题 ([#6668](https://github.com/getpaseo/paseo/pull/6668) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了 `paseo agent ls` 只列出前 200 个 Agent 的问题 ([#6033](https://github.com/getpaseo/paseo/pull/6033) by [@hteo1337](https://github.com/hteo1337))
- 修复了 `paseo worktree ls` 和 `paseo worktree archive` 失败并提示 "cwd or repoRoot is required" 的问题 ([#6467](https://github.com/getpaseo/paseo/pull/6467) by [@jasonhnd](https://github.com/jasonhnd))
- 修复了 `paseo worktree ls` 在最多 15 秒内仍列出已归档 worktree 的问题 ([#6545](https://github.com/getpaseo/paseo/pull/6545) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了 `paseo logs --since` 输出请求时间戳之前的活动的问题 ([#6514](https://github.com/getpaseo/paseo/pull/6514) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了 `paseo logs --follow` 在文本流式输出时把单词拆到多行的问题 ([#6528](https://github.com/getpaseo/paseo/pull/6528) by [@fiorelorenzo](https://github.com/fiorelorenzo))
- 修复了 `paseo logs` 把推理内容输出在其后的回复之后的问题 ([#6546](https://github.com/getpaseo/paseo/pull/6546))
- 修复了取消 HTTP 下载后 daemon 仍保持文件打开的问题 ([#6567](https://github.com/getpaseo/paseo/pull/6567) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了 Linux 桌面窗口显示通用图标而不是 Paseo 图标的问题 ([#6645](https://github.com/getpaseo/paseo/pull/6645) by [@whme](https://github.com/whme), [@panta82](https://github.com/panta82))
- 修复了 Google Play 把没有摄像头的 Android 设备列为不兼容的问题 ([#6339](https://github.com/getpaseo/paseo/pull/6339))
- 修复了在内存少于 15 GB 的 Mac 上 `nix build .#desktop` 内存耗尽的问题 ([#6537](https://github.com/getpaseo/paseo/pull/6537) by [@truelecter](https://github.com/truelecter))
- 修复了 Refresh all 之后用量 Provider 的位置互换的问题 ([#6947](https://github.com/getpaseo/paseo/pull/6947) by [@sleroq](https://github.com/sleroq))
- 修复了刷新失败时用量卡片丢失最近的值并显示 "Updated" 的问题 ([#7246](https://github.com/getpaseo/paseo/pull/7246))
- 修复了用量把不同的 Cursor 账号合并到同一张卡片中的问题 ([#7344](https://github.com/getpaseo/paseo/pull/7344))
- 修复了 OpenCode Go 用量图标在深色主题上几乎看不见的问题 ([#6362](https://github.com/getpaseo/paseo/pull/6362) by [@az33zy](https://github.com/az33zy))
- 修复了 Provider 列表中 Devin、Hermes、Kiro 和 Antigravity 显示通用图标的问题 ([#7330](https://github.com/getpaseo/paseo/pull/7330) by [@OMEG-Lu](https://github.com/OMEG-Lu), [@kevenhu001-cyber](https://github.com/kevenhu001-cyber))
- 修复了翻译后的标签较长时，侧边栏中的设置按钮溢出卡片的问题 ([#7312](https://github.com/getpaseo/paseo/pull/7312) by [@gentslava](https://github.com/gentslava))

## 0.11.4 - 2026-10-15

[Hoplite](https://hoplite.sh) 通过企业赞助计划成为 Paseo 的第一家赞助商。Hoplite 构建云端编码 Agent，可以把来自 GitHub、Linear、Slack 等的任务变成拉取请求。感谢 Hoplite 团队对 Paseo 的支持。

### 修复

- 修复了在关联到 Hoplite 项目的工作区中，Hoplite 在 Settings → Providers 中显示错误而不是发现模型的问题

## 0.11.3 - 2026-10-15

### 新增

- 在 ACP Provider 目录中新增 Hoplite，作为可选启用的 Provider ([#6953](https://github.com/getpaseo/paseo/pull/6953) by [@odinglyn0](https://github.com/odinglyn0))
- Add provider 目录新增搜索 ([#6953](https://github.com/getpaseo/paseo/pull/6953), [#7030](https://github.com/getpaseo/paseo/pull/7030))

### 变更

- Add provider 失败现在以 toast 显示 ([#7030](https://github.com/getpaseo/paseo/pull/7030))

### 修复

- 修复了 Antigravity 和 Muse Code 等插件 Provider 也提供 Remove 的问题 ([#6568](https://github.com/getpaseo/paseo/pull/6568) by [@Ctrl-Creeper](https://github.com/Ctrl-Creeper))

## 0.11.2 - 2026-10-09

### 修复

- 修复了 iOS 聊天和 Markdown 预览中文本间歇性被裁切的问题 ([#6445](https://github.com/getpaseo/paseo/pull/6445))

## 0.11.1 - 2026-10-07

### 新增

- 为 Claude Code 2.1.293 及更新版本新增 Claude Haiku 5.5 ([#6332](https://github.com/getpaseo/paseo/pull/6332))

### 修复

- 修复了运行超过 30 秒的 Claude 工具调用（例如 WebFetch 或 MCP 工具）显示为子 Agent 的问题 ([#6308](https://github.com/getpaseo/paseo/pull/6308))
- 修复了在应用断开期间完成的子 Agent 一直显示 "working"，直到打开其中一个为止的问题 ([#6316](https://github.com/getpaseo/paseo/pull/6316))
- 修复了 Claude Agent 的对话记录位于另一个项目文件夹时（例如迁移了 daemon 或从 WSL 运行 Windows 版 Claude Code 之后），daemon 重启后其历史记录显示 "No activity to display" 的问题 ([#6301](https://github.com/getpaseo/paseo/pull/6301))

## 0.11.0 - 2026-10-07

Paseo 0.11 新增对[插件注册表](https://paseo.sh/plugins)的支持。你可以在那里浏览社区插件，用 `paseo plugin add owner/slug` 安装插件，或者[提交你自己的插件](https://paseo.sh/docs/plugins/publishing#plugin-registry)。

**升级前须知**：`paseo plugin add owner/repo` 现在从注册表安装，因此直接从 GitHub 安装请使用 `github:owner/repo`，安装本地目录请使用 `./path`。

### 新增

- 新增 Muse Code Provider，支持模型、审批模式和推理强度控制 ([#5719](https://github.com/getpaseo/paseo/pull/5719), [#5775](https://github.com/getpaseo/paseo/pull/5775) by [@millerben95](https://github.com/millerben95))
- 新增 Antigravity Provider，它驱动已安装的 `agy` CLI，并始终使用 Full access ([#5714](https://github.com/getpaseo/paseo/pull/5714), [#5795](https://github.com/getpaseo/paseo/pull/5795))
- 新增 Usage，从侧边栏底部打开（桌面端为对话框，移动端为底部面板），显示每个订阅账号的配额窗口并支持 Refresh ([#5465](https://github.com/getpaseo/paseo/pull/5465), [#5685](https://github.com/getpaseo/paseo/pull/5685), [#5786](https://github.com/getpaseo/paseo/pull/5786), [#5805](https://github.com/getpaseo/paseo/pull/5805), [#5921](https://github.com/getpaseo/paseo/pull/5921), [#6216](https://github.com/getpaseo/paseo/pull/6216))
- 在侧边栏底部新增可选启用的 Usage 摘要，显示你固定的窗口 ([#5903](https://github.com/getpaseo/paseo/pull/5903), [#5975](https://github.com/getpaseo/paseo/pull/5975), [#6089](https://github.com/getpaseo/paseo/pull/6089))
- Usage 新增从 Codex CLI、OpenCode、Pi 和 OMP 发现 ChatGPT 登录 ([#5844](https://github.com/getpaseo/paseo/pull/5844))
- Usage 新增从 Claude Code 凭据文件、macOS 钥匙串、Pi 和 OMP 发现 Claude 登录 ([#5844](https://github.com/getpaseo/paseo/pull/5844))
- Usage 新增 OpenCode Go ([#5465](https://github.com/getpaseo/paseo/pull/5465))
- 新增 Usage 卡片不可用的原因，例如登录已过期以及用于刷新的命令；当所有登录都不可用时列出每个登录的错误 ([#5876](https://github.com/getpaseo/paseo/pull/5876), [#6156](https://github.com/getpaseo/paseo/pull/6156))
- OMP Agent 新增回合中引导 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@n24q02m](https://github.com/n24q02m))
- OMP 新增 Fast 模式和 Auto 思考级别 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@n24q02m](https://github.com/n24q02m), [@abhi-wan-kenobi](https://github.com/abhi-wan-kenobi))
- OMP 定时任务和 Hub 运行新增 MCP 服务器 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@omercnet](https://github.com/omercnet))
- 新增 Content width 设置，用于设置宽屏上聊天和 Markdown 文件的最大宽度 ([#5680](https://github.com/getpaseo/paseo/pull/5680))
- 新增 Vue 文件的语法高亮 ([#6205](https://github.com/getpaseo/paseo/pull/6205) by [@Davnn1](https://github.com/Davnn1))
- 在 `config.json` 中新增 `agents.providers.<id>.options`，作为每个 Provider 的默认选项，并支持按 Agent 覆盖 ([#5780](https://github.com/getpaseo/paseo/pull/5780))
- iPad 和 Android 平板上的终端窗格新增终端按键栏和 Paste ([#5712](https://github.com/getpaseo/paseo/pull/5712) by [@lardissone](https://github.com/lardissone))

### 插件

- `paseo plugin add owner/slug` 现在从插件注册表安装经过审核的插件，因此本地目录需要使用 `./slug` 这样的路径，直接从 GitHub 安装需要使用 `github:owner/repo` ([#6224](https://github.com/getpaseo/paseo/pull/6224))
- 插件 SDK 新增[界面以及侧边栏顶部和底部项](https://paseo.sh/docs/plugins/reference#screens-and-sidebar-items) ([#5685](https://github.com/getpaseo/paseo/pull/5685))
- 插件 SDK 新增用量来源 ([#5465](https://github.com/getpaseo/paseo/pull/5465), [#5876](https://github.com/getpaseo/paseo/pull/5876))
- 插件 SDK 新增 `spawnProcess()`、`execCommand()` 和 `terminateProcess()`，用于启动 CLI，包括 Windows 的 `.cmd` 和 `.bat` 脚本 ([#6151](https://github.com/getpaseo/paseo/pull/6151))
- 插件 SDK 新增 `client.playAudio()`，用于在每个客户端上播放音频 ([#5976](https://github.com/getpaseo/paseo/pull/5976))
- 新增 `agent.closed` 插件生命周期事件 ([#5971](https://github.com/getpaseo/paseo/pull/5971) by [@ilteoood](https://github.com/ilteoood))
- 插件 Provider 新增命令和环境变量覆盖以及可用性诊断 ([#5707](https://github.com/getpaseo/paseo/pull/5707))
- 插件 manifest 新增显示名称、图标、截图和视频 ([#6263](https://github.com/getpaseo/paseo/pull/6263))
- `paseo plugin init` 新增用于插件注册表列表的 `OVERVIEW.md` 模板 ([#6226](https://github.com/getpaseo/paseo/pull/6226))

### 变更

- 上下文窗口详情现在显示 Agent 所用账号的用量，包括自定义的 `CLAUDE_CONFIG_DIR` 和 `CODEX_HOME` 目录 ([#5465](https://github.com/getpaseo/paseo/pull/5465))
- 桌面端的上下文窗口详情改为带 Refresh 的悬停卡片 ([#5975](https://github.com/getpaseo/paseo/pull/5975), [#6185](https://github.com/getpaseo/paseo/pull/6185))
- 上下文窗口计量现在在 Agent 的第一个回合之前就会显示 ([#6089](https://github.com/getpaseo/paseo/pull/6089))
- Codex Fast 改为 Speed 菜单，列出每个模型提供的 Normal、Fast 和 Ultrafast 速度；在桌面端显示为闪电图标，选择 Fast 或 Ultrafast 时变为黄色 ([#5708](https://github.com/getpaseo/paseo/pull/5708), [#6152](https://github.com/getpaseo/paseo/pull/6152) by [@Nurshot](https://github.com/Nurshot))
- Explorer 标签页现在与工作区标签页的行为一致，支持 + 菜单、拖放以及关闭 Files 和 Changes ([#5942](https://github.com/getpaseo/paseo/pull/5942))
- Pi 和 OMP 的扩展上下文改为显示为可展开的工具行而不是助手文本，并隐藏标记为隐藏的 Pi 消息 ([#6090](https://github.com/getpaseo/paseo/pull/6090))
- Import session 从侧边栏底部移到了 New workspace 界面 ([#5805](https://github.com/getpaseo/paseo/pull/5805))
- 新安装时侧边栏工作区行默认显示最近活动 ([#6087](https://github.com/getpaseo/paseo/pull/6087))
- 紧凑侧边栏底部按钮的点击区域改为 44×44 ([#6044](https://github.com/getpaseo/paseo/pull/6044))
- 从 `origin/main` 或其他远程分支创建的新工作区现在会先获取该分支 ([#5788](https://github.com/getpaseo/paseo/pull/5788) by [@odoo-mvds](https://github.com/odoo-mvds))
- Paseo 内部用于生成分支名、提交消息和 PR 文本的 Claude Agent 现在在禁用 Claude hooks 的情况下运行 ([#5750](https://github.com/getpaseo/paseo/pull/5750))
- OMP 审批模式的更改现在在下一次空闲重启时生效，并且在回合进行中会被拒绝 ([#5550](https://github.com/getpaseo/paseo/pull/5550))
- Agent、定时任务和 Import session 行中的相对时间戳现在在显示期间会持续更新 ([#5340](https://github.com/getpaseo/paseo/pull/5340))

### 修复

- 修复了 Claude Opus 4.7 及更高版本上 Claude Agent 从不显示 Thought 行的问题 ([#4355](https://github.com/getpaseo/paseo/pull/4355) by [@ThePharmer](https://github.com/ThePharmer))
- 修复了只有后台辅助进程在工作时 Claude Agent 显示为运行中，以及发送消息或 Stop 会终止这些辅助进程的问题 ([#6295](https://github.com/getpaseo/paseo/pull/6295) by [@IsakPersson](https://github.com/IsakPersson))
- 修复了 Claude Code 使用 Bedrock 或 Vertex 时 Auto 模式下的 Claude Agent 无法切换模式的问题 ([#6272](https://github.com/getpaseo/paseo/pull/6272))
- 修复了 Claude 子 Agent 的自动模式报告显示为原始的 SubagentHandback 工具卡片而不是 Markdown 的问题 ([#6248](https://github.com/getpaseo/paseo/pull/6248))
- 修复了后台 Claude 子 Agent 卡片显示为一直运行的空白 "Task"、daemon 重启后显示为 "Agent"，或两个同时启动时没有标签的问题 ([#6067](https://github.com/getpaseo/paseo/pull/6067), [#6100](https://github.com/getpaseo/paseo/pull/6100), [#6268](https://github.com/getpaseo/paseo/pull/6268))
- 修复了 Claude 空闲时 Claude Code 终端不显示为需要输入的问题 ([#6022](https://github.com/getpaseo/paseo/pull/6022))
- 修复了 Claude 用量在重试时间之前再次调用被限流的登录的问题 ([#6089](https://github.com/getpaseo/paseo/pull/6089))
- 修复了自行进入计划模式的 Claude Agent 仍显示并保存其之前的模式的问题 ([#6074](https://github.com/getpaseo/paseo/pull/6074))
- 修复了在会话中更改模式后，恢复的 Agent 回到创建时模式的问题 ([#5140](https://github.com/getpaseo/paseo/pull/5140) by [@ThePlenkov](https://github.com/ThePlenkov))
- 修复了 Windows 上 ACP 插件 Provider 无法启动 `.cmd` 或 `.bat` CLI 的问题 ([#6151](https://github.com/getpaseo/paseo/pull/6151))
- 修复了配置的模型不在 Agent 提供的模型中时 ACP Agent 使用默认模型运行的问题 ([#6273](https://github.com/getpaseo/paseo/pull/6273))
- 修复了 Provider 从不响应关闭请求时，归档 ACP Agent 后其 Provider 仍在运行的问题 ([#6213](https://github.com/getpaseo/paseo/pull/6213) by [@apple-ouyang](https://github.com/apple-ouyang))
- 修复了 worktree 被移除后已归档的 ACP Agent 显示空白聊天的问题 ([#6228](https://github.com/getpaseo/paseo/pull/6228))
- 修复了在权限请求未处理时回合失败后，ACP Agent 拒绝之后所有消息的问题 ([#6045](https://github.com/getpaseo/paseo/pull/6045))
- 修复了报告上下文用量的 ACP Agent 从不显示上下文窗口计量的问题 ([#4848](https://github.com/getpaseo/paseo/pull/4848) by [@apple-ouyang](https://github.com/apple-ouyang))
- 修复了 ACP Agent 拒绝某项会话设置时，定时任务运行和工作区元数据记录为 `[object Object]` 的问题 ([#5765](https://github.com/getpaseo/paseo/pull/5765))
- 修复了 `omp` 进程崩溃后 OMP Agent 仍绑定在已失效进程上的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@viet-initx](https://github.com/viet-initx))
- 修复了 OMP 多选问题显示单选按钮并为每个选项分别提问的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550))
- 修复了 OMP 上的 `/compact` 在 OMP 仍在压缩时于 60 秒后报告失败的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@Kh05ifr4nD](https://github.com/Kh05ifr4nD))
- 修复了 `paseo import --provider omp` 使用默认模型而不是会话的模型启动 Agent 的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@alloevil](https://github.com/alloevil))
- 修复了重新加载后 OMP 注入的行显示 `[custom_message]` 前缀的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@jegork](https://github.com/jegork))
- 修复了 OMP 工具行对失败的工具、Task、Wait、网页搜索和抓取显示原始对象或通用标签的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550))
- 修复了 OMP `xd://` 写入的结果从时间线中消失的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@kasrakhosravi](https://github.com/kasrakhosravi))
- 修复了 OMP 模型回退后 Composer 仍显示旧模型的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@gray-graff](https://github.com/gray-graff))
- 修复了打开已归档的 OMP Agent 会启动一个持续运行的 `omp` 进程的问题 ([#5550](https://github.com/getpaseo/paseo/pull/5550) by [@thomasvan](https://github.com/thomasvan))
- 修复了运行中包含 Paseo 不显示的消息（例如 OMP 规则提醒）时 OMP 回合一直处于运行中的问题 ([#6112](https://github.com/getpaseo/paseo/pull/6112))
- 修复了被 OMP 拒绝的提示词（例如缺少 API 密钥）以没有错误的已完成回合结束的问题 ([#6110](https://github.com/getpaseo/paseo/pull/6110), [#6115](https://github.com/getpaseo/paseo/pull/6115))
- 修复了重新打开的 OMP 聊天对压缩和 OMP 自行写入的其他条目显示 "Custom message" 行的问题 ([#6198](https://github.com/getpaseo/paseo/pull/6198), [#6215](https://github.com/getpaseo/paseo/pull/6215))
- 修复了模型已被移除的 Pi 和 OMP 会话无法导入或重新打开的问题 ([#6061](https://github.com/getpaseo/paseo/pull/6061))
- 修复了未安装 `pi-mcp-adapter` 时 Pi 0.99 上的 Pi Agent 启动时没有 Paseo 的 MCP 服务器的问题 ([#5762](https://github.com/getpaseo/paseo/pull/5762) by [@ArietidsZ](https://github.com/ArietidsZ))
- 修复了正在运行的 Pi 子 Agent 在完成之前显示空白记录的问题 ([#5755](https://github.com/getpaseo/paseo/pull/5755))
- 修复了分组的 Tintinweb pi-subagents 完成时只把第一个 Agent 标记为已完成，其余仍显示为工作中的问题 ([#5826](https://github.com/getpaseo/paseo/pull/5826))
- 修复了针对 `paseo_*` 工具的 OpenCode `ask` 规则不经提示就运行工具的问题 ([#5801](https://github.com/getpaseo/paseo/pull/5801) by [@ymarcus93](https://github.com/ymarcus93))
- 修复了 OpenCode 服务器就绪较慢时第一条 OpenCode 提示词要等到事件流超时的问题 ([#5873](https://github.com/getpaseo/paseo/pull/5873) by [@axsuul](https://github.com/axsuul))
- 修复了问题被关闭或工具权限被拒绝后 OpenCode v2 Agent 仍处于运行中的问题 ([#6177](https://github.com/getpaseo/paseo/pull/6177), [#6188](https://github.com/getpaseo/paseo/pull/6188))
- 修复了 Nix 包无法启动 daemon 和打开终端的问题 ([#5523](https://github.com/getpaseo/paseo/pull/5523) by [@wongcallum](https://github.com/wongcallum))
- 修复了 OpenCode v2 Agent 在 Nix 包上无法启动的问题 ([#5988](https://github.com/getpaseo/paseo/pull/5988))
- 修复了每个 Paseo 技能在 Codex 的技能列表中出现两次的问题 ([#5827](https://github.com/getpaseo/paseo/pull/5827) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了 Codex 图片生成失败后聊天中没有留下任何行的问题 ([#5810](https://github.com/getpaseo/paseo/pull/5810) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了被拒绝的 Codex 命令或文件编辑在回合结束后仍显示运行中图标的问题 ([#5717](https://github.com/getpaseo/paseo/pull/5717) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了在 Codex 0.156 及更新版本上回退旧版 Codex 聊天失败并提示 `unknown variant thread/rollback` 的问题 ([#5711](https://github.com/getpaseo/paseo/pull/5711) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了包含 `$` 序列的 Codex 自定义提示词参数在传给 Codex 时被修改的问题 ([#5669](https://github.com/getpaseo/paseo/pull/5669) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了 schema 中有名为 `properties` 的字段时 Codex 结构化输出失败的问题 ([#5684](https://github.com/getpaseo/paseo/pull/5684))
- 修复了未设置思考选项而创建的 Codex Agent 在 daemon 重启后丢失默认强度的问题 ([#5686](https://github.com/getpaseo/paseo/pull/5686))
- 修复了 Codex 请求批准同一条目中的两条命令时只显示一个权限请求的问题 ([#5758](https://github.com/getpaseo/paseo/pull/5758))
- 修复了在当前版本的 Codex 上 Codex 终端行只显示 "Terminal" 而没有命令的问题 ([#5774](https://github.com/getpaseo/paseo/pull/5774))
- 修复了 Composer 显示目录默认的思考级别而不是 Agent 实际使用的级别的问题 ([#5804](https://github.com/getpaseo/paseo/pull/5804))
- 修复了 Agent 的模型不在已加载目录中时 Composer 显示另一个模型标签的问题 ([#5796](https://github.com/getpaseo/paseo/pull/5796))
- 修复了在 Web 和桌面端向上滚动浏览较早的历史时聊天向回跳几屏的问题 ([#5945](https://github.com/getpaseo/paseo/pull/5945), [#5970](https://github.com/getpaseo/paseo/pull/5970), [#6172](https://github.com/getpaseo/paseo/pull/6172))
- 修复了聊天中的图片加载完成时下方文本发生移动的问题 ([#5970](https://github.com/getpaseo/paseo/pull/5970))
- 修复了复制聊天代码块中的全部代码时有时会包含 ``` 围栏行的问题 ([#6138](https://github.com/getpaseo/paseo/pull/6138))
- 修复了跨越嵌套在编号列表项中的代码块复制时下一项被重新编号的问题 ([#6158](https://github.com/getpaseo/paseo/pull/6158))
- 修复了跨越图片复制聊天选区时丢失其替代文本和来源，或选区从图片下方开始时却包含该图片的问题 ([#6181](https://github.com/getpaseo/paseo/pull/6181), [#6195](https://github.com/getpaseo/paseo/pull/6195))
- 修复了聊天中相对的 `path:line` 文件链接打开到该文件第一次被引用的行的问题 ([#5653](https://github.com/getpaseo/paseo/pull/5653) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了包含带链接图片的 PR 评论显示原始 HTML 标签并丢失图片链接的问题 ([#5968](https://github.com/getpaseo/paseo/pull/5968))
- 修复了浏览器工具输入的文本出现在你的消息框而不是浏览器标签页中的问题 ([#6207](https://github.com/getpaseo/paseo/pull/6207))
- 修复了 Astro 表达式在嵌套模板字符串之后失去颜色的问题 ([#6219](https://github.com/getpaseo/paseo/pull/6219))
- 修复了下载名称包含非 ASCII 字符的文件的问题 ([#6278](https://github.com/getpaseo/paseo/pull/6278), [#6281](https://github.com/getpaseo/paseo/pull/6281) by [@dillonzq](https://github.com/dillonzq), [@jasonhnd](https://github.com/jasonhnd))
- 修复了在其他应用语言下 PR 面板、侧边栏工作区状态和 "Worked for" 行显示英文的问题 ([#6196](https://github.com/getpaseo/paseo/pull/6196), [#6208](https://github.com/getpaseo/paseo/pull/6208), [#6225](https://github.com/getpaseo/paseo/pull/6225) by [@dillonzq](https://github.com/dillonzq))
- 修复了读起来像逐字机器翻译的法语翻译 ([#6004](https://github.com/getpaseo/paseo/pull/6004) by [@fxlelouarn](https://github.com/fxlelouarn))
- 修复了滚动长聊天后无法从工作区标题栏拖动桌面窗口的问题 ([#5233](https://github.com/getpaseo/paseo/pull/5233) by [@Zhou-Ruichen](https://github.com/Zhou-Ruichen))
- 修复了在桌面布局的触摸屏上打开 Agent 时弹出屏幕键盘的问题 ([#5477](https://github.com/getpaseo/paseo/pull/5477) by [@dinhphieu](https://github.com/dinhphieu))
- 修复了 macOS 终端中 Option+方向键、Cmd+方向键和 Cmd+Backspace 的行编辑 ([#3339](https://github.com/getpaseo/paseo/pull/3339) by [@gpambrozio](https://github.com/gpambrozio))
- 修复了 Add Project 的目录搜索遇到读取永不返回的文件夹时 daemon 冻结的问题 ([#6029](https://github.com/getpaseo/paseo/pull/6029), [#6041](https://github.com/getpaseo/paseo/pull/6041) by [@lardissone](https://github.com/lardissone))
- 修复了 `paseo.json` 无法解析时新的 worktree 工作区被归档的问题 ([#6036](https://github.com/getpaseo/paseo/pull/6036) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了工作区脚本状态在其他已连接的客户端中不更新的问题 ([#6007](https://github.com/getpaseo/paseo/pull/6007) by [@swbiggart](https://github.com/swbiggart))
- 修复了 Agent 和终端继承语音库路径，导致 Windows 上 Git Bash 的 PATH 被截断的问题 ([#5987](https://github.com/getpaseo/paseo/pull/5987) by [@hanh9898](https://github.com/hanh9898))
- 修复了 daemon 在解压本地语音模型时停止后，语音输入一直失败直到手动删除该模型的问题 ([#6210](https://github.com/getpaseo/paseo/pull/6210) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了网络不提供主机名时 macOS 主机显示为 `UNKNOWN` 的问题 ([#5922](https://github.com/getpaseo/paseo/pull/5922))
- 修复了主机从睡眠中唤醒后 `paseo daemon status` 把 Linux 虚拟机中的 daemon 报告为已停止的问题 ([#6279](https://github.com/getpaseo/paseo/pull/6279))
- 修复了中继连接在握手之前停滞后，中继重新连接被忽略的问题 ([#5648](https://github.com/getpaseo/paseo/pull/5648) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了启动 `paseo daemon run` 的程序停止读取其输出时，它以 "Daemon failed to start" 退出的问题 ([#6117](https://github.com/getpaseo/paseo/pull/6117))
- 修复了输出不再被读取时 CLI 命令因 `EPIPE` 崩溃，以及 Windows 桌面应用显示错误对话框的问题 ([#6097](https://github.com/getpaseo/paseo/pull/6097))
- 修复了以链接方式全局安装时 daemon 自更新给出错误的拒绝原因的问题 ([#6095](https://github.com/getpaseo/paseo/pull/6095))
- 修复了 npm 安装在非 npm 全局前缀下时 daemon 自更新失败的问题 ([#5649](https://github.com/getpaseo/paseo/pull/5649) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了打开 worktree 已被移除的已归档 Agent 时，如果工作区没有记录分支，会显示 "Workspace unavailable" 的问题 ([#5694](https://github.com/getpaseo/paseo/pull/5694))
- 修复了向目录已被移除的已归档 Agent 发送失败后，它从 History 中消失的问题 ([#6255](https://github.com/getpaseo/paseo/pull/6255))
- 修复了 daemon 重启后主机页面上的主机版本仍是旧版本的问题 ([#5351](https://github.com/getpaseo/paseo/pull/5351) by [@bashrusakh](https://github.com/bashrusakh))
- 修复了 Remote SSH 主机无法连接到受密码保护的 daemon 的问题，并新增 Daemon password 字段 ([#6081](https://github.com/getpaseo/paseo/pull/6081) by [@royenheart](https://github.com/royenheart))
- 修复了在第一次连接尝试期间移除主机不会停止该连接的问题 ([#5722](https://github.com/getpaseo/paseo/pull/5722))
- 修复了在重新连接期间开始的文件上传失败并提示 `Connection changed during file upload` 的问题 ([#5585](https://github.com/getpaseo/paseo/pull/5585))
- 修复了平板上键盘打开时居中的 New workspace 表单折叠并重叠的问题 ([#6093](https://github.com/getpaseo/paseo/pull/6093) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了 Android 侧边栏在选择工作区后重新打开时跳回顶部的问题 ([#6058](https://github.com/getpaseo/paseo/pull/6058))
- 修复了在原生平板上点击上下文圆环和长按工作区标签页没有反应的问题 ([#5713](https://github.com/getpaseo/paseo/pull/5713) by [@JichenZhang](https://github.com/JichenZhang))
- 修复了 iPad 聊天文本在窗格调整大小后保持旧宽度的问题 ([#5716](https://github.com/getpaseo/paseo/pull/5716))
- 修复了 Web 和桌面端的上下文圆环从三点钟方向而不是十二点钟方向开始填充的问题 ([#5598](https://github.com/getpaseo/paseo/pull/5598))
- 修复了应用缩放时浏览器标注截图截取错误区域的问题 ([#5703](https://github.com/getpaseo/paseo/pull/5703))
- 修复了没有本地 daemon 运行时桌面应用每秒启动一个 `daemon status` 进程的问题 ([#5636](https://github.com/getpaseo/paseo/pull/5636))
- 修复了在选择项目或模型之前，草稿中的 `/` 菜单列出 `/clear` 和 `/exit` 的问题 ([#5594](https://github.com/getpaseo/paseo/pull/5594) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了 `paseo agent delete --all` 和 `--cwd` 遗留已归档 Agent 的问题 ([#6027](https://github.com/getpaseo/paseo/pull/6027) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了 `paseo agent` 命令对未知的 Agent ID 报告通用失败而不是 `AGENT_NOT_FOUND` 的问题 ([#6053](https://github.com/getpaseo/paseo/pull/6053))
- 修复了 `paseo agent open` 对不存在的 Agent 打开 Desktop 并以 0 退出的问题 ([#5727](https://github.com/getpaseo/paseo/pull/5727))
- 修复了 Provider 检查耗时超过一秒时 `paseo restart` 以 `RESTART_NOT_CONFIRMED` 退出的问题 ([#6009](https://github.com/getpaseo/paseo/pull/6009))
- 修复了 `paseo schedule update --no-max-runs` 和 `--no-expires-in` 在到达 daemon 之前就失败的问题 ([#5973](https://github.com/getpaseo/paseo/pull/5973) by [@Mar-garet](https://github.com/Mar-garet))
- 修复了恢复的 Claude Agent 的对话记录缺失或无法读取时 `daemon.log` 中没有任何记录的问题 ([#5818](https://github.com/getpaseo/paseo/pull/5818) by [@gabrielgiordan](https://github.com/gabrielgiordan))
- 修复了重新加载插件会在其 Provider 的已完成聊天中添加 `[System Error] Provider connection closed` 的问题 ([#5579](https://github.com/getpaseo/paseo/pull/5579))
- 修复了 `paseo plugin add .` 在 daemon 的目录而不是 CLI 的目录中查找插件的问题 ([#6239](https://github.com/getpaseo/paseo/pull/6239))
- 修复了桌面端的插件设置界面无法返回 Plugins 页面的问题 ([#5620](https://github.com/getpaseo/paseo/pull/5620))
- 修复了插件客户端代码无法导入只声明了 `main` 或 `module` 的 npm 包的问题 ([#5838](https://github.com/getpaseo/paseo/pull/5838))
- 修复了 SDK 的 `send()` 和 `run()` 在 TypeScript 中拒绝 `activeTurnBehavior` 的问题 ([#5605](https://github.com/getpaseo/paseo/pull/5605) by [@wjxdy](https://github.com/wjxdy))
- 修复了从 npm 打包 `@getpaseo/client` 时失败并提示 `Could not resolve "@getpaseo/relay/e2ee"` 的问题 ([#5815](https://github.com/getpaseo/paseo/pull/5815))

## 0.10.3 - 2026-10-02

### 新增

- 配对链接连接到新主机，或连接到密钥或中继已变化的已保存主机之前，新增确认步骤 ([#5753](https://github.com/getpaseo/paseo/pull/5753))

## 0.10.2 - 2026-09-30

### 修复

- 修复了超过五分钟的 OpenCode v2 回合失败并提示 `UND_ERR_HEADERS_TIMEOUT` 的问题 ([#5674](https://github.com/getpaseo/paseo/pull/5674))
- 修复了上下文计量在 OpenCode v2 回合期间一直为空并在回合结束后消失的问题 ([#5710](https://github.com/getpaseo/paseo/pull/5710) by [@mcowger](https://github.com/mcowger))
- 修复了 OpenCode v2 问题卡片只显示标题且无法输入答案的问题 ([#5679](https://github.com/getpaseo/paseo/pull/5679))
- 修复了来自 GPT 模型的 OpenCode v2 补丁编辑显示为原始 Patch 卡片而不是编辑 diff 的问题 ([#5696](https://github.com/getpaseo/paseo/pull/5696))
- 修复了已完成的 OpenCode v2 编辑不显示 diff 的问题 ([#5609](https://github.com/getpaseo/paseo/pull/5609))

## 0.10.1 - 2026-09-29

### 新增

- 为 Claude Code 2.1.284 及更新版本新增 Claude Sonnet 5.5 ([#5583](https://github.com/getpaseo/paseo/pull/5583) by [@yangqi](https://github.com/yangqi))

### 修复

- 修复了切换到不支持所选思考级别的模型后 OpenCode 聊天失败并提示 "Variant unavailable" 的问题 ([#5587](https://github.com/getpaseo/paseo/pull/5587))
- 修复了回退 Codex 聊天会丢失其自定义 Provider 和 Paseo 工具的问题 ([#5345](https://github.com/getpaseo/paseo/pull/5345) by [@zbaibg](https://github.com/zbaibg))
- 修复了流式回复在聊天重新加载之前把代码块和 Mermaid 图表的行连在一起的问题 ([#5577](https://github.com/getpaseo/paseo/pull/5577))
- 修复了从拆分窗格打开的子 Agent 在另一个窗格中打开的问题 ([#5451](https://github.com/getpaseo/paseo/pull/5451))
- 修复了归档自定义 Codex Provider 的 Agent 后其会话仍留在 Import session 中的问题 ([#5572](https://github.com/getpaseo/paseo/pull/5572))
- 修复了使用自己 `CODEX_HOME` 的自定义 Codex Provider 的 `/` 菜单列出 daemon 的提示词而不是它自己的提示词的问题 ([#5450](https://github.com/getpaseo/paseo/pull/5450))
- 修复了后台 `send_agent_prompt` 对 Agent 已接受的提示词返回 `idle` 的问题 ([#5386](https://github.com/getpaseo/paseo/pull/5386))
- 修复了 Windows 上工作区内文件的文件链接提示显示完整路径的问题 ([#1987](https://github.com/getpaseo/paseo/pull/1987))
- 修复了运行 `cursor-agent` 的终端配置显示通用终端图标的问题 ([#5379](https://github.com/getpaseo/paseo/pull/5379))

## 0.10.0 - 2026-09-28

### 新增

- 新增 OpenCode v2 支持，会根据已安装的 `opencode` 版本自动选择 ([#5198](https://github.com/getpaseo/paseo/pull/5198), [#5526](https://github.com/getpaseo/paseo/pull/5526) by [@karrots](https://github.com/karrots), [@dsingal0](https://github.com/dsingal0), [@gszep](https://github.com/gszep))
- Pi 聊天新增来自 rpiv-todo、pi-goal-x 和 Pi 示例 todo 扩展的任务列表 ([#5309](https://github.com/getpaseo/paseo/pull/5309))
- Subagents 栏新增来自 pi-subagents、Tintinweb pi-subagents 和 Gotgenes pi-subagents 的子 Agent 运行 ([#5309](https://github.com/getpaseo/paseo/pull/5309))
- Pi 聊天新增 rpiv-ask-user-question 对话框，以一个问题表单的形式显示 ([#5309](https://github.com/getpaseo/paseo/pull/5309))
- 中继连接新增密码校验，会拒绝错误的 daemon 密码；后续版本将强制要求密码 ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Add host、配对链接和二维码配对新增密码字段，用于受密码保护的 daemon ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- `paseo daemon pair` 新增 `relay://` 连接字符串 ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- 在 OMP 17.4.2 及更新版本上，问题卡片新增 OMP Ask 选项描述 ([#3628](https://github.com/getpaseo/paseo/pull/3628) by [@joeshull](https://github.com/joeshull))

### 变更

- CLI 和桌面应用现在连接同一台机器上受密码保护的 daemon 时不再询问密码 ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- 因密码被拒绝的主机现在会在主机和 Connections 页面上显示 "Password required" 或 "Incorrect password" ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- Settings 重新组织为 General、Sidebar、Chat、Terminal、Browser 和 Open location 页面 ([#5459](https://github.com/getpaseo/paseo/pull/5459))

### 修复

- 修复了 daemon 密码包含空格或 `@`、`/` 等字符时直接连接失败的问题 ([#5393](https://github.com/getpaseo/paseo/pull/5393))
- 修复了 OpenCode 服务器重启后现有 OpenCode Agent 以 `ECONNREFUSED` 失败的问题 ([#5338](https://github.com/getpaseo/paseo/pull/5338))
- 修复了 OpenCode 自行添加的消息在聊天中显示得像是用户输入的问题 ([#5434](https://github.com/getpaseo/paseo/pull/5434))
- 修复了 `daemon.log` 无法写入时（例如磁盘已满）daemon 停止的问题 ([#5445](https://github.com/getpaseo/paseo/pull/5445))
- 修复了打开 worktree 已被移除的已归档 ACP Agent 时 daemon 崩溃的问题 ([#5439](https://github.com/getpaseo/paseo/pull/5439) by [@qinkangdeid](https://github.com/qinkangdeid))
- 修复了应用启动后（包括之后的重启）现有工作区从侧边栏中消失的问题 ([#5394](https://github.com/getpaseo/paseo/pull/5394))
- 修复了使用自己 `CLAUDE_CONFIG_DIR` 的自定义 Claude Provider 上的 Agent 在 daemon 重启后打开为空白聊天的问题 ([#5437](https://github.com/getpaseo/paseo/pull/5437))
- 修复了自定义 Codex Provider 的会话不出现在 Import session 中的问题 ([#5446](https://github.com/getpaseo/paseo/pull/5446))
- 修复了 Provider 的版本检查耗时超过 1.5 秒时主机设置中的 Update daemon 和 Restart 失败的问题 ([#5372](https://github.com/getpaseo/paseo/pull/5372))
- 修复了在 Agent 会话内执行 `paseo --host <other daemon> run` 失败并提示 "Caller agent not found" 的问题 ([#5392](https://github.com/getpaseo/paseo/pull/5392))
- 修复了之前回退过之后，Pi 聊天回退到比所选消息更早位置的问题 ([#5383](https://github.com/getpaseo/paseo/pull/5383))
- 修复了 daemon 重启时 Pi 聊天的回退被撤销的问题 ([#5432](https://github.com/getpaseo/paseo/pull/5432))
- 修复了未指定模型启动的 Pi Agent 忽略 Pi 配置的默认模型的问题 ([#5343](https://github.com/getpaseo/paseo/pull/5343))
- 修复了检出切换分支后新 Agent 的 `/` 菜单中的项目技能仍是旧内容的问题 ([#5415](https://github.com/getpaseo/paseo/pull/5415))
- 修复了自定义 ACP Provider 上新 Agent 的 `/` 菜单中缺少斜杠命令的问题 ([#5411](https://github.com/getpaseo/paseo/pull/5411))
- 修复了向正在运行的子 Agent 发送提示词后父 Agent 收到两次子 Agent 完成通知的问题 ([#5407](https://github.com/getpaseo/paseo/pull/5407))
- 修复了超过 30 秒等待时间的阻塞式 `send_agent_prompt` 在子 Agent 完成时从不通知调用方的问题 ([#5347](https://github.com/getpaseo/paseo/pull/5347))
- 修复了 OSC 8 终端链接显示导航提示并打开空白 Paseo 窗口的问题 ([#5388](https://github.com/getpaseo/paseo/pull/5388) by [@liujin0506](https://github.com/liujin0506))
- 修复了插件主题超出窗口时 Theme 菜单无法滚动的问题 ([#5374](https://github.com/getpaseo/paseo/pull/5374))
- 修复了上周同一星期几的消息只显示星期几而不显示日期的问题 ([#5341](https://github.com/getpaseo/paseo/pull/5341))
- 修复了 stdin 不是终端时 `paseo daemon set-password` 静默退出的问题 ([#5358](https://github.com/getpaseo/paseo/pull/5358))

## 0.9.2 - 2026-09-24

### 新增

- 新增结构化的 Claude Code 启动参数，用于会话配置和插件 ([#5206](https://github.com/getpaseo/paseo/pull/5206))

### 改进

- 减少了对 watcher 无法观察的仓库的后台 Git 轮询 ([#5170](https://github.com/getpaseo/paseo/pull/5170))
- 缩短了在大型主目录上 Add Project 目录搜索的时间 ([#5190](https://github.com/getpaseo/paseo/pull/5190))

### 修复

- 修复了工作区打开后出现被忽略的目录时 daemon 失去响应的问题 ([c3e1e08](https://github.com/getpaseo/paseo/commit/c3e1e084a068e5895710c43b034ced8ebef256e8) by [@Marcus172](https://github.com/Marcus172))
- 修复了客户端连接关闭后 daemon 内存增长的问题 ([9978988](https://github.com/getpaseo/paseo/commit/9978988e35409a018a52d0d7646f18b51e562346))
- 修复了以空格结尾的项目文件夹导致应用在加载时崩溃的问题 ([#5205](https://github.com/getpaseo/paseo/pull/5205) by [@L4XB](https://github.com/L4XB))
- 修复了 Agent 界面先于侧边栏打开时工作区标签缺失的问题 ([#5079](https://github.com/getpaseo/paseo/pull/5079) by [@morven-ai](https://github.com/morven-ai))
- 修复了工作区所在的磁盘或网络共享不可用时工作区消失的问题 ([#5227](https://github.com/getpaseo/paseo/pull/5227))
- 修复了会话导入失败导致已归档的 worktree 无法恢复的问题 ([#5238](https://github.com/getpaseo/paseo/pull/5238))
- 修复了 Paseo 移除 worktree 后已归档 Agent 的日志读取失败的问题 ([#5229](https://github.com/getpaseo/paseo/pull/5229))
- 修复了新创建的分支通过继承的上游推送到默认分支的问题 ([#5249](https://github.com/getpaseo/paseo/pull/5249))
- 修复了刷新后 fork 检出的拉取请求从工作区中消失的问题 ([#5221](https://github.com/getpaseo/paseo/pull/5221))
- 修复了 Agent 创建的本地工作区接受不存在的路径或文件的问题 ([#5322](https://github.com/getpaseo/paseo/pull/5322))
- 修复了聊天上传把原始文件名中的有效字符替换为下划线的问题 ([#5317](https://github.com/getpaseo/paseo/pull/5317))
- 修复了多选问题丢失已勾选的选项或输入的 Other 答案的问题 ([#5320](https://github.com/getpaseo/paseo/pull/5320) by [@ThePharmer](https://github.com/ThePharmer))
- 修复了底部面板打开时按 Android 返回键会离开当前界面的问题 ([#5245](https://github.com/getpaseo/paseo/pull/5245))
- 修复了语音模式在语音回复的各段之间播放思考提示音的问题 ([#5281](https://github.com/getpaseo/paseo/pull/5281))
- 修复了带附件发送的 Claude 斜杠命令以纯文本到达 Claude 的问题 ([#5240](https://github.com/getpaseo/paseo/pull/5240) by [@joecorkerton](https://github.com/joecorkerton))
- 修复了在没有收到响应的回合之后回退 Claude 的问题 ([#5285](https://github.com/getpaseo/paseo/pull/5285))
- 修复了在包含子 Agent 消息的回合之后回退 Claude 的问题 ([#5289](https://github.com/getpaseo/paseo/pull/5289))
- 修复了配置了持久时间线存储时刷新后 Agent 历史重复的问题 ([#5286](https://github.com/getpaseo/paseo/pull/5286))
- 修复了 OMP 自定义消息在 Provider 完成之前结束回合的问题 ([#3258](https://github.com/getpaseo/paseo/pull/3258))
- 修复了被停止的 OMP 回合显示为失败回合的问题 ([#5243](https://github.com/getpaseo/paseo/pull/5243))
- 修复了运行时已退出的 Pi 或 OMP Agent 无法通过 Stop 结束的问题 ([#5235](https://github.com/getpaseo/paseo/pull/5235))
- 修复了 OpenCode Agent 忽略其配置的权限规则的问题 ([#5296](https://github.com/getpaseo/paseo/pull/5296) by [@gurvancampion](https://github.com/gurvancampion))
- 修复了 Codex 的 Default 和 Read-only 模式把审批请求发送给 Auto-review 的问题 ([#5239](https://github.com/getpaseo/paseo/pull/5239) by [@HMWCS](https://github.com/HMWCS))
- 修复了从 Fast 模型切换到不支持 Fast 的模型后创建 Cursor Agent 的问题 ([#5274](https://github.com/getpaseo/paseo/pull/5274) by [@gengjiawen](https://github.com/gengjiawen))
- 修复了 Codex 中 GPT-6 Sol 和 GPT-6 Luna 缺少 Fast 控件的问题 ([#5273](https://github.com/getpaseo/paseo/pull/5273) by [@basilk15](https://github.com/basilk15), [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了 Claude 配置的 Fable 模型不在模型选择器中的问题 ([#5326](https://github.com/getpaseo/paseo/pull/5326) by [@noahg9](https://github.com/noahg9))
- 修复了 daemon 启动的 ACP 终端使用错误的 Agent 身份的问题 ([#5248](https://github.com/getpaseo/paseo/pull/5248))
- 修复了 daemon 重启后 Agent 已完成的插件会话显示为失败的问题 ([#5253](https://github.com/getpaseo/paseo/pull/5253))
- 修复了 Provider 会话关闭期间重新加载插件导致其子进程崩溃的问题 ([#5231](https://github.com/getpaseo/paseo/pull/5231))
- 修复了插件 Provider 请求失败导致 daemon 崩溃的问题 ([#5298](https://github.com/getpaseo/paseo/pull/5298))
- 修复了 Hub 执行无法为其创建的工作区设置标题的问题 ([#5302](https://github.com/getpaseo/paseo/pull/5302))
- 修复了无效的定时任务文件导致 daemon 无法启动的问题 ([#5301](https://github.com/getpaseo/paseo/pull/5301))
- 修复了空的 `paseo.pid` 导致 daemon 无法启动的问题 ([#5306](https://github.com/getpaseo/paseo/pull/5306))
- 修复了重启后被复用的 daemon PID 导致无法启动的问题 ([#5277](https://github.com/getpaseo/paseo/pull/5277))
- 修复了 `config.json` 带有 UTF-8 BOM 时 daemon 启动失败的问题 ([#5315](https://github.com/getpaseo/paseo/pull/5315))
- 修复了后台 daemon 的启动错误没有出现在报告的日志文件中的问题 ([#5332](https://github.com/getpaseo/paseo/pull/5332))
- 修复了针对无效 `config.json` 的 CLI 错误没有指出文件和出错字段的问题 ([#5337](https://github.com/getpaseo/paseo/pull/5337))
- 修复了密码被拒绝后 CLI 仍建议启动 daemon 的问题 ([#5310](https://github.com/getpaseo/paseo/pull/5310))
- 修复了受密码保护的桌面 daemon 缺少 Open in editor 的问题 ([#5335](https://github.com/getpaseo/paseo/pull/5335))
- 修复了 `paseo permit ls --json` 截短了 `permit allow` 和 `permit deny` 所需的请求 ID 的问题 ([#5305](https://github.com/getpaseo/paseo/pull/5305))
- 修复了副本缓存的存储持续拒绝写入时读取一直空转的问题 ([#5290](https://github.com/getpaseo/paseo/pull/5290))
- 修复了 MiniMax 卡片对未激活的 token 订阅显示原始错误的问题 ([#5258](https://github.com/getpaseo/paseo/pull/5258))
- 修复了带修饰键的 Backspace 无法设为自定义快捷键的问题 ([#5224](https://github.com/getpaseo/paseo/pull/5224))
- 修复了多步快捷键在两步之间应用更新时失败的问题 ([#5255](https://github.com/getpaseo/paseo/pull/5255) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了第二步按住修饰键时多步快捷键失败的问题 ([#5272](https://github.com/getpaseo/paseo/pull/5272))
- 修复了重新绑定的窗格聚焦快捷键在输入时失效的问题 ([#5287](https://github.com/getpaseo/paseo/pull/5287))

## 0.9.1 - 2026-09-22

### 新增

- 在 Claude Code 2.1.280 及更新版本上，Claude 目录新增 Opus 5.5 作为默认模型，支持 1M 上下文窗口和 Fast Mode ([#5200](https://github.com/getpaseo/paseo/pull/5200) by [@leonardourci](https://github.com/leonardourci), [@sebgalind0](https://github.com/sebgalind0), [@rp4ri](https://github.com/rp4ri))

### 修复

- 修复了应用重新连接 daemon 后侧边栏只保留最近有变化的对话的问题 ([#5189](https://github.com/getpaseo/paseo/pull/5189) by [@bagutzu](https://github.com/bagutzu))
- 修复了 Import session 只提供最新的 100 个 Codex 对话的问题 ([#5174](https://github.com/getpaseo/paseo/pull/5174) by [@3ae3ae](https://github.com/3ae3ae))
- 修复了 ID 带有次版本号的 Claude 模型（例如 Opus 5.5）在回合结束后于 Composer 中回退为其主版本的问题 ([#5200](https://github.com/getpaseo/paseo/pull/5200))

## 0.9.0 - 2026-09-22

### 新增

- 文件窗格新增 Cmd/Ctrl+F Find，可在可编辑文件中替换 ([#4589](https://github.com/getpaseo/paseo/pull/4589))
- 终端回滚缓冲区新增 Cmd/Ctrl+F Find ([#4650](https://github.com/getpaseo/paseo/pull/4650))
- 聊天新增 Cmd/Ctrl+F Find，包括已加载历史窗口之外的消息 ([#4765](https://github.com/getpaseo/paseo/pull/4765))
- 移动端 Changes 新增 Jump to file，在底部面板中打开已更改文件树 ([#4861](https://github.com/getpaseo/paseo/pull/4861))
- 检测到 PR 时，每个工作区会自动打开一次 Pull request 标签页 ([#4956](https://github.com/getpaseo/paseo/pull/4956))
- 新增可展开的计划卡片，被拒绝的计划默认折叠 ([#4756](https://github.com/getpaseo/paseo/pull/4756))
- 所选文件上传期间新增带加载图标的附件占位符 ([#4958](https://github.com/getpaseo/paseo/pull/4958))
- History 搜索中的工作区、Agent、项目和分支字段新增匹配高亮 ([#4945](https://github.com/getpaseo/paseo/pull/4945))

### 插件

- 新增从 npm 安装插件，包括有作用域的包、版本、标签和范围 ([#4975](https://github.com/getpaseo/paseo/pull/4975))
- 新增 `paseo plugin update`，支持 `--all`、`--check` 和 `--yes`，并在批准之前显示当前和拟更新的修订版本 ([#4975](https://github.com/getpaseo/paseo/pull/4975))
- Settings → Plugins 新增每个插件的描述、来源和已安装的修订版本 ([#4975](https://github.com/getpaseo/paseo/pull/4975))
- `navigation.openAgent()` 和 `navigation.openWorkspace()` 新增可选的 `serverId` ([#4942](https://github.com/getpaseo/paseo/pull/4942))
- 新增通过 `useHosts()` 发现主机，以及通过 `getPaseoClient(serverId)` 获取指定主机的 SDK 客户端 ([#4971](https://github.com/getpaseo/paseo/pull/4971))
- 新增 `openExternalUrl()` 和 `<ExternalLink>`，用于在 Paseo 之外打开 URL ([#4972](https://github.com/getpaseo/paseo/pull/4972))
- 新增 `navigation.openBrowser()`，用于在桌面端的工作区浏览器中打开 URL ([#4972](https://github.com/getpaseo/paseo/pull/4972))
- `registerSettings()` 现在返回一个带有 `read()` 和 `subscribe()` 的服务端设置句柄 ([#4674](https://github.com/getpaseo/paseo/pull/4674) by [@mcowger](https://github.com/mcowger))
- `assistant_message` 转换器现在在每次更新时都会收到完整的累计消息 ([#4675](https://github.com/getpaseo/paseo/pull/4675) by [@mcowger](https://github.com/mcowger), [@jegork](https://github.com/jegork))
- `tool_call` 转换器现在会在 Overview 分组之前收到每一个原始调用 ([#4675](https://github.com/getpaseo/paseo/pull/4675))
- 修复了插件会话的心跳租约过期后永久失去主机 API 的问题 ([#4912](https://github.com/getpaseo/paseo/pull/4912) by [@gpambrozio](https://github.com/gpambrozio))
- 修复了 Windows 上插件构建命令以 `spawn npm ENOENT` 失败的问题 ([#4776](https://github.com/getpaseo/paseo/pull/4776) by [@ABorakati](https://github.com/ABorakati))
- 修复了没有 `messageId` 的 ACP 文本块把一条回复拆成每块一条消息的问题 ([#4701](https://github.com/getpaseo/paseo/pull/4701) by [@L4XB](https://github.com/L4XB))
- 修复了嵌套的 Provider 子 Agent 显示为根 Agent 直接子项的问题 ([#4970](https://github.com/getpaseo/paseo/pull/4970))

### 变更

- History 搜索现在在按日期分组的结果中保持时间顺序，而不是按相关性重新排序 ([#4945](https://github.com/getpaseo/paseo/pull/4945))
- 工作区的 Restore 现在保持选中已归档的 Agent，并提供单独的 Unarchive 操作 ([#4736](https://github.com/getpaseo/paseo/pull/4736))
- 工作区错误界面的 Retry 改为 Reload，会重新打开到项目选择器 ([#4598](https://github.com/getpaseo/paseo/pull/4598))
- 关闭最后一个内容标签页后现在会留下 New 启动器，而不是一个无法使用的窗格 ([#4844](https://github.com/getpaseo/paseo/pull/4844))
- `paseo daemon start` 现在读取持久化的配置；已移除的配置标志会失败并给出迁移说明 ([#4575](https://github.com/getpaseo/paseo/pull/4575))

### 改进

- 回复流式输出时，粗体、斜体、删除线、行内代码和链接标签会保持格式 ([#4742](https://github.com/getpaseo/paseo/pull/4742))
- 一条三句话的回复，第一段语音音频的等待时间从 4.80 秒缩短到 0.95 秒 ([#4927](https://github.com/getpaseo/paseo/pull/4927))
- 在包含 213 个文件的工作区中，冷启动生成 diff 的时间从 11.45 秒缩短到 2.65 秒 ([#4676](https://github.com/getpaseo/paseo/pull/4676))
- 降低了桌面端内存占用：加载 daemon 管理后，Electron 主进程的 RSS 从 290.5 MiB 降至 152.1 MiB ([#5007](https://github.com/getpaseo/paseo/pull/5007))
- 打开的聊天在视图被回收、应用进入后台和重新连接时保持订阅 ([#4863](https://github.com/getpaseo/paseo/pull/4863))
- 聊天 toast 新增重新连接和 Updating messages 状态 ([#4863](https://github.com/getpaseo/paseo/pull/4863))
- 大文件上传期间在每个 128 KiB 分块之间让出主线程，使应用保持响应 ([#4958](https://github.com/getpaseo/paseo/pull/4958))
- 桌面窗口隐藏时，常驻的浏览器页面在两次截图之间进入空闲 ([#4646](https://github.com/getpaseo/paseo/pull/4646))

### 修复

- 修复了长对话中工具输出累积导致 daemon 堆内存耗尽的问题 ([#4838](https://github.com/getpaseo/paseo/pull/4838))
- 修复了重复提交为同一意图创建多个工作区或 Agent 的问题 ([#4442](https://github.com/getpaseo/paseo/pull/4442))
- 修复了关闭工作区中最后一个内容标签页后陷入崩溃循环的问题 ([#4844](https://github.com/getpaseo/paseo/pull/4844))
- 修复了已启用的 Provider 发布重复的模型 ID 时 New Agent 崩溃的问题 ([#4839](https://github.com/getpaseo/paseo/pull/4839))
- 修复了 Android 和 iOS 上长草稿延伸到聊天标题栏后面的问题 ([#4824](https://github.com/getpaseo/paseo/pull/4824))
- 修复了键盘关闭时 Android Composer 变高的问题 ([#4902](https://github.com/getpaseo/paseo/pull/4902))
- 修复了长按删除清空草稿后 Android Composer 仍保持原高度的问题 ([#4946](https://github.com/getpaseo/paseo/pull/4946))
- 修复了 Composer 变高时 New workspace 设置内容不向上移动的问题 ([#4973](https://github.com/getpaseo/paseo/pull/4973))
- 修复了在聊天中点击或选择文本时 Android 时间线滚走的问题 ([#5013](https://github.com/getpaseo/paseo/pull/5013))
- 修复了 Android 上 Paste image 在附件到达 Composer 之前就失败的问题 ([#4758](https://github.com/getpaseo/paseo/pull/4758))
- 修复了 Android 平板上 Provider 和模型选择器没有响应的问题 ([#4845](https://github.com/getpaseo/paseo/pull/4845) by [@cjcrjc](https://github.com/cjcrjc), [@mkuhl](https://github.com/mkuhl))
- 修复了 Linux 桌面包在没有 Chromium 沙箱的情况下启动的问题 ([#4447](https://github.com/getpaseo/paseo/pull/4447))
- 修复了 `paseo daemon stop` 关闭了所选 daemon 之外的 daemon 的问题 ([#4575](https://github.com/getpaseo/paseo/pull/4575))
- 修复了恢复的已归档工作区显示空的 Changes 和 Commits 的问题 ([#4926](https://github.com/getpaseo/paseo/pull/4926))
- 修复了被拒绝的计划显示在拒绝它的后续消息下方的问题 ([#4756](https://github.com/getpaseo/paseo/pull/4756))
- 修复了 Composer 获得焦点时 Cmd/Ctrl+F 无法打开聊天 Find 的问题 ([#4991](https://github.com/getpaseo/paseo/pull/4991))
- 修复了分支的远程是仓库 URL 时检测不到关联拉取请求的问题 ([#4862](https://github.com/getpaseo/paseo/pull/4862))
- 修复了插件过滤后的 Agent 列表替换了应用自己的目录订阅的问题 ([#4596](https://github.com/getpaseo/paseo/pull/4596))
- 修复了更新后的应用拒绝不支持独立订阅的 daemon 的问题 ([#4737](https://github.com/getpaseo/paseo/pull/4737))
- 修复了在 0.8.0 及更早的 daemon 上创建工作区和 Agent 失败，或 Agent 标题停留在 "Loading…" 的问题 ([#4895](https://github.com/getpaseo/paseo/pull/4895))
- 修复了 Cursor 模型显示另一个模型的思考选项的问题 ([#4180](https://github.com/getpaseo/paseo/pull/4180) by [@fidelix](https://github.com/fidelix))
- 修复了 Pi 模型选择器提供模型不支持的思考级别的问题 ([#4413](https://github.com/getpaseo/paseo/pull/4413) by [@mcowger](https://github.com/mcowger), [@therainisme](https://github.com/therainisme))
- 修复了 Pi 会话报告请求的思考级别而不是 Pi 实际应用的级别的问题 ([#4413](https://github.com/getpaseo/paseo/pull/4413))
- 修复了语音聊天的用户消息显示内部提示词包装而不是转写文本的问题 ([#4927](https://github.com/getpaseo/paseo/pull/4927))
- 修复了 History 和 Command Center 搜索匹配由不同单词中的字母拼成的查询的问题 ([#4945](https://github.com/getpaseo/paseo/pull/4945))
- 修复了触摸布局中工作区标题因隐藏的 diff 统计而过早截断的问题 ([#4698](https://github.com/getpaseo/paseo/pull/4698))
- 修复了拖动打开 Explorer 时显示 `+0 -0` 和 "No changes" 的问题 ([#4861](https://github.com/getpaseo/paseo/pull/4861))
- 修复了打开已保存的聊天时重新连接 toast 重新播放进入动画的问题 ([#4925](https://github.com/getpaseo/paseo/pull/4925))
- 修复了已更改文件底部面板中 Android 文件行周围出现凸起阴影的问题 ([#4898](https://github.com/getpaseo/paseo/pull/4898))

## 0.8.0 - 2026-09-10

Paseo 0.8 新增插件标题栏按钮、自定义 Provider 和更丰富的聊天组件，同时修复了桌面端更新和移动端键盘的问题。

**升级前须知**：macOS 桌面应用现在需要 macOS 13 或更新版本；Linux 和 Windows 的支持不变。为 0.7 编写的插件需要参考 [0.8 迁移指南](https://paseo.sh/docs/plugins/v0.8/migration)，包括分离的客户端/服务端入口以及修订后的 Composer 胶囊 API。

### 新增

- 新增 Agent 继续工作时 Codex 提出的问题的回答表单 ([#4587](https://github.com/getpaseo/paseo/pull/4587))
- 侧边栏菜单中已完成的工作区新增 Mark as unread ([#3603](https://github.com/getpaseo/paseo/pull/3603) by [@edihasaj](https://github.com/edihasaj))
- 在帮助菜单、Settings → About 和桌面端更新提示中新增应用内的 What's new 面板 ([#4576](https://github.com/getpaseo/paseo/pull/4576))
- 侧边栏底部、History 和 Command Center 新增 Import session ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Import session 新增搜索、分页和按工作区过滤 ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- Appearance 设置新增侧边栏项的排序和可见性控制 ([#4203](https://github.com/getpaseo/paseo/pull/4203))
- 时间线新增来自 Pi 扩展和 OpenCode 的 Provider 通知 ([#3411](https://github.com/getpaseo/paseo/pull/3411) by [@trim21](https://github.com/trim21))
- Web 和桌面端新增全屏 Mermaid 查看器 ([#4107](https://github.com/getpaseo/paseo/pull/4107) by [@gengjiawen](https://github.com/gengjiawen))
- Web diff 的右键菜单新增 Copy、Copy line 和 Select all ([#4229](https://github.com/getpaseo/paseo/pull/4229))
- ACP Provider 目录新增 Gajae Code ([#3471](https://github.com/getpaseo/paseo/pull/3471) by [@Yeachan-Heo](https://github.com/Yeachan-Heo))
- 新增按 Provider 禁用全部或部分 Paseo 工具的控制 ([#4277](https://github.com/getpaseo/paseo/pull/4277) by [@mcowger](https://github.com/mcowger))
- 在 fork 拉取请求的工作区中运行设置、自动终端或脚本之前新增显式批准 ([#4215](https://github.com/getpaseo/paseo/pull/4215))
- 新增 Hub 对现有 Agent 的后续消息，包括恢复已归档的工作区 ([#4354](https://github.com/getpaseo/paseo/pull/4354))
- Hub 执行新增 Provider 目录发现 ([#4242](https://github.com/getpaseo/paseo/pull/4242))

### 插件

- 新增自定义 Provider，可以有自己的图标、设置、权限和时间线渲染 ([#4314](https://github.com/getpaseo/paseo/pull/4314))
- 新增插件重新加载后的 Provider 会话恢复 ([#4629](https://github.com/getpaseo/paseo/pull/4629) by [@mcowger](https://github.com/mcowger))
- 新增自定义时间线组件和持久化的时间线行 ([e34aea2](https://github.com/getpaseo/paseo/commit/e34aea206e6ec7ac2d5fa9766db28fb221ae990c))
- 新增无需 Provider 回合即可运行的客户端斜杠命令 ([e34aea2](https://github.com/getpaseo/paseo/commit/e34aea206e6ec7ac2d5fa9766db28fb221ae990c))
- 在 Settings → Plugins 下新增插件设置界面 ([#4357](https://github.com/getpaseo/paseo/pull/4357))
- 新增 Agent 创建、回合、权限和归档事件的生命周期 hook ([#4435](https://github.com/getpaseo/paseo/pull/4435))
- 新增针对新 Agent 的 Provider、模型、环境变量、MCP 服务器和工作区隔离的转换 ([#4435](https://github.com/getpaseo/paseo/pull/4435))
- 新增标题栏按钮和 Composer 胶囊，支持操作、菜单、自定义弹出框和实时更新 ([#4577](https://github.com/getpaseo/paseo/pull/4577))
- 新增自定义弹窗主体，支持滚动、感知键盘的输入框和剪贴板操作 ([#4392](https://github.com/getpaseo/paseo/pull/4392))
- SDK 新增终端的创建、输入、捕获和管理 ([#4358](https://github.com/getpaseo/paseo/pull/4358))
- 新增通过 `paseo.projects.subscribe()` 实时订阅项目 ([#3983](https://github.com/getpaseo/paseo/pull/3983) by [@omercnet](https://github.com/omercnet))
- 新增通过 `agent.respondToPermission()` 响应权限请求 ([#3985](https://github.com/getpaseo/paseo/pull/3985) by [@omercnet](https://github.com/omercnet))
- 新增通过 `providers.listUsage()` 查询 Provider 用量 ([#4062](https://github.com/getpaseo/paseo/pull/4062) by [@ivanbrykov](https://github.com/ivanbrykov))
- 插件 manifest 新增支持的 Paseo 版本要求 ([#4430](https://github.com/getpaseo/paseo/pull/4430))
- 插件现在分为客户端和服务端入口，并使用针对各自运行时的 SDK 导入 ([#4347](https://github.com/getpaseo/paseo/pull/4347) by [@liujin0506](https://github.com/liujin0506), [@panrafal](https://github.com/panrafal))
- Composer 胶囊注册改为使用 `button`、`registration.update()` 和 `registration.remove()` ([#4577](https://github.com/getpaseo/paseo/pull/4577))
- `paseo plugin ls` 现在显示运行时状态、已安装的提交和加载错误，而无需联系远程 ([#4265](https://github.com/getpaseo/paseo/pull/4265))
- 修复了 Explorer 菜单中缺少工作区插件面板的问题 ([#4446](https://github.com/getpaseo/paseo/pull/4446))

### 变更

- 桌面应用现在需要 macOS 13 或更新版本；macOS 12 将不再收到桌面端更新 ([#4322](https://github.com/getpaseo/paseo/pull/4322))
- `--host` 改为全局 CLI 选项：`paseo --host <target> <command>` ([#4238](https://github.com/getpaseo/paseo/pull/4238))
- 侧边栏底部的 Home 按钮改为 Import session ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- `paseo hub init` 和默认的 `paseo hub deploy` 现在使用 `.paseo/triggers/` 中的组织触发器 ([#4517](https://github.com/getpaseo/paseo/pull/4517))
- Codex Fast 的可用性改为基于受支持的模型列表，包括 GPT-6 Astra ([#4640](https://github.com/getpaseo/paseo/pull/4640))
- CLI 安装现在解析到打过补丁的 React 19.1.x 版本 ([#4100](https://github.com/getpaseo/paseo/pull/4100) by [@liujin0506](https://github.com/liujin0506))

### 改进

- 回到应用时立即重新连接所有主机 ([#4160](https://github.com/getpaseo/paseo/pull/4160))
- 时间线和 Composer 一起移动，使移动端键盘过渡更平滑 ([#4275](https://github.com/getpaseo/paseo/pull/4275))
- 减少了打开大型 diff 时的卡顿 ([#4574](https://github.com/getpaseo/paseo/pull/4574))
- 只重新加载配置发生变化的 Provider ([#4332](https://github.com/getpaseo/paseo/pull/4332))
- 移除了空闲 SDK 连接上未请求的时间线和目录流量 ([#4470](https://github.com/getpaseo/paseo/pull/4470))
- App Diagnostics 新增 macOS 更新程序的诊断信息 ([#4322](https://github.com/getpaseo/paseo/pull/4322))

### 修复

- 修复了 macOS 桌面端更新关闭应用却没有安装新版本的问题 ([#4322](https://github.com/getpaseo/paseo/pull/4322))
- 修复了发布清单可用之前桌面更新程序就报告已是最新的问题 ([#4201](https://github.com/getpaseo/paseo/pull/4201))
- 修复了在 Linux `.deb`、RPM 和 tarball 安装中，从桌面端安装的 CLI 执行 `paseo restart` 失败的问题 ([#4207](https://github.com/getpaseo/paseo/pull/4207))
- 修复了打包后的 macOS Dock 图标显示过大的问题 ([#4389](https://github.com/getpaseo/paseo/pull/4389))
- 修复了使用工具栏按键或 Enter 时移动端终端键盘关闭又重新打开的问题 ([#4469](https://github.com/getpaseo/paseo/pull/4469))
- 修复了加载期间收到实时更新时缓存的对话和工作区列表无法显示的问题 ([#4436](https://github.com/getpaseo/paseo/pull/4436))
- 修复了应用在后台时回合完成后排队的消息不发送的问题 ([#4160](https://github.com/getpaseo/paseo/pull/4160))
- 修复了工作区归档后 Codex 重新加载和后续消息因 active-writer 错误而失败的问题 ([#4353](https://github.com/getpaseo/paseo/pull/4353))
- 修复了重复的 Claude 压缩更新留下多余的、一直转圈的 Compacting 行的问题 ([#4391](https://github.com/getpaseo/paseo/pull/4391) by [@tomgrin10](https://github.com/tomgrin10))
- 修复了扩展触发的回合之后 Pi Agent 卡在运行中的问题 ([#3849](https://github.com/getpaseo/paseo/pull/3849) by [@mjakl](https://github.com/mjakl))
- 修复了你切换到别处后，延迟完成的工作区创建仍会跳转过去的问题 ([#2986](https://github.com/getpaseo/paseo/pull/2986) by [@cleiter](https://github.com/cleiter))
- 修复了创建工作区后 New workspace 丢失所选模型的问题 ([#4401](https://github.com/getpaseo/paseo/pull/4401))
- 修复了创建工作区期间所选 Provider 消失导致崩溃的问题 ([#4332](https://github.com/getpaseo/paseo/pull/4332))
- 修复了模型选择器中 Codex 模型行一直显示 Loading 的问题 ([#4283](https://github.com/getpaseo/paseo/pull/4283) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了嵌套的子 Agent 显示在根 Agent 下而不是其实际父 Agent 下的问题 ([#4321](https://github.com/getpaseo/paseo/pull/4321))
- 修复了自主回合之间重复的工具调用 ID 产生重复时间线行的问题 ([140b0bb](https://github.com/getpaseo/paseo/commit/140b0bb716205cf0e00c0ff5b6b3c20af6c79413))
- 修复了某个 Provider 挂起时 Import session 一直加载的问题 ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- 修复了 Import session 忽略 Claude Code `/rename` 标题的问题 ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- 修复了导入会话会为已打开的目录创建重复工作区的问题 ([#4216](https://github.com/getpaseo/paseo/pull/4216))
- 修复了空的 ACP 会话出现在 Import session 中的问题 ([#4335](https://github.com/getpaseo/paseo/pull/4335))
- 修复了恢复的终端标题在加载前短暂显示 Terminal 的问题 ([#4553](https://github.com/getpaseo/paseo/pull/4553))
- 修复了 Web 和桌面端滚动时 diff 文件标题滞后的问题 ([#4240](https://github.com/getpaseo/paseo/pull/4240))
- 修复了在 Committed 和 Uncommitted 之间切换时 Changes 与其 diff 不同步的问题 ([#4199](https://github.com/getpaseo/paseo/pull/4199))
- 修复了 Mermaid 图表在流式输出期间缩小或在重新加载后损坏的问题 ([#4210](https://github.com/getpaseo/paseo/pull/4210))
- 修复了桌面端 Settings 导航在内存中保留已关闭视图的问题 ([#4228](https://github.com/getpaseo/paseo/pull/4228))
- 修复了 Windows 上文件监视器漏掉嵌套目录变化的问题 ([#4354](https://github.com/getpaseo/paseo/pull/4354))
- 修复了 daemon 的 Git 命令允许仓库的 `core.fsmonitor` 执行其自定义命令的问题 ([#4208](https://github.com/getpaseo/paseo/pull/4208))
- 修复了 OpenCode 2 会话的终端活动报告 ([#4300](https://github.com/getpaseo/paseo/pull/4300) by [@mr-karan](https://github.com/mr-karan))
- 修复了网站在加载完成前提供错误平台下载的问题 ([#4222](https://github.com/getpaseo/paseo/pull/4222))

## 0.7.2 - 2026-09-02

### 新增

- pi Agent 新增回合中引导，新消息可以到达正在进行的回合而不会中断它 ([#3752](https://github.com/getpaseo/paseo/pull/3752) by [@mcowger](https://github.com/mcowger))
- 托管在 Git 上的插件新增声明式构建命令和 monorepo 源路径 ([#4158](https://github.com/getpaseo/paseo/pull/4158))

### 改进

- 减少了在移动端观看流式输出的 Agent 时的 JS 卡顿 ([#4190](https://github.com/getpaseo/paseo/pull/4190))

### 修复

- 修复了打开和滚动大型或包含大量文件的 diff 时卡顿或崩溃的问题 ([#4174](https://github.com/getpaseo/paseo/pull/4174))
- 修复了 JS 卡顿跨越动画时移动端侧边栏和 Explorer 面板失去停靠位置的问题 ([#4190](https://github.com/getpaseo/paseo/pull/4190))
- 把渲染内容限制在 32,000 个字符，修复了单条超大助手消息导致时间线崩溃的问题 ([#4166](https://github.com/getpaseo/paseo/pull/4166))
- 修复了 Codex 0.151 及更高版本上分页线程的 Codex 回退失败的问题 ([#4119](https://github.com/getpaseo/paseo/pull/4119))
- 修复了按 Escape 关闭图片预览时同时中断正在运行的 Agent 的问题 ([#4161](https://github.com/getpaseo/paseo/pull/4161))
- 修复了 Windows 上 daemon 停止和重启跳过优雅关闭并遗留孤立 Agent 进程的问题 ([#4168](https://github.com/getpaseo/paseo/pull/4168))
- 修复了 OMP 启动无论配置的 RPC 超时是多少都在 10 秒时超时的问题 ([#4143](https://github.com/getpaseo/paseo/pull/4143) by [@Juns-g](https://github.com/Juns-g))
- 修复了没有可见提示词的已完成回合不显示完成时间的问题 ([#4170](https://github.com/getpaseo/paseo/pull/4170))
- 修复了文件标识元数据不可用时 Explorer 重命名会替换已存在文件的问题 ([#4171](https://github.com/getpaseo/paseo/pull/4171))

## 0.7.1 - 2026-09-01

### 新增

- 新增支持 1M 上下文窗口的 Claude Fable 5.1 ([#4179](https://github.com/getpaseo/paseo/pull/4179))

## 0.7.0 - 2026-08-31

### 变更

- 项目许可证改为 Apache-2.0 ([#3944](https://github.com/getpaseo/paseo/pull/3944))
- Cmd/Ctrl+E 改为切换 Explorer 的可见性，而不选择视图 ([#3896](https://github.com/getpaseo/paseo/pull/3896))
- 移动端默认内容文字大小从 15px 改为 16px ([#4111](https://github.com/getpaseo/paseo/pull/4111))

### 新增

- 新增直接从 Git 仓库安装和更新插件 ([#3920](https://github.com/getpaseo/paseo/pull/3920))
- 新增由插件定义的时间线转换和渲染 ([#3940](https://github.com/getpaseo/paseo/pull/3940))
- 新增从桌面端和 CLI 通过 SSH 连接到已有的远程 daemon ([#3989](https://github.com/getpaseo/paseo/pull/3989) by [@reidlevesque](https://github.com/reidlevesque))
- Command Center 新增工作区管理和布局操作 ([#3013](https://github.com/getpaseo/paseo/pull/3013) by [@cleiter](https://github.com/cleiter))
- 新增插件的上下文相关 Composer 胶囊贡献 ([#3956](https://github.com/getpaseo/paseo/pull/3956))
- 新增面向客户端插件的宿主 UI 基础组件 ([#3967](https://github.com/getpaseo/paseo/pull/3967))
- Paseo 工具调用新增可读的提示词、详情和结果 ([#4066](https://github.com/getpaseo/paseo/pull/4066))
- 工作区图片和助手时间线预览新增缩放和平移 ([#4032](https://github.com/getpaseo/paseo/pull/4032), [#4049](https://github.com/getpaseo/paseo/pull/4049), [#4064](https://github.com/getpaseo/paseo/pull/4064))
- 新增直接在首选的桌面编辑器中打开子文件夹 ([#3615](https://github.com/getpaseo/paseo/pull/3615) by [@caikovsky](https://github.com/caikovsky))
- 新增从插件界面导航到 Agent 和工作区 ([#3901](https://github.com/getpaseo/paseo/pull/3901) by [@omercnet](https://github.com/omercnet))
- 插件客户端界面新增由宿主渲染的图标 ([#3903](https://github.com/getpaseo/paseo/pull/3903) by [@omercnet](https://github.com/omercnet))
- 插件主题新增语义化的表面、边框、成功和警告颜色 ([#3898](https://github.com/getpaseo/paseo/pull/3898) by [@omercnet](https://github.com/omercnet))
- 公开的插件 SDK 新增已注册项目列表 ([#3899](https://github.com/getpaseo/paseo/pull/3899) by [@omercnet](https://github.com/omercnet))
- Command Center 新增按 PR 和 MR 编号搜索 ([#3008](https://github.com/getpaseo/paseo/pull/3008) by [@cleiter](https://github.com/cleiter))
- Agent SDK 句柄新增会话命令 ([#3719](https://github.com/getpaseo/paseo/pull/3719) by [@gpambrozio](https://github.com/gpambrozio), [@marvin-ambrozio](https://github.com/marvin-ambrozio))
- 新增 F-Droid 发布元数据和稳定版更新日志生成 ([#2501](https://github.com/getpaseo/paseo/pull/2501) by [@antonok-edm](https://github.com/antonok-edm))
- 文件、编辑器和 diff 新增 Astro 语法高亮 ([#3997](https://github.com/getpaseo/paseo/pull/3997))

### 改进

- 助手文本以稳定的视觉速率流式显示，而不是按到达时的块显示 ([#3612](https://github.com/getpaseo/paseo/pull/3612) by [@Tommypop2](https://github.com/Tommypop2))
- 在恢复无关缓存和网络加载之前先绘制缓存的对话 ([#3907](https://github.com/getpaseo/paseo/pull/3907))
- 普通 Agent 会话复用同一个 OpenCode 辅助进程，而不是每个 Agent 启动一个 ([#4009](https://github.com/getpaseo/paseo/pull/4009))
- 在预留的 API 配额内批量轮询 GitHub 拉取请求 ([#3825](https://github.com/getpaseo/paseo/pull/3825) by [@dezchai](https://github.com/dezchai))
- GitLab 和 Gitea 检查新增手动、需要操作和警告状态 ([#2337](https://github.com/getpaseo/paseo/pull/2337) by [@nllptrx](https://github.com/nllptrx))
- 冷启动时的拉取请求状态检查继续使用共享的 GitHub 批量路径 ([#4025](https://github.com/getpaseo/paseo/pull/4025))

### 修复

- 修复了 Claude 或 OMP 的 JSONL 进程在写入期间关闭导致 daemon 崩溃的问题 ([#4048](https://github.com/getpaseo/paseo/pull/4048))
- 修复了 Composer 销毁期间键盘重启导致 Android 首条消息提交崩溃的问题 ([#4044](https://github.com/getpaseo/paseo/pull/4044))
- 修复了移动端长草稿把 Composer 控件挡在键盘后面的问题 ([#4051](https://github.com/getpaseo/paseo/pull/4051))
- 修复了点击可选择文本时 Android 时间线发生偏移的问题 ([#4090](https://github.com/getpaseo/paseo/pull/4090))
- 修复了 Web 和 Electron 的 Composer 在提交后失去焦点的问题 ([#4067](https://github.com/getpaseo/paseo/pull/4067))
- 修复了 Android 语音输入在采集停止后让蓝牙音频保持通话质量路由的问题 ([#4069](https://github.com/getpaseo/paseo/pull/4069))
- 修复了放弃部分转写后语音输入重试超时的问题 ([#4065](https://github.com/getpaseo/paseo/pull/4065))
- 修复了立即提交语音输入时遗漏最新语音片段的问题 ([#3968](https://github.com/getpaseo/paseo/pull/3968))
- 修复了 iPad 桌面布局中模型选择器崩溃的问题 ([#3992](https://github.com/getpaseo/paseo/pull/3992) by [@yzim](https://github.com/yzim))
- 修复了 Provider 子 Agent 时间线中缺少 OpenCode 子会话提示词的问题 ([#4055](https://github.com/getpaseo/paseo/pull/4055) by [@mcowger](https://github.com/mcowger))
- 修复了从 History 打开已归档的 Agent 时 Agent 消失的问题 ([#4033](https://github.com/getpaseo/paseo/pull/4033))
- 修复了恢复的工作区标签页陷入协调循环的问题 ([#3987](https://github.com/getpaseo/paseo/pull/3987))
- 修复了已归档的工作区从持久缓存中重新出现的问题 ([#3975](https://github.com/getpaseo/paseo/pull/3975))
- 修复了 Grok 统一计费账号显示零额度而不是每周用量的问题 ([#4029](https://github.com/getpaseo/paseo/pull/4029) by [@Lite-G](https://github.com/Lite-G), [@claude](https://github.com/claude))
- 修复了 Git 进程排队时 daemon 重新连接停滞的问题 ([#3945](https://github.com/getpaseo/paseo/pull/3945))
- 修复了较慢的 Pi 和 OMP 启动请求在 30 秒后超时的问题 ([#4008](https://github.com/getpaseo/paseo/pull/4008))
- 修复了提交和 squash 合并绕过配置的 Git 签名的问题 ([#3976](https://github.com/getpaseo/paseo/pull/3976))
- 修复了 Android 系统导航栏遮挡 Commits 控件的问题 ([#4005](https://github.com/getpaseo/paseo/pull/4005))
- 修复了新的 Agent 工作显示为重新打开的任务的问题 ([#4068](https://github.com/getpaseo/paseo/pull/4068))
- 修复了 Markdown 中的字面字符被替换为排版符号的问题 ([#3253](https://github.com/getpaseo/paseo/pull/3253) by [@cleiter](https://github.com/cleiter))
- 修复了回退长对话时重放整个重建的时间线的问题 ([#3642](https://github.com/getpaseo/paseo/pull/3642))
- 修复了回退的提示词在已挂载的 iOS Composer 中仍为空白的问题 ([#3946](https://github.com/getpaseo/paseo/pull/3946))
- 修复了 iOS 上原生插件设置和异步客户端回调失败的问题 ([#3942](https://github.com/getpaseo/paseo/pull/3942))
- 修复了 ACP Agent 把终端能力报告为不可用的问题 ([#3910](https://github.com/getpaseo/paseo/pull/3910) by [@pmilanez](https://github.com/pmilanez))
- 修复了已取消的 Claude 权限请求留下过时权限卡片的问题 ([#3792](https://github.com/getpaseo/paseo/pull/3792))
- 修复了插件 daemon 会话隐藏非旧版 Provider 的 Agent 的问题 ([#3902](https://github.com/getpaseo/paseo/pull/3902) by [@omercnet](https://github.com/omercnet))
- 修复了手动允许的桌面端更新在就绪检查期间消失的问题 ([#3865](https://github.com/getpaseo/paseo/pull/3865))
- 修复了移动端 Changes 和拉取请求操作在 Explorer 之外打开的问题 ([#3867](https://github.com/getpaseo/paseo/pull/3867))
- 修复了旧版桌面构建删除新版构建写入的设置的问题 ([#3909](https://github.com/getpaseo/paseo/pull/3909) by [@cleiter](https://github.com/cleiter))
- 修复了从 Settings 返回后 Composer 高度闪烁的问题 ([#3943](https://github.com/getpaseo/paseo/pull/3943))
- 修复了 Light 主题中所选工作区没有可见高亮的问题 ([#3922](https://github.com/getpaseo/paseo/pull/3922) by [@wdaubney](https://github.com/wdaubney))
- 修复了滚动 diff 的顺序与 Changes 树不一致的问题 ([#3913](https://github.com/getpaseo/paseo/pull/3913) by [@cleiter](https://github.com/cleiter))
- 修复了 Close 操作的西班牙语翻译错误 ([#3934](https://github.com/getpaseo/paseo/pull/3934) by [@antonio](https://github.com/antonio))

## 0.6.1 - 2026-08-25

### 改进

- Command Center 现在可以以任意顺序匹配部分多词查询，并按相关性对可见结果排序 ([#2971](https://github.com/getpaseo/paseo/pull/2971) by [@cleiter](https://github.com/cleiter))

### 修复

- 修复了升级后持久化的 Side panel 标签页被放进 Explorer 而不是普通侧窗格的问题 ([#3861](https://github.com/getpaseo/paseo/pull/3861))
- 修复了桌面端和 Web 上按 Escape 后 Settings 仍保持打开的问题 ([#2828](https://github.com/getpaseo/paseo/pull/2828) by [@mcowger](https://github.com/mcowger))
- 修复了切换分支会隐藏当前拉取请求，或因已合并的拉取请求而触发自动归档的问题 ([#3799](https://github.com/getpaseo/paseo/pull/3799))

## 0.6.0 - 2026-08-25

### 变更

- 恢复了专用的 Explorer 侧边栏，默认包含 Files 和 Changes，取代 0.5.0 中引入的、由用户自行安排的空 Side panel ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- 在侧边打开的内容现在使用普通的、可关闭的工作区窗格，而不是 Explorer 侧边栏 ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- 恢复了平板上可调整大小的组合式 Explorer 停靠栏 ([#3826](https://github.com/getpaseo/paseo/pull/3826))

### 新增

- 新增按操作设置在主面板或侧边打开文件、更改、子 Agent 和拉取请求 ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- Explorer 中新增 New tab，并支持拖动兼容的文件、diff、Agent、终端、拉取请求和插件面板 ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- 新增独立的 Diff 标签页，同时在 Changes 中保留可选且会持久保存的内联 diff 模式 ([#3826](https://github.com/getpaseo/paseo/pull/3826))
- 新增 Windows 和 Linux 上的自定义窗口控件 ([#3826](https://github.com/getpaseo/paseo/pull/3826))

### 修复

- 修复了启动期间第一个事件流连接停滞时 OpenCode 回合失败的问题 ([#3814](https://github.com/getpaseo/paseo/pull/3814))
- 修复了 Provider 报告连接就绪之前 OpenCode 提示词就开始执行的问题 ([#3821](https://github.com/getpaseo/paseo/pull/3821))

## 0.5.2 - 2026-08-24

### 修复

- 修复了 Android 平板和折叠屏在非紧凑布局下工作区崩溃的问题 ([#3760](https://github.com/getpaseo/paseo/pull/3760) by [@jeid64](https://github.com/jeid64))
- 修复了共享同一配置的不同构建识别的设置不同时应用设置被重置的问题 ([#3787](https://github.com/getpaseo/paseo/pull/3787))

## 0.5.1 - 2026-08-23

### 修复

- 修复了 iOS 和 Android 上多行 Composer 在工作区和 Agent 切换后不再调整大小的问题 ([#3740](https://github.com/getpaseo/paseo/pull/3740))

## 0.5.0 - 2026-08-23

### 新增

- 新增实验性的受信任本地插件 ([#3222](https://github.com/getpaseo/paseo/pull/3222), [#3446](https://github.com/getpaseo/paseo/pull/3446), [#3465](https://github.com/getpaseo/paseo/pull/3465))
- Settings → Appearance 新增由插件贡献的应用主题 ([#3602](https://github.com/getpaseo/paseo/pull/3602) by [@ragokan](https://github.com/ragokan))
- 新增由用户自行安排的 Side panel，带有独立的标签页 ([#3287](https://github.com/getpaseo/paseo/pull/3287), [#3605](https://github.com/getpaseo/paseo/pull/3605))
- 新增浏览器风格的 New 标签页，带有锚定在窗格内的选择器 ([#3715](https://github.com/getpaseo/paseo/pull/3715), [#3735](https://github.com/getpaseo/paseo/pull/3735))
- Claude、Codex 和 OpenCode 新增回合中引导 ([#3394](https://github.com/getpaseo/paseo/pull/3394), [#3580](https://github.com/getpaseo/paseo/pull/3580) by [@mcowger](https://github.com/mcowger))
- 新增用于侧边栏组织和过滤的工作区标签 ([#3510](https://github.com/getpaseo/paseo/pull/3510) by [@cleiter](https://github.com/cleiter))
- 在活动 Agent 的 Composer 上方新增实时的工作区更改计数 ([#3682](https://github.com/getpaseo/paseo/pull/3682))
- Command Center 新增工作区面板、标签页和窗格操作 ([#3685](https://github.com/getpaseo/paseo/pull/3685))
- 新增 `paseo project`，可在终端中创建、列出、重命名和删除项目 ([#3460](https://github.com/getpaseo/paseo/pull/3460))
- 新增 `paseo reload`，无需重启 daemon 即可应用可在运行时安全生效的 `config.json` 更改 ([#3365](https://github.com/getpaseo/paseo/pull/3365))
- Host → Agents 新增 Paseo 技能管理，包括远程主机 ([#3451](https://github.com/getpaseo/paseo/pull/3451))
- 侧边栏显示菜单新增按项目过滤 ([#3563](https://github.com/getpaseo/paseo/pull/3563) by [@cleiter](https://github.com/cleiter))
- 工作区行新增可选显示的分支和项目名称 ([#3445](https://github.com/getpaseo/paseo/pull/3445))
- 新增拖放调整已固定工作区的顺序 ([#3341](https://github.com/getpaseo/paseo/pull/3341))
- 新增从模型选择器一键创建 Agent 配置 ([#3533](https://github.com/getpaseo/paseo/pull/3533))
- Open in editor 新增 Android Studio ([#3531](https://github.com/getpaseo/paseo/pull/3531), [#3614](https://github.com/getpaseo/paseo/pull/3614) by [@caikovsky](https://github.com/caikovsky))
- 一键 ACP Provider 目录新增 MiniMax Code ([#3457](https://github.com/getpaseo/paseo/pull/3457) by [@hetaoBackend](https://github.com/hetaoBackend))
- 新增 Nix 语法高亮 ([#3110](https://github.com/getpaseo/paseo/pull/3110) by [@Strainy](https://github.com/Strainy))
- 新增 Svelte 语法高亮 ([#3487](https://github.com/getpaseo/paseo/pull/3487), [#3534](https://github.com/getpaseo/paseo/pull/3534) by [@fiorelorenzo](https://github.com/fiorelorenzo))
- 新增引导式 Hub 设置，可连接 daemon 并部署一个兼容的入门 workflow ([#3651](https://github.com/getpaseo/paseo/pull/3651), [#3657](https://github.com/getpaseo/paseo/pull/3657), [#3677](https://github.com/getpaseo/paseo/pull/3677))

### 改进

- 主机重新连接期间立即恢复缓存的项目、工作区、Agent 和时间线 ([#3259](https://github.com/getpaseo/paseo/pull/3259), [#3329](https://github.com/getpaseo/paseo/pull/3329))
- 减少了桌面端和 Android 上长聊天时切换工作区的卡顿 ([#3447](https://github.com/getpaseo/paseo/pull/3447), [#3610](https://github.com/getpaseo/paseo/pull/3610))
- Web 和桌面端的 Composer 输入保持在帧预算之内 ([#3450](https://github.com/getpaseo/paseo/pull/3450))
- 大型 diff 在展开、滚动和评论时保持响应 ([#3422](https://github.com/getpaseo/paseo/pull/3422))
- 通过有界渲染使大型只读源码预览保持响应 ([#3665](https://github.com/getpaseo/paseo/pull/3665))
- 长时间运行的 Agent 时间线不再完整重写对话记录到磁盘 ([#3647](https://github.com/getpaseo/paseo/pull/3647))
- 拉取请求检查新增结果摘要，并优先分组显示失败项 ([#3483](https://github.com/getpaseo/paseo/pull/3483))
- 子 Agent 和任务跟踪器移到了 Composer 上方的胶囊中 ([#3482](https://github.com/getpaseo/paseo/pull/3482))
- 移动端 Agent 配置简化为一个选项面板 ([#3424](https://github.com/getpaseo/paseo/pull/3424))
- 在紧凑布局中，汇总的工具调用组改为在实时更新的底部面板中打开 ([#3619](https://github.com/getpaseo/paseo/pull/3619))
- 为聊天、Composer、Markdown 和审查文本新增单独的 Content 文字大小设置 ([#3637](https://github.com/getpaseo/paseo/pull/3637))
- Pi 的用量和上下文计量在回合进行中更新 ([#3532](https://github.com/getpaseo/paseo/pull/3532))
- Archive finished 现在会归档栏中所有已完成的子 Agent ([#3368](https://github.com/getpaseo/paseo/pull/3368))
- 自动的 Setup 标签页现在只在工作区设置失败后出现 ([#3634](https://github.com/getpaseo/paseo/pull/3634))
- Settings 中的 Default send 改为下拉菜单 ([#3644](https://github.com/getpaseo/paseo/pull/3644))
- 桌面应用和 CLI 中的配对链接新增“等同于密码”的警告 ([#3734](https://github.com/getpaseo/paseo/pull/3734))
- 修正了俄语界面翻译和术语 ([#3586](https://github.com/getpaseo/paseo/pull/3586) by [@timz](https://github.com/timz))

### 修复

- 修复了文本框和移动端终端中 CJK 输入法组字被取消的问题 ([#2811](https://github.com/getpaseo/paseo/pull/2811), [#3343](https://github.com/getpaseo/paseo/pull/3343), [#3391](https://github.com/getpaseo/paseo/pull/3391), [#3462](https://github.com/getpaseo/paseo/pull/3462), [#3517](https://github.com/getpaseo/paseo/pull/3517) by [@northsea4](https://github.com/northsea4), [@jimersylee](https://github.com/jimersylee), [@ZacharyZcR](https://github.com/ZacharyZcR), [@chulmin-dev](https://github.com/chulmin-dev))
- 修复了事件流断开时 OpenCode 回合失败的问题 ([#3395](https://github.com/getpaseo/paseo/pull/3395))
- 修复了启动较慢或加载大量插件时 OpenCode Agent 超时的问题 ([#3578](https://github.com/getpaseo/paseo/pull/3578), [#3621](https://github.com/getpaseo/paseo/pull/3621) by [@BrianAguilarWasco](https://github.com/BrianAguilarWasco))
- 修复了不相关的已合并拉取请求导致工作区被归档的问题 ([#3425](https://github.com/getpaseo/paseo/pull/3425))
- 修复了在已加载的桌面浏览器页面上 Annotate element 和 Screenshot element 没有反应的问题 ([#3187](https://github.com/getpaseo/paseo/pull/3187) by [@dgk-dev](https://github.com/dgk-dev))
- 修复了 heartbeat 运行后重复出现复制和 fork 页脚的问题 ([#3484](https://github.com/getpaseo/paseo/pull/3484))
- 修复了只通过 `cursor-agent` 登录的主机上 Cursor 套餐用量的问题 ([#3486](https://github.com/getpaseo/paseo/pull/3486) by [@Lite-G](https://github.com/Lite-G))
- 修复了移动端 Composer 在提交后仍保留已发送文本的问题 ([#3564](https://github.com/getpaseo/paseo/pull/3564))
- 修复了多行 Composer 在工作区和草稿的生命周期之间保留过时高度的问题 ([#3681](https://github.com/getpaseo/paseo/pull/3681), [#3740](https://github.com/getpaseo/paseo/pull/3740))
- 修复了目标仓库被配置为 `upstream` 时检出拉取请求的问题 ([#2997](https://github.com/getpaseo/paseo/pull/2997) by [@mcowger](https://github.com/mcowger))
- 修复了 Claude 或 Codex 等待权限时 Composer 的引导消息一直未被读取的问题 ([#3585](https://github.com/getpaseo/paseo/pull/3585) by [@cleiter](https://github.com/cleiter))
- 修复了检出状态变化后 Changes 打开空比较的问题 ([#3636](https://github.com/getpaseo/paseo/pull/3636))
- 修复了自动重试成功期间 Pi 聊天以错误状态结束的问题 ([#3639](https://github.com/getpaseo/paseo/pull/3639))
- 修复了 macOS 钥匙串中有多个凭据项时 Claude 用量显示为不可用的问题 ([#3597](https://github.com/getpaseo/paseo/pull/3597) by [@t-benoit](https://github.com/t-benoit))
- 修复了 Provider 用量检查覆盖 Claude 或 Codex 凭据文件的问题 ([#3442](https://github.com/getpaseo/paseo/pull/3442) by [@danberindei](https://github.com/danberindei))
- 修复了原生线程在 Paseo 之外被归档后活动的 Codex Agent 无法打开的问题 ([#3334](https://github.com/getpaseo/paseo/pull/3334))
- 修复了 Provider 已经结束回合后 Agent 仍然无法停止的问题 ([#3742](https://github.com/getpaseo/paseo/pull/3742))
- 修复了创建 worktree 时拒绝包含大写字母、下划线或点的合法 Git 分支名的问题 ([#3591](https://github.com/getpaseo/paseo/pull/3591))
- 修复了 New Workspace 中项目图标显示过时图片的问题 ([#3600](https://github.com/getpaseo/paseo/pull/3600))
- 修复了格式错误的 SVG 项目图标导致 iOS 应用崩溃的问题 ([#3711](https://github.com/getpaseo/paseo/pull/3711) by [@omercnet](https://github.com/omercnet))
- 修复了固定项目唯一的工作区后其 New workspace 操作被隐藏的问题 ([#3722](https://github.com/getpaseo/paseo/pull/3722) by [@yugui923](https://github.com/yugui923))
- 修复了工作区布局变化绕过时间线重试退避的问题 ([#3736](https://github.com/getpaseo/paseo/pull/3736))
- 修复了全新安装解析到未经该版本验证的 Provider SDK 版本的问题 ([#3678](https://github.com/getpaseo/paseo/pull/3678))

## 0.4.0 - 2026-08-13

### 破坏性变更

- 移除了 `paseo chat` 和 `paseo loop` ([#3053](https://github.com/getpaseo/paseo/pull/3053))

### 新增

- 新增主机级的 Agent 配置，可复用 Provider、模型、模式、思考和功能设置 ([#3208](https://github.com/getpaseo/paseo/pull/3208))
- Cmd/Ctrl+P 新增工作区文件搜索 ([#3059](https://github.com/getpaseo/paseo/pull/3059))
- Files 和 Changes 新增文件和文件夹操作 ([#3027](https://github.com/getpaseo/paseo/pull/3027) by [@nikuscs](https://github.com/nikuscs))
- 聊天和 Markdown 预览新增可交互的 Mermaid 图表 ([#2306](https://github.com/getpaseo/paseo/pull/2306) by [@dmeledon](https://github.com/dmeledon))
- 在 Composer 上方和时间线中新增实时任务进度 ([#3227](https://github.com/getpaseo/paseo/pull/3227))
- 新增用于生成工作区标题、分支名、提交和拉取请求草稿的模型设置 ([#3215](https://github.com/getpaseo/paseo/pull/3215))
- 新增受支持的 `@getpaseo/client` TypeScript SDK ([#3141](https://github.com/getpaseo/paseo/pull/3141))
- CLI 新增 Provider 安装诊断 ([#3243](https://github.com/getpaseo/paseo/pull/3243))
- CLI 新增工作区重命名 ([#3209](https://github.com/getpaseo/paseo/pull/3209) by [@martinhanzik](https://github.com/martinhanzik))

### 改进

- Markdown 预览新增居中的阅读布局和格式化的 YAML front matter ([#3240](https://github.com/getpaseo/paseo/pull/3240))
- Command Center 新增侧边栏分组 ([#3063](https://github.com/getpaseo/paseo/pull/3063) by [@cleiter](https://github.com/cleiter))
- 主题快捷键现在包含所有内置主题 ([#3214](https://github.com/getpaseo/paseo/pull/3214))
- 移除了空闲工作区的定期 Git 轮询 ([#3323](https://github.com/getpaseo/paseo/pull/3323))
- Provider 目录刷新设置为可配置的两分钟期限 ([#3322](https://github.com/getpaseo/paseo/pull/3322))

### 修复

- 修复了主机睡眠或 daemon worker 停滞后终端会话丢失的问题 ([#3235](https://github.com/getpaseo/paseo/pull/3235), [#3263](https://github.com/getpaseo/paseo/pull/3263))
- 修复了归档工作区时 daemon 挂起的问题 ([#3107](https://github.com/getpaseo/paseo/pull/3107))
- 修复了项目分布在多台主机上时 Android 上 New Workspace 崩溃的问题 ([#3241](https://github.com/getpaseo/paseo/pull/3241))
- 修复了 Provider 缓存耗尽 Android 本地存储的问题 ([#3234](https://github.com/getpaseo/paseo/pull/3234))
- 修复了连接中断期间语音输入录音丢失的问题 ([#3159](https://github.com/getpaseo/paseo/pull/3159))
- 修复了新工作区复用已有 worktree 的问题 ([#3224](https://github.com/getpaseo/paseo/pull/3224))
- 修复了新 worktree 忽略 Project Settings 中保存的设置命令的问题 ([#3233](https://github.com/getpaseo/paseo/pull/3233))
- 修复了所选基础分支包含不同的 `paseo.json` 时新 worktree 变脏的问题 ([#3311](https://github.com/getpaseo/paseo/pull/3311))
- 修复了已移除的主机仍继续收到推送通知的问题 ([#3176](https://github.com/getpaseo/paseo/pull/3176))
- 修复了权限提示或工作区关闭后委派 Agent 的通知停止的问题 ([#3177](https://github.com/getpaseo/paseo/pull/3177), [#3192](https://github.com/getpaseo/paseo/pull/3192) by [@thomasvan](https://github.com/thomasvan), [@wilgon456](https://github.com/wilgon456))
- 修复了模型目录超过 protocol-v1 帧大小限制时 OMP Agent 无法启动的问题 ([#3184](https://github.com/getpaseo/paseo/pull/3184) by [@pi3123](https://github.com/pi3123))
- 修复了 OpenCode 模型无法回到默认变体的问题 ([#3281](https://github.com/getpaseo/paseo/pull/3281))
- 修复了已完成的 Codex 子 Agent 仍被标记为活动的问题 ([#3188](https://github.com/getpaseo/paseo/pull/3188) by [@Strainy](https://github.com/Strainy))
- 修复了 Codex 压缩后回合仍被标记为工作中的问题 ([#3211](https://github.com/getpaseo/paseo/pull/3211) by [@edihasaj](https://github.com/edihasaj))
- 修复了使用当前 Cursor 登录时的 Cursor 用量 ([#2704](https://github.com/getpaseo/paseo/pull/2704) by [@QuteSaltyFish](https://github.com/QuteSaltyFish))
- 修复了 SVG 项目图标在移动端渲染为空白的问题 ([#2579](https://github.com/getpaseo/paseo/pull/2579) by [@colonelpanic8](https://github.com/colonelpanic8))
- 修复了持久化缓存不兼容时崩溃的问题 ([#3289](https://github.com/getpaseo/paseo/pull/3289))
- 修复了打开的委派 Agent 随其父 Agent 一起被归档的问题 ([#3279](https://github.com/getpaseo/paseo/pull/3279))
- 修复了配置包含所选 Provider 不支持的模式时创建 Agent 的问题 ([#3331](https://github.com/getpaseo/paseo/pull/3331))
- 修复了 Claude Agent 需要等待 Paseo 十分钟 MCP 超时的问题 ([#3315](https://github.com/getpaseo/paseo/pull/3315))
- 修复了 Hermes Agent 的 Copy resume command ([#3300](https://github.com/getpaseo/paseo/pull/3300) by [@desmond-rai](https://github.com/desmond-rai))

## 0.3.1 - 2026-08-09

### 新增

- 可以取消分配键盘快捷键，并在快捷键帮助中查看实际生效的绑定 ([#2510](https://github.com/getpaseo/paseo/pull/2510) by [@cleiter](https://github.com/cleiter), [#2985](https://github.com/getpaseo/paseo/pull/2985) by [@cleiter](https://github.com/cleiter))
- 可以选择 Pure black 主题 ([#3012](https://github.com/getpaseo/paseo/pull/3012) by [@shrimpwtf](https://github.com/shrimpwtf))

### 改进

- 正在运行的 Agent 使用更清晰的动画状态圆环 ([c0daf8e](https://github.com/getpaseo/paseo/commit/c0daf8e066e0d7379723a2a6ddea20afc71ead20) by [@cleiter](https://github.com/cleiter))
- 在文件监视器失败、Git 活动繁重以及大型共享 worktree 仓库中，工作区 Git 更新保持响应 ([#3056](https://github.com/getpaseo/paseo/pull/3056), [#3033](https://github.com/getpaseo/paseo/pull/3033) by [@dwyanewang](https://github.com/dwyanewang), [#3078](https://github.com/getpaseo/paseo/pull/3078))
- Kimi 用量可以正确刷新，并显示五小时限额和推理级别 ([#2743](https://github.com/getpaseo/paseo/pull/2743) by [@UnbrokenHunter](https://github.com/UnbrokenHunter))
- 可以用触摸调整桌面侧边栏的大小 ([#2953](https://github.com/getpaseo/paseo/pull/2953) by [@colonelpanic8](https://github.com/colonelpanic8))

### 修复

- macOS 上的局域网直接连接恢复正常 ([#3071](https://github.com/getpaseo/paseo/pull/3071))
- 桌面端更新检查在各平台下载仍在发布时不再报告错误 ([#3076](https://github.com/getpaseo/paseo/pull/3076))
- 复制的列表跨越选区边界时保留其标记 ([#3055](https://github.com/getpaseo/paseo/pull/3055))
- 切换主机时保持选中当前活动的项目 ([#3051](https://github.com/getpaseo/paseo/pull/3051))
- New Workspace 把项目和隔离控件保持在 Composer 内 ([#3050](https://github.com/getpaseo/paseo/pull/3050))
- 可以从移动端会话菜单重命名会话 ([#2924](https://github.com/getpaseo/paseo/pull/2924) by [@kaspesi](https://github.com/kaspesi))
- 桌面通知声音恢复播放 ([#2582](https://github.com/getpaseo/paseo/pull/2582) by [@gstamp](https://github.com/gstamp))
- Codex 斜杠命令不再包含已禁用的技能 ([#2759](https://github.com/getpaseo/paseo/pull/2759) by [@jasonhnd](https://github.com/jasonhnd))
- 精确的被忽略文件路径可以正确解析 ([#3042](https://github.com/getpaseo/paseo/pull/3042) by [@cleiter](https://github.com/cleiter))
- Claude 问题通知会概括所请求的输入 ([#2925](https://github.com/getpaseo/paseo/pull/2925) by [@SihyeonJeon](https://github.com/SihyeonJeon))
- 崩溃界面保持可读，并且重试操作始终可用 ([#3043](https://github.com/getpaseo/paseo/pull/3043))

## 0.3.0 - 2026-08-08

### 新增

- 全新的移动端终端，支持文本选择、复制、粘贴和更快的渲染 ([#1607](https://github.com/getpaseo/paseo/pull/1607), [#2830](https://github.com/getpaseo/paseo/pull/2830))
- 重新设计的侧边栏，状态颜色更清晰，各行更易于浏览 ([#2340](https://github.com/getpaseo/paseo/pull/2340) by [@kaspesi](https://github.com/kaspesi), [#2335](https://github.com/getpaseo/paseo/pull/2335), [#2416](https://github.com/getpaseo/paseo/pull/2416) by [@nikuscs](https://github.com/nikuscs), [#2711](https://github.com/getpaseo/paseo/pull/2711))
  - 可以选择侧边栏工作区行显示的内容：主机、拉取请求、检查和脚本
  - 可以为每台主机命名并设置颜色 ([#2790](https://github.com/getpaseo/paseo/pull/2790))
- 可以按工作区、Agent 和分支搜索历史记录 ([#2995](https://github.com/getpaseo/paseo/pull/2995))
- 支持韩语界面 ([#2895](https://github.com/getpaseo/paseo/pull/2895) by [@himomohi](https://github.com/himomohi), [@Kesta-bos](https://github.com/Kesta-bos))
- 可以从 Command Center 执行 git 和工作区操作 ([#2749](https://github.com/getpaseo/paseo/pull/2749))
- 可以从 Command Center 更改模型、推理、模式、计划和 fast ([#2274](https://github.com/getpaseo/paseo/pull/2274) by [@kedrzu](https://github.com/kedrzu))
- 可以在 Agent 运行时 fork 它 ([#2638](https://github.com/getpaseo/paseo/pull/2638) by [@kaspesi](https://github.com/kaspesi))
- 可以直接从 New Workspace 启动终端 ([#2941](https://github.com/getpaseo/paseo/pull/2941))
- 可以在聊天中的提示词之间跳转 ([#2792](https://github.com/getpaseo/paseo/pull/2792))
- 可以预览 HTML 文件 ([#2712](https://github.com/getpaseo/paseo/pull/2712) by [@nicholas-salgueiro-britecore](https://github.com/nicholas-salgueiro-britecore), [@nickmaglowsch](https://github.com/nickmaglowsch))
- 可以在子 Agent 栏中查看 Claude workflow ([#2933](https://github.com/getpaseo/paseo/pull/2933))
- 可以选择 Paseo 安装哪些编排技能 ([#2680](https://github.com/getpaseo/paseo/pull/2680))
- 可以用一个设置批准所有 ACP 工具调用 ([#2752](https://github.com/getpaseo/paseo/pull/2752))
- 可以为直接主机连接添加自定义 HTTP 头 ([#2922](https://github.com/getpaseo/paseo/pull/2922))
- 可以选择本地分支或其对应的 origin 分支作为新 worktree 的基础 ([#2328](https://github.com/getpaseo/paseo/pull/2328) by [@mcowger](https://github.com/mcowger))
- 可以在移动端从剪贴板粘贴图片 ([#2793](https://github.com/getpaseo/paseo/pull/2793))

### 改进

- Provider 数据缓存在客户端中，启动更快
- 最近的聊天在后台保持实时，切换回去时立即显示最新消息 ([#2842](https://github.com/getpaseo/paseo/pull/2842))
- 从 Settings 返回工作区更快 ([#2791](https://github.com/getpaseo/paseo/pull/2791))
- 大型仓库中的工作区 Git 状态保持响应 ([#2979](https://github.com/getpaseo/paseo/pull/2979))
- 在繁忙的机器上 Paseo 运行更少的 git 进程 ([#2797](https://github.com/getpaseo/paseo/pull/2797))
- 复制助手回复的一部分时保留其列表、链接和格式 ([#2808](https://github.com/getpaseo/paseo/pull/2808), [#2930](https://github.com/getpaseo/paseo/pull/2930), [#2935](https://github.com/getpaseo/paseo/pull/2935) by [@cleiter](https://github.com/cleiter))
- 可以查看原生 Claude 子 Agent 的完整对话 ([#2498](https://github.com/getpaseo/paseo/pull/2498) by [@ebg1223](https://github.com/ebg1223), [#2760](https://github.com/getpaseo/paseo/pull/2760))
- OpenCode 子 Agent 显示其任务、类型、模型和 token 用量 ([#2909](https://github.com/getpaseo/paseo/pull/2909) by [@BrianAguilarWasco](https://github.com/BrianAguilarWasco))
- Pi 委派的任务显示其生命周期状态 ([#2891](https://github.com/getpaseo/paseo/pull/2891))
- Claude 会为新工作区记住模型和思考选择 ([#2912](https://github.com/getpaseo/paseo/pull/2912))
- OMP 上下文用量在回合进行中更新 ([#2503](https://github.com/getpaseo/paseo/pull/2503) by [@theslava](https://github.com/theslava))
- OpenCode 根据自身的忙碌状态报告后台活动 ([#2696](https://github.com/getpaseo/paseo/pull/2696) by [@desflynn](https://github.com/desflynn))
- 桌面浏览器标签页在焦点变化和自动化过程中保持状态 ([#2907](https://github.com/getpaseo/paseo/pull/2907))
- 新 worktree 从跟踪的上游分支开始 ([#2848](https://github.com/getpaseo/paseo/pull/2848))
- 生成的工作区标题会描述任务 ([#2755](https://github.com/getpaseo/paseo/pull/2755))
- 配对设备时，中继访问需要手动开启 ([#2706](https://github.com/getpaseo/paseo/pull/2706))
- 录音和播放停止时，语音模式会释放音频会话 ([#2866](https://github.com/getpaseo/paseo/pull/2866) by [@kaspesi](https://github.com/kaspesi))
- 工作区建议会跳过被 Git 忽略的数据 ([#2902](https://github.com/getpaseo/paseo/pull/2902))
- 重新连接消息会区分 daemon 重启和网络中断 ([#2931](https://github.com/getpaseo/paseo/pull/2931))
- 文件变化或被删除时，文件查看器显示一个准确的状态 ([#2670](https://github.com/getpaseo/paseo/pull/2670), [#2694](https://github.com/getpaseo/paseo/pull/2694))
- Nix 桌面包更小 ([#2550](https://github.com/getpaseo/paseo/pull/2550) by [@colonelpanic8](https://github.com/colonelpanic8))
- Nix 桌面应用在 Linux 和 macOS 上使用正确的图标 ([#2506](https://github.com/getpaseo/paseo/pull/2506), [#2783](https://github.com/getpaseo/paseo/pull/2783) by [@colonelpanic8](https://github.com/colonelpanic8))
- 可以在 macOS 上通过 Nix flake 构建 Paseo Desktop ([#2556](https://github.com/getpaseo/paseo/pull/2556) by [@colonelpanic8](https://github.com/colonelpanic8))

### 修复

- Pi 0.84 Agent 不再在每条提示词上陷入崩溃循环 ([#2978](https://github.com/getpaseo/paseo/pull/2978) by [@dundunHa](https://github.com/dundunHa))
- 工作区文件监视不再导致 daemon 停滞 ([#2858](https://github.com/getpaseo/paseo/pull/2858))
- 重新连接或恢复后消息不再重复或乱序到达 ([#2789](https://github.com/getpaseo/paseo/pull/2789), [#2718](https://github.com/getpaseo/paseo/pull/2718))
- 在所有桌面操作系统上，Git 状态和 diff 都能识别嵌套文件夹中的变化 ([#2775](https://github.com/getpaseo/paseo/pull/2775))
- Claude 运行时失败会报告错误，而不是让工作区停留在空闲状态 ([#2910](https://github.com/getpaseo/paseo/pull/2910) by [@nickmaglowsch](https://github.com/nickmaglowsch))
- Claude 重放不再留下过时的运行中子 Agent ([#2876](https://github.com/getpaseo/paseo/pull/2876) by [@cleiter](https://github.com/cleiter))
- Claude Opus 5 会显示 Fast 开关 ([#2939](https://github.com/getpaseo/paseo/pull/2939) by [@cleiter](https://github.com/cleiter))
- Provider 进程退出时 Agent 会以错误停止 ([#2757](https://github.com/getpaseo/paseo/pull/2757))
- 取消 OpenCode 回合不再破坏下一个回合 ([#2662](https://github.com/getpaseo/paseo/pull/2662))
- ACP 权限提示不再在回合中途消失 ([#2762](https://github.com/getpaseo/paseo/pull/2762))
- 原生子 Agent 运行时，工作区不再显示为空闲 ([#2777](https://github.com/getpaseo/paseo/pull/2777))
- 回合被中断后终端活动会停止 ([#2942](https://github.com/getpaseo/paseo/pull/2942))
- Windows 终端处理延迟的启动失败时不再崩溃
- 重新创建的工作区文件夹不再被错误地保持为已归档 ([#2987](https://github.com/getpaseo/paseo/pull/2987))
- 恢复已合并的工作区后不再处于非活动状态 ([#2714](https://github.com/getpaseo/paseo/pull/2714))
- 切换工作区不再让聊天滚离你正在阅读的位置 ([#2838](https://github.com/getpaseo/paseo/pull/2838))
- 对话重新加载时图片保持在原位
- 移动端侧边栏中的滑动和拖动手势可以正常使用 ([#2709](https://github.com/getpaseo/paseo/pull/2709))
- 语音输入的提示词在提交时不再消失 ([#2745](https://github.com/getpaseo/paseo/pull/2745))
- Android 上 Composer 保持在键盘上方
- 在移动端使用输入法输入时不再丢失组字文本
- 切换标签页时 Composer 工具栏不再闪烁 ([#2937](https://github.com/getpaseo/paseo/pull/2937))
- 切换主机时保持选中你所选的项目 ([#2700](https://github.com/getpaseo/paseo/pull/2700))
- 主机连接选项在 Settings 和桌面端刷新后保持选中 ([#2905](https://github.com/getpaseo/paseo/pull/2905))
- 切换分支后拉取请求面板会更新 ([#2699](https://github.com/getpaseo/paseo/pull/2699))
- New Workspace 会立即显示其隔离控件 ([#2702](https://github.com/getpaseo/paseo/pull/2702))
- 侧边栏快捷键会退出专注模式 ([#2717](https://github.com/getpaseo/paseo/pull/2717))
- 由 NixOS 服务启动的 Agent 不再以生产模式运行 ([#2697](https://github.com/getpaseo/paseo/pull/2697) by [@shin-sakata](https://github.com/shin-sakata))

## 0.2.5 - 2026-07-30

### 修复

- 修复了 Linux Debian 包 ([#2654](https://github.com/getpaseo/paseo/pull/2654) by [@Neumannzc](https://github.com/Neumannzc))

## 0.2.4 - 2026-07-30

### 新增

- 可以从 CLI 设置 Agent 的思考级别 ([#2533](https://github.com/getpaseo/paseo/pull/2533))
- 创建工作区时可以用 ⌘P / Ctrl+P 切换项目 ([#2110](https://github.com/getpaseo/paseo/pull/2110) by [@turtleDev](https://github.com/turtleDev))
- 可以从侧边栏打开项目或工作区文件夹 ([#2491](https://github.com/getpaseo/paseo/pull/2491) by [@PTK030](https://github.com/PTK030))
- 在聊天上向上轻扫即可收起键盘 ([#2417](https://github.com/getpaseo/paseo/pull/2417) by [@nllptrx](https://github.com/nllptrx))
- 自定义 Provider 可以读取 Agent 的工作目录 ([#2563](https://github.com/getpaseo/paseo/pull/2563))

### 修复

- 在多台机器上添加的同一个仓库在侧边栏中显示为一个项目 ([#2565](https://github.com/getpaseo/paseo/pull/2565))
- 空闲的 Agent 会保留其后台工作，而不是在未使用时关闭 ([#2590](https://github.com/getpaseo/paseo/pull/2590))
- 桌面端在恢复文件树时不再于启动时崩溃 ([#2595](https://github.com/getpaseo/paseo/pull/2595))
- 计划审批只显示最新的提案 ([#2534](https://github.com/getpaseo/paseo/pull/2534))
- Opus 5 在模型列表中只出现一次，并带有完整的 1M 上下文 ([#2497](https://github.com/getpaseo/paseo/pull/2497))
- 上下文计量不再在对话中途变为空白 ([#2494](https://github.com/getpaseo/paseo/pull/2494) by [@theslava](https://github.com/theslava))
- 非常大的工作区 diff 不再导致会话断开 ([#2488](https://github.com/getpaseo/paseo/pull/2488) by [@nikuscs](https://github.com/nikuscs))
- 中断 Pi 不再显示流错误 ([#2311](https://github.com/getpaseo/paseo/pull/2311) by [@mcowger](https://github.com/mcowger))
- Settings 中重新显示 Grok 用量 ([#2353](https://github.com/getpaseo/paseo/pull/2353) by [@jasonhnd](https://github.com/jasonhnd))
- 不报告上下文窗口的 OMP 模型现在可以加载 ([#2406](https://github.com/getpaseo/paseo/pull/2406) by [@astartsky](https://github.com/astartsky))
- Paseo 自己的工具可以直接在 OMP 中使用 ([#2418](https://github.com/getpaseo/paseo/pull/2418) by [@perezd](https://github.com/perezd))
- Codex 可以找到项目中定义的技能 ([#2423](https://github.com/getpaseo/paseo/pull/2423) by [@dwyanewang](https://github.com/dwyanewang))
- 包含 HTML 的拉取请求评论可以正确渲染 ([#2432](https://github.com/getpaseo/paseo/pull/2432) by [@mcowger](https://github.com/mcowger))
- 自托管 forge 链接保留其端口 ([#2478](https://github.com/getpaseo/paseo/pull/2478) by [@muzhi1991](https://github.com/muzhi1991))
- 从桌面打开 Linux AppImage 时可以正常启动 ([#2439](https://github.com/getpaseo/paseo/pull/2439) by [@stonegray](https://github.com/stonegray))
- 仓库搜索可以在较旧版本的 GitHub CLI 上使用 ([#2611](https://github.com/getpaseo/paseo/pull/2611))

## 0.2.3 - 2026-07-27

### 新增

- 可以从 CLI 和 Agent MCP 工具管理工作区脚本 ([#1992](https://github.com/getpaseo/paseo/pull/1992) by [@mcowger](https://github.com/mcowger))
- 可以从终端标签页菜单复制终端 ID ([#2371](https://github.com/getpaseo/paseo/pull/2371))
- 文件编辑器中较长的 Markdown 行默认自动换行 ([#2459](https://github.com/getpaseo/paseo/pull/2459))

### 改进

- 退出时桌面端会停止其管理的 daemon，除非启用了 “Keep daemon running after quit” ([#2454](https://github.com/getpaseo/paseo/pull/2454))
- 远程终端和文件流量在加密连接上占用更少带宽 ([#2480](https://github.com/getpaseo/paseo/pull/2480))
- 工作区搜索现在显示并匹配项目名称 ([#2345](https://github.com/getpaseo/paseo/pull/2345) by [@cleiter](https://github.com/cleiter))
- Claude 用量显示按模型区分的每周限额 ([#2303](https://github.com/getpaseo/paseo/pull/2303) by [@cleiter](https://github.com/cleiter))
- OMP 模型只显示其支持的思考级别 ([#2171](https://github.com/getpaseo/paseo/pull/2171) by [@bendavid](https://github.com/bendavid))

### 修复

- 图片上传保留正确的图片格式 ([#2380](https://github.com/getpaseo/paseo/pull/2380))
- 查看大文件不再导致会话断开 ([#2482](https://github.com/getpaseo/paseo/pull/2482))
- 滚动到聊天顶部时会加载完整的较早历史 ([#2481](https://github.com/getpaseo/paseo/pull/2481))
- 子 Agent 工作期间父 Agent 保持可用 ([#2458](https://github.com/getpaseo/paseo/pull/2458))
- 过时的客户端连接不再耗尽 daemon 内存 ([#2169](https://github.com/getpaseo/paseo/pull/2169))
- 侧边栏分区折叠时固定和取消固定快捷键仍然有效 ([#2299](https://github.com/getpaseo/paseo/pull/2299) by [@cleiter](https://github.com/cleiter))
- `Shift+Tab` 不再更改后台 Agent 的权限模式 ([#1848](https://github.com/getpaseo/paseo/pull/1848) by [@cleiter](https://github.com/cleiter))
- 被代理的服务在重定向中保留端口 ([#2288](https://github.com/getpaseo/paseo/pull/2288) by [@cleiter](https://github.com/cleiter))
- Provider 设置可以在模型选择器上方正确打开 ([#2476](https://github.com/getpaseo/paseo/pull/2476))
- 点击文件编辑器会正确聚焦其窗格 ([#2457](https://github.com/getpaseo/paseo/pull/2457))

## 0.2.2 - 2026-07-25

### 修复

- Claude 5 模型现在使用正确的上下文窗口。

## 0.2.1 - 2026-07-24

### 新增

- 可以使用 Claude Opus 5

## 0.2.0 - 2026-07-24

### 新增

- 可以处理来自 GitLab、Gitea、Forgejo 和 Codeberg 的拉取请求和合并请求 ([#1913](https://github.com/getpaseo/paseo/pull/1913) by [@nllptrx](https://github.com/nllptrx))
- 可以直接在 Web 和桌面应用中编辑文件 ([#2270](https://github.com/getpaseo/paseo/pull/2270), [#2309](https://github.com/getpaseo/paseo/pull/2309), [#2277](https://github.com/getpaseo/paseo/pull/2277), [#2382](https://github.com/getpaseo/paseo/pull/2382) by [@dwyanewang](https://github.com/dwyanewang))
- 新增 Oh My Pi (OMP) 作为原生 Agent Provider ([#2067](https://github.com/getpaseo/paseo/pull/2067) by [@ebg1223](https://github.com/ebg1223))
- 可以把完整的 Changes 视图作为工作区标签页打开 ([#2298](https://github.com/getpaseo/paseo/pull/2298) by [@nikuscs](https://github.com/nikuscs))
- 可以直接从 Files 和 Changes 把文件添加到聊天 ([#2275](https://github.com/getpaseo/paseo/pull/2275) by [@nikuscs](https://github.com/nikuscs))
- 可以在 Changes 中浏览工作区的提交历史并打开单个提交的 diff ([#1534](https://github.com/getpaseo/paseo/pull/1534), [#2146](https://github.com/getpaseo/paseo/pull/2146), [#2312](https://github.com/getpaseo/paseo/pull/2312) by [@adradr](https://github.com/adradr))
- 可以从 Command Center 为活动的 Agent 和新草稿切换模型 ([#2147](https://github.com/getpaseo/paseo/pull/2147) by [@kedrzu](https://github.com/kedrzu))
- 可以从 Paseo 链接或 CLI 打开已有的 Agent ([#2324](https://github.com/getpaseo/paseo/pull/2324))
- 可以用固定范围或外部分配器配置工作区服务端口 ([#2165](https://github.com/getpaseo/paseo/pull/2165) by [@mcowger](https://github.com/mcowger))
- 可以按操作、说明或按键组合搜索键盘快捷键 ([#2160](https://github.com/getpaseo/paseo/pull/2160))
- 可以为支持的 Claude 模型关闭思考 ([#2257](https://github.com/getpaseo/paseo/pull/2257))
- 支持 Pi 的 Max 思考级别 ([#2267](https://github.com/getpaseo/paseo/pull/2267) by [@ByteTrue](https://github.com/ByteTrue))
- 可以在更多已安装的编辑器和文件管理器中打开工作区文件 ([#2119](https://github.com/getpaseo/paseo/pull/2119))
- 可以从 Settings 中移除单个自定义 Provider ([#1951](https://github.com/getpaseo/paseo/pull/1951))

### 改进

- 改进了移动端的模型选择 ([#2361](https://github.com/getpaseo/paseo/pull/2361))
- 选择器弹出框在 iPad 上保持可读 ([#2360](https://github.com/getpaseo/paseo/pull/2360) by [@yzim](https://github.com/yzim))
- 项目、工作区和聊天的同步更高效 ([#2028](https://github.com/getpaseo/paseo/pull/2028), [#2185](https://github.com/getpaseo/paseo/pull/2185), [#2196](https://github.com/getpaseo/paseo/pull/2196), [#2206](https://github.com/getpaseo/paseo/pull/2206), [#2259](https://github.com/getpaseo/paseo/pull/2259), [#2263](https://github.com/getpaseo/paseo/pull/2263))
- CLI 和 MCP 工具管理工作区、Agent 和定时任务的方式更一致 ([#2186](https://github.com/getpaseo/paseo/pull/2186))
- 粘贴到 Composer 中的 PR/MR 链接会被自动选为检出选项 ([#2290](https://github.com/getpaseo/paseo/pull/2290))
- 项目创建过程更加明确 ([#2098](https://github.com/getpaseo/paseo/pull/2098), [#2187](https://github.com/getpaseo/paseo/pull/2187))
- 空闲的 Agent 会自动释放进程，并在需要时恢复 ([#2203](https://github.com/getpaseo/paseo/pull/2203), [#2209](https://github.com/getpaseo/paseo/pull/2209))
- 在支持的情况下，新的 Claude 和 Codex Agent 默认使用更安全的自动审批模式 ([#2213](https://github.com/getpaseo/paseo/pull/2213))
- 回合期间进行的权限和思考更改现在会显示何时生效 ([#2201](https://github.com/getpaseo/paseo/pull/2201))
- 接近 Provider 限额时用量条会发出警告 ([#2322](https://github.com/getpaseo/paseo/pull/2322) by [@cleiter](https://github.com/cleiter))
- 工作区专注模式限定在当前活动的工作区，并带有可见的退出控件 ([#2151](https://github.com/getpaseo/paseo/pull/2151))
- 桌面端安装最新的可用更新，而不是缓存的旧版本 ([#2149](https://github.com/getpaseo/paseo/pull/2149))
- 远程 daemon 更新失败时会显示具体的恢复步骤 ([#2120](https://github.com/getpaseo/paseo/pull/2120))
- Agent 历史错误现在立即显示，而不是在超时之后 ([#2124](https://github.com/getpaseo/paseo/pull/2124))

### 修复

- 终端配对二维码在较窄的终端中仍可扫描 ([#2381](https://github.com/getpaseo/paseo/pull/2381))
- 即使有许多活动或已归档的工作区，创建工作区也保持响应 ([#2355](https://github.com/getpaseo/paseo/pull/2355), [#2379](https://github.com/getpaseo/paseo/pull/2379))
- Agent 启动失败后不再遗留正在运行的 Provider 进程 ([#2348](https://github.com/getpaseo/paseo/pull/2348) by [@dwyanewang](https://github.com/dwyanewang))
- 迟到的元数据更新到达时，已完成的 OpenCode 回合保持空闲 ([#2336](https://github.com/getpaseo/paseo/pull/2336) by [@mcowger](https://github.com/mcowger))
- ACP 图片提示词不再出现两次 ([#2363](https://github.com/getpaseo/paseo/pull/2363))
- 非默认浏览器缩放下，Web 聊天保持固定在最新消息 ([#2368](https://github.com/getpaseo/paseo/pull/2368))
- 分组的工具调用加载动画正确显示 ([#2369](https://github.com/getpaseo/paseo/pull/2369))
- 通知现在会打开正确的工作区和 Agent ([#2331](https://github.com/getpaseo/paseo/pull/2331))
- 可以直接从 History 恢复已归档的 Agent ([#2316](https://github.com/getpaseo/paseo/pull/2316))
- 除非请求新工作区，CLI 运行的 Agent 保持在当前工作区中 ([#2315](https://github.com/getpaseo/paseo/pull/2315))
- 复用的分支不再关联不相关的已合并或已关闭的拉取请求 ([#2172](https://github.com/getpaseo/paseo/pull/2172) by [@nllptrx](https://github.com/nllptrx))
- Pi 压缩会等待较长的摘要，而不是错误地报告超时 ([#2181](https://github.com/getpaseo/paseo/pull/2181) by [@jasonhnd](https://github.com/jasonhnd))
- 空闲 Agent 恢复后，Pi 聊天的新消息与正确的历史对齐 ([#2313](https://github.com/getpaseo/paseo/pull/2313))
- 由已完成的后台工作触发的 OpenCode 后续消息现在保持可见 ([#2258](https://github.com/getpaseo/paseo/pull/2258))
- Codex 不再把父 Agent 显示为幽灵子 Agent ([#2214](https://github.com/getpaseo/paseo/pull/2214))
- Oh My Pi 的后台通知显示为任务通知，而不是原始系统文本 ([#2218](https://github.com/getpaseo/paseo/pull/2218) by [@ebg1223](https://github.com/ebg1223))
- 本地语音输入现在可以在 Nix 打包的安装中使用 ([#1587](https://github.com/getpaseo/paseo/pull/1587) by [@yhori991](https://github.com/yhori991))
- 提交语音输入的文本并返回应用后 Composer 保持可见 ([#2194](https://github.com/getpaseo/paseo/pull/2194))
- 完成录音后桌面端的语音输入快捷键保持响应 ([#2268](https://github.com/getpaseo/paseo/pull/2268))
- 可以在创建第一个工作区之前重命名项目 ([#2252](https://github.com/getpaseo/paseo/pull/2252) by [@albertodeago](https://github.com/albertodeago))
- 本地 daemon 停止时，Settings 仍显示已连接的远程主机 ([#1749](https://github.com/getpaseo/paseo/pull/1749) by [@dwyanewang](https://github.com/dwyanewang))
- 重新打开紧凑侧边栏时已固定的工作区不再短暂消失 ([#2210](https://github.com/getpaseo/paseo/pull/2210))
- 焦点或可见性变化后终端窗格不再停留在 80x24 ([#2059](https://github.com/getpaseo/paseo/pull/2059), [#2154](https://github.com/getpaseo/paseo/pull/2154) by [@cleiter](https://github.com/cleiter))
- 桌面浏览器中的登录弹窗现在可以顺利完成 ([#2137](https://github.com/getpaseo/paseo/pull/2137))
- 在浏览器中输入和使用快捷键不再提交当前的 Paseo 提示词 ([#1982](https://github.com/getpaseo/paseo/pull/1982))
- 切换工作区后 Agent 的浏览器标签页仍可控制 ([#2156](https://github.com/getpaseo/paseo/pull/2156))
- 已归档的工作区现在显示正确的 Unarchive 或 Restore 操作 ([#2002](https://github.com/getpaseo/paseo/pull/2002))
- 可以把已归档的会话重新导入当前工作区 ([#2123](https://github.com/getpaseo/paseo/pull/2123), [#2265](https://github.com/getpaseo/paseo/pull/2265) by [@nikuscs](https://github.com/nikuscs))
- 浏览器快捷键不再出现在没有浏览器标签页的地方 ([#2116](https://github.com/getpaseo/paseo/pull/2116) by [@jasonhnd](https://github.com/jasonhnd))

## 0.1.110 - 2026-07-16

### 修复

- 响应正在流式输出时，Kimi 和其他 ACP Agent 现在保持标记为运行中 ([#2148](https://github.com/getpaseo/paseo/pull/2148))

## 0.1.109 - 2026-07-16

> **重要更新通知**
>
> 如果你安装的是 Paseo Desktop 0.1.108，需要[手动下载并重新安装 Paseo](https://paseo.sh/download) 才能获得此修复。0.1.108 中的缺陷导致其自动更新程序无法安装 0.1.109。使用 0.1.107 或更早版本的用户可以正常更新。

### 修复

- Paseo Desktop 更新后不再卡在连接中或丢失原生窗口控件 ([#2111](https://github.com/getpaseo/paseo/pull/2111) by [@cleiter](https://github.com/cleiter))

## 0.1.108 - 2026-07-16

### 新增

- 可以从 Add Project 创建新的项目文件夹或克隆 GitHub 仓库 ([#1331](https://github.com/getpaseo/paseo/pull/1331), [#2045](https://github.com/getpaseo/paseo/pull/2045), [#2097](https://github.com/getpaseo/paseo/pull/2097) by [@mcowger](https://github.com/mcowger))
- 可以从搜索菜单搜索并打开工作区 ([#2096](https://github.com/getpaseo/paseo/pull/2096))
- 可以把工作区固定在侧边栏顶部 ([#1981](https://github.com/getpaseo/paseo/pull/1981) by [@half144](https://github.com/half144))
- 通过新的外观设置，可以把工具调用汇总为一个折叠的条目 ([#2031](https://github.com/getpaseo/paseo/pull/2031), [#2069](https://github.com/getpaseo/paseo/pull/2069), [#2090](https://github.com/getpaseo/paseo/pull/2090) by [@mcowger](https://github.com/mcowger))
- 浏览器 Cookie 和网站数据在标签页之间以及重启后保留 ([#2089](https://github.com/getpaseo/paseo/pull/2089))
- Claude 和 Codex 子 Agent 现在显示其实际名称，并新增归档已完成的 Claude Code、Codex 和 OpenCode 子 Agent 的选项 ([#2073](https://github.com/getpaseo/paseo/pull/2073))
- 可以从失败的回合 fork 聊天 ([#2063](https://github.com/getpaseo/paseo/pull/2063))

### 改进

- 权限模式的图标更清晰 ([#1980](https://github.com/getpaseo/paseo/pull/1980) by [@cleiter](https://github.com/cleiter))
- 桌面端在较窄的窗口中仍可使用 ([#1983](https://github.com/getpaseo/paseo/pull/1983))
- 桌面面板打开和关闭时侧边栏控件保持在原位 ([#2078](https://github.com/getpaseo/paseo/pull/2078))
- 在长草稿中输入更流畅 ([#2086](https://github.com/getpaseo/paseo/pull/2086))
- Codex 终端命令即使没有输出也始终显示在聊天中 ([#2037](https://github.com/getpaseo/paseo/pull/2037))

### 修复

- 切换项目或主机时，New Workspace 保留你的提示词和附件 ([#2030](https://github.com/getpaseo/paseo/pull/2030), [#2036](https://github.com/getpaseo/paseo/pull/2036))
- OpenCode 会话关闭时不再导致 Paseo 崩溃 ([#2027](https://github.com/getpaseo/paseo/pull/2027) by [@mcowger](https://github.com/mcowger))
- Pi 斜杠命令不再让聊天卡在运行中 ([#2066](https://github.com/getpaseo/paseo/pull/2066) by [@ebg1223](https://github.com/ebg1223))
- 后台 Agent 的更新现在显示在主回复之后 ([#2058](https://github.com/getpaseo/paseo/pull/2058) by [@1254087415](https://github.com/1254087415))
- Codex 子 Agent 不再从 Subagents 栏中消失 ([#2068](https://github.com/getpaseo/paseo/pull/2068))
- fork 的聊天在新标签页中打开后即可编辑 ([#2038](https://github.com/getpaseo/paseo/pull/2038))
- 关机被中断后 Paseo Desktop 可以正常打开 ([#1962](https://github.com/getpaseo/paseo/pull/1962))
- 键盘快捷键现在可以使用 `-`、`=`、`;` 和 `'` ([#2047](https://github.com/getpaseo/paseo/pull/2047) by [@OnCloud125252](https://github.com/OnCloud125252))
- Codebuddy Code 模型现在出现在模型选择器中 ([#1979](https://github.com/getpaseo/paseo/pull/1979) by [@park0er](https://github.com/park0er))
- 工作区搜索现在包含 OpenCode 命令和 workflow ([#2049](https://github.com/getpaseo/paseo/pull/2049))
- Nix 安装现在包含 Paseo Web 应用 ([#1978](https://github.com/getpaseo/paseo/pull/1978) by [@liamdiprose](https://github.com/liamdiprose))

## 0.1.107 - 2026-07-13

### 新增

- 可以在 Subagents 栏中查看由 Provider 创建的子 Agent 及其实时对话 ([#2013](https://github.com/getpaseo/paseo/pull/2013) by [@omercnet](https://github.com/omercnet))
- 所有受支持的 Agent Provider 都可以 fork 聊天 ([#2022](https://github.com/getpaseo/paseo/pull/2022))

### 改进

- 没有配置项目时，可以直接从 New Workspace 添加项目 ([#2026](https://github.com/getpaseo/paseo/pull/2026))
- 新终端会立即以正确的尺寸打开 ([#2023](https://github.com/getpaseo/paseo/pull/2023) by [@cleiter](https://github.com/cleiter))
- 侧边栏底部操作现在带有提示文字 ([#2025](https://github.com/getpaseo/paseo/pull/2025))
- Codex shell 工具调用只显示正在运行的命令 ([#2029](https://github.com/getpaseo/paseo/pull/2029))
- 自定义 ACP Provider 默认把文件和终端工作保留在 Agent 环境中 ([#2024](https://github.com/getpaseo/paseo/pull/2024))
- ACP Provider 目录更新到最新的注册表版本

### 修复

- 大型表格不再导致 iOS 聊天失去响应
- 滚动到底部按钮附近的聊天控件仍可点击 ([#2007](https://github.com/getpaseo/paseo/pull/2007))
- 超大的工具输出不再拖慢或淹没聊天时间线 ([#2020](https://github.com/getpaseo/paseo/pull/2020))
- 跨 Provider 的子 Agent 可以使用没有模式设置的 Provider ([#2000](https://github.com/getpaseo/paseo/pull/2000) by [@githubbzxs](https://github.com/githubbzxs))
- Pi 内部的元数据任务不再干扰正常的会话历史 ([#1999](https://github.com/getpaseo/paseo/pull/1999) by [@githubbzxs](https://github.com/githubbzxs))
- 取消扩展命令后 Pi 聊天仍可使用 ([#2019](https://github.com/getpaseo/paseo/pull/2019))

## 0.1.106 - 2026-07-12

### 新增

- 可以在 Paseo 中批准 Codex MCP 权限请求 ([#2001](https://github.com/getpaseo/paseo/pull/2001))

### 改进

- ACP Provider 目录更新到最新的注册表版本

### 修复

- 减少了 Agent 流式输出时切换工作区导致的移动端聊天冻结和白屏 ([#1989](https://github.com/getpaseo/paseo/pull/1989))
- OpenCode 会话可以可靠地启动，不再偶尔丢失第一个回合 ([#2015](https://github.com/getpaseo/paseo/pull/2015) by [@mcowger](https://github.com/mcowger))
- 在工作区之间切换不再闪白屏
- Paseo 添加自己的 MCP 工具时，Pi 保留你已有的 MCP 工具和设置 ([#1990](https://github.com/getpaseo/paseo/pull/1990) by [@mcowger](https://github.com/mcowger))

## 0.1.105 - 2026-07-10

### 新增

- 可以以可折叠的文件夹树或平铺列表浏览已更改的文件 ([#1918](https://github.com/getpaseo/paseo/pull/1918), [#1945](https://github.com/getpaseo/paseo/pull/1945) by [@cleiter](https://github.com/cleiter))
- 通过新的外观设置，可以始终展开 Agent 的推理 ([#1943](https://github.com/getpaseo/paseo/pull/1943) by [@mcowger](https://github.com/mcowger))

### 改进

- 项目选择器支持模糊搜索文件夹和桌面端原生浏览 ([#1968](https://github.com/getpaseo/paseo/pull/1968))
- 大型工作区侧边栏保持响应 ([#1966](https://github.com/getpaseo/paseo/pull/1966))
- 生成的工作区名称和 Git 文本可以使用 MiniMax M3 ([#1955](https://github.com/getpaseo/paseo/pull/1955) by [@octo-patch](https://github.com/octo-patch))
- Cursor 现在提供思考和 fast 模式 ([#1952](https://github.com/getpaseo/paseo/pull/1952))

### 修复

- 子 Agent 运行期间 Codex 保持活动并正确地流式输出 ([#1967](https://github.com/getpaseo/paseo/pull/1967))
- Android 音频中断不再导致语音模式崩溃或语音输入卡住 ([#1941](https://github.com/getpaseo/paseo/pull/1941))
- 移动端侧边栏保持同步，并保留滑动打开手势 ([#1953](https://github.com/getpaseo/paseo/pull/1953), [#1976](https://github.com/getpaseo/paseo/pull/1976))
- Pi 的纯文本模型可以接受图片提示词而不会破坏会话 ([#1960](https://github.com/getpaseo/paseo/pull/1960))
- 应用渲染失败时显示可重试的恢复界面，而不是白屏 ([#1924](https://github.com/getpaseo/paseo/pull/1924))
- 使用较旧版本的 Oh My Pi 时 Pi 上下文用量仍然可见 ([#1886](https://github.com/getpaseo/paseo/pull/1886) by [@theslava](https://github.com/theslava))
- 快速打开和关闭 Provider 用量弹出框不再报错 ([#1885](https://github.com/getpaseo/paseo/pull/1885) by [@theslava](https://github.com/theslava))
- 移动端工作区菜单隐藏仅适用于桌面端的快捷键标记 ([#1964](https://github.com/getpaseo/paseo/pull/1964))

## 0.1.104 - 2026-07-08

### 新增

- Agent 可以通过页面快照、受信任的输入、对话框和标签页控制来驱动应用内浏览器 ([#1881](https://github.com/getpaseo/paseo/pull/1881))
- 可以从浏览器标签页检查、标注页面元素并将其发送给 Agent ([#1708](https://github.com/getpaseo/paseo/pull/1708) by [@huiliaoning](https://github.com/huiliaoning))
- 新增 Schedules 界面，用于创建和管理周期性运行的 Agent ([#1246](https://github.com/getpaseo/paseo/pull/1246))
- 可以在任何地方用 Cmd+O 打开项目 ([#1849](https://github.com/getpaseo/paseo/pull/1849))
- Agent 在理解任务之后可以重命名工作区 ([#1876](https://github.com/getpaseo/paseo/pull/1876))
- 支持的 Claude 模型可以使用 Claude Ultra Code ([#1872](https://github.com/getpaseo/paseo/pull/1872))
- 新增字节跳动 TRAE CLI 作为 Agent Provider ([#1831](https://github.com/getpaseo/paseo/pull/1831), [#1896](https://github.com/getpaseo/paseo/pull/1896) by [@park0er](https://github.com/park0er))

### 改进

- 可以在桌面端设置中的同一个位置管理内置 daemon ([#1938](https://github.com/getpaseo/paseo/pull/1938))
- 定时运行和循环运行在侧边栏中各自拥有独立的工作区 ([#1909](https://github.com/getpaseo/paseo/pull/1909), [#1934](https://github.com/getpaseo/paseo/pull/1934))
- 应用中大量 Provider 和模型的刷新加载更快 ([#1895](https://github.com/getpaseo/paseo/pull/1895))
- Agent 创建的工作区现在会得到可读的生成名称 ([#1887](https://github.com/getpaseo/paseo/pull/1887))
- Agent 打开的浏览器标签页会保持在后台，直到你切换过去 ([#1875](https://github.com/getpaseo/paseo/pull/1875))
- Agent 提问时的卡片更清晰 ([#1643](https://github.com/getpaseo/paseo/pull/1643) by [@cleiter](https://github.com/cleiter))
- 诊断报告包含桌面应用日志 ([#1914](https://github.com/getpaseo/paseo/pull/1914))
- Paseo 的内置工具占用更少的上下文 ([#1939](https://github.com/getpaseo/paseo/pull/1939))

### 修复

- 重命名的主机在重新连接后保留其名称 ([#1940](https://github.com/getpaseo/paseo/pull/1940))
- 即使 shell 启动较慢，桌面端也能找到你已安装的 CLI ([#1916](https://github.com/getpaseo/paseo/pull/1916))
- 从桌面端设置重启 daemon 可以可靠地工作 ([#1915](https://github.com/getpaseo/paseo/pull/1915))
- 从内置的 CLI 重启 daemon 后，它仍由桌面应用管理 ([#1919](https://github.com/getpaseo/paseo/pull/1919))
- 从内置的 CLI 启动 daemon 时 Web UI 可以加载 ([#1899](https://github.com/getpaseo/paseo/pull/1899) by [@yzim](https://github.com/yzim))
- Worktree 设置脚本保留你的 PATH ([#1908](https://github.com/getpaseo/paseo/pull/1908))
- Docker 镜像在 Provider 清理和诊断期间保持运行 ([#1877](https://github.com/getpaseo/paseo/pull/1877))
- 归档工作区后 New Workspace 草稿得以保留 ([#1838](https://github.com/getpaseo/paseo/pull/1838))
- 切换界面后 Composer 自动补全保持打开 ([#1851](https://github.com/getpaseo/paseo/pull/1851))
- 配额窗口没有计划的重置时间时也会显示 Claude 用量 ([#1855](https://github.com/getpaseo/paseo/pull/1855))
- 侧边栏中的非 git 项目会显示 New workspace 操作 ([#1857](https://github.com/getpaseo/paseo/pull/1857) by [@cleiter](https://github.com/cleiter))

## 0.1.103 - 2026-07-01

### 新增

- Claude 模型选择器中可以使用 Claude Sonnet 5 ([#1850](https://github.com/getpaseo/paseo/pull/1850))

## 0.1.102 - 2026-06-30

### 新增

- 可以把聊天 fork 到新标签页或新 worktree ([#1788](https://github.com/getpaseo/paseo/pull/1788))
- 可以查看所有已连接主机上的工作区 ([#1538](https://github.com/getpaseo/paseo/pull/1538), [#1775](https://github.com/getpaseo/paseo/pull/1775), [#1825](https://github.com/getpaseo/paseo/pull/1825))
- daemon 现在可以提供 Web UI ([#1635](https://github.com/getpaseo/paseo/pull/1635), [#1739](https://github.com/getpaseo/paseo/pull/1739))
- 可以使用官方 Docker 镜像运行 Paseo ([#1740](https://github.com/getpaseo/paseo/pull/1740) by [@Herbrant](https://github.com/Herbrant))
- 可以从应用远程更新 daemon ([#1513](https://github.com/getpaseo/paseo/pull/1513) by [@thedavidweng](https://github.com/thedavidweng))
- 可以为语音转文字和文字转语音分别配置 OpenAI 端点 ([#1823](https://github.com/getpaseo/paseo/pull/1823))
- 可以把文件拖放到任何 Composer 中 ([#1750](https://github.com/getpaseo/paseo/pull/1750), [#1801](https://github.com/getpaseo/paseo/pull/1801))
- 配额视图中显示 MiniMax 用量 ([#1662](https://github.com/getpaseo/paseo/pull/1662) by [@ilteoood](https://github.com/ilteoood))
- 新增 C# 代码块高亮 ([#1651](https://github.com/getpaseo/paseo/pull/1651) by [@dev693](https://github.com/dev693))

### 改进

- 可以在任何地方打开 New Workspace ([#1746](https://github.com/getpaseo/paseo/pull/1746), [#1806](https://github.com/getpaseo/paseo/pull/1806))
- 项目搜索显示加载进度 ([#1762](https://github.com/getpaseo/paseo/pull/1762))
- 桌面端更新检查显示更清晰的状态 ([#1808](https://github.com/getpaseo/paseo/pull/1808), [#1815](https://github.com/getpaseo/paseo/pull/1815))
- 较慢的远程主机不再那么容易超时 ([#1789](https://github.com/getpaseo/paseo/pull/1789))
- Pi 会等待更长时间以获取扩展结果 ([#1732](https://github.com/getpaseo/paseo/pull/1732) by [@theslava](https://github.com/theslava))
- 重新访问已打开的文件标签页时会刷新 ([#1699](https://github.com/getpaseo/paseo/pull/1699) by [@cleiter](https://github.com/cleiter))
- Web 终端滚动更流畅 ([#1622](https://github.com/getpaseo/paseo/pull/1622) by [@TommyLike](https://github.com/TommyLike))

### 修复

- 新添加的项目无需重启即可编辑 ([#1761](https://github.com/getpaseo/paseo/pull/1761) by [@huiliaoning](https://github.com/huiliaoning))
- 大型仓库打开更可靠 ([#1620](https://github.com/getpaseo/paseo/pull/1620) by [@jms830](https://github.com/jms830))
- 移动端启动时恢复已保存的工作区 ([#1777](https://github.com/getpaseo/paseo/pull/1777))
- Agent 提示词不再重命名工作区 ([#1779](https://github.com/getpaseo/paseo/pull/1779))
- 延迟到达的历史不再让聊天移动位置 ([#1776](https://github.com/getpaseo/paseo/pull/1776))
- 流式输出的聊天图片保持顺序 ([#1805](https://github.com/getpaseo/paseo/pull/1805))
- 聊天操作保持在工具输出下方 ([#1827](https://github.com/getpaseo/paseo/pull/1827))
- Claude 子 Agent 的旁白不再出现在聊天中 ([#1807](https://github.com/getpaseo/paseo/pull/1807))
- Kiro 的斜杠命令和技能出现在 Paseo 中 ([#1792](https://github.com/getpaseo/paseo/pull/1792) by [@park0er](https://github.com/park0er))
- 存在过时的项目记录时 Agent 列表仍可正常显示 ([#1812](https://github.com/getpaseo/paseo/pull/1812))
- Windows 图片预览可以处理带盘符的路径 ([#1811](https://github.com/getpaseo/paseo/pull/1811))
- OpenCode 在 Windows 上可以正常关闭 ([#1771](https://github.com/getpaseo/paseo/pull/1771) by [@agamotto](https://github.com/agamotto))
- 桌面端上传的文件保留其扩展名 ([#1741](https://github.com/getpaseo/paseo/pull/1741))
- Claude Code 清理时会终止子进程 ([#1540](https://github.com/getpaseo/paseo/pull/1540) by [@TommyLike](https://github.com/TommyLike))
- OpenCode 不再索引你的主目录 ([#1704](https://github.com/getpaseo/paseo/pull/1704) by [@rex-chang](https://github.com/rex-chang))
- 打包的 macOS CLI daemon 不再显示额外的 Dock 图标 ([#1759](https://github.com/getpaseo/paseo/pull/1759) by [@yzim](https://github.com/yzim))
- `paseo daemon status` 无需加载 Agent 即可工作 ([#1810](https://github.com/getpaseo/paseo/pull/1810))
- PR worktree 正确显示已推送状态 ([#1804](https://github.com/getpaseo/paseo/pull/1804))

## 0.1.101 - 2026-06-26

### 新增

- 当支持人员需要主机、daemon、Provider 和日志详情时，可以从 Settings 复制故障排查报告 ([#1728](https://github.com/getpaseo/paseo/pull/1728))
- Claude 图片工具结果现在在聊天中渲染为图片 ([#1717](https://github.com/getpaseo/paseo/pull/1717))
- 新增日语 ([#1694](https://github.com/getpaseo/paseo/pull/1694) by [@sysCat64](https://github.com/sysCat64))
- 新增巴西葡萄牙语 ([#1653](https://github.com/getpaseo/paseo/pull/1653) by [@Alcimerio](https://github.com/Alcimerio))

### 改进

- 即使模型发现较慢，Provider 诊断仍然有用 ([#1724](https://github.com/getpaseo/paseo/pull/1724))
- 较慢的 Provider 请求不再让应用看起来像已断开 ([#1723](https://github.com/getpaseo/paseo/pull/1723))
- 关联到名称不同的跟踪分支的 worktree 可以正确找到其 PR ([#1718](https://github.com/getpaseo/paseo/pull/1718))
- 由斜杠命令提示词启动的工作区会得到更清晰的名称 ([#1709](https://github.com/getpaseo/paseo/pull/1709))
- ACP Provider 目录更新到最新的注册表版本

### 修复

- Pi 在加载新 Agent 选项时不再创建空会话 ([#1727](https://github.com/getpaseo/paseo/pull/1727))
- Windows 上的 daemon 状态能更可靠地找到 daemon 进程 ([#1725](https://github.com/getpaseo/paseo/pull/1725))
- OpenAI 语音凭据不再影响其他基于 OpenAI 的工具
- Provider 模型列表在刷新期间不再消失

## 0.1.100 - 2026-06-24

### 新增

- 可以用 Shift+Tab 循环切换 Agent 模式
- 启动时或会话中可以选择自定义的 Copilot Agent ([#1700](https://github.com/getpaseo/paseo/pull/1700))

### 改进

- ACP Provider 目录更新到最新的注册表版本

### 修复

- Claude 不再在每条消息之后发送额外的 API 请求 ([#1701](https://github.com/getpaseo/paseo/pull/1701))
- 会话结束后 OpenCode 不再遗留在后台运行的服务器 ([#1697](https://github.com/getpaseo/paseo/pull/1697))
- 斜杠命令和技能现在可以在 OMP Agent 中加载 ([#1698](https://github.com/getpaseo/paseo/pull/1698))

## 0.1.99 - 2026-06-23

### 改进

- PR 面板现在有刷新按钮和更清晰的加载状态 ([#1664](https://github.com/getpaseo/paseo/pull/1664))
- Provider 诊断和模型列表现在保持同步 ([#1660](https://github.com/getpaseo/paseo/pull/1660))

### 修复

- Grok 等 ACP Provider 不再显示重复的用户消息
- 已保存的 Composer 模式在 Provider 数据加载期间不再被重置 ([#1658](https://github.com/getpaseo/paseo/pull/1658))
- 右侧边栏在移动端不再卡住 ([#1661](https://github.com/getpaseo/paseo/pull/1661))

## 0.1.98 - 2026-06-21

### 新增

- 可以在应用内查看 Claude、Codex、Copilot、Cursor、Z.AI、Grok 和 Kimi 的套餐用量 ([#1278](https://github.com/getpaseo/paseo/pull/1278) by [@ABorakati](https://github.com/ABorakati))
- 为 Claude 新增 Ultracode ([#1625](https://github.com/getpaseo/paseo/pull/1625))
- 可以分离子 Agent 让它独立运行 ([#1612](https://github.com/getpaseo/paseo/pull/1612))
- 可以添加项目而不创建工作区
- 新增在侧边栏中显示分支名而不是标题的设置

### 改进

- 回合中途的思考和模式更改现在会说明它们在下一个回合生效
- PR 合并选项会注明其方式：squash、merge 或 rebase ([#1608](https://github.com/getpaseo/paseo/pull/1608) by [@mcowger](https://github.com/mcowger))
- 正在运行的 Agent 的模式更改会被新 Agent 记住
- 可以一键复制 Provider 的启动诊断 ([#1611](https://github.com/getpaseo/paseo/pull/1611))

### 修复

- OpenCode 在 macOS 桌面端不再扫描整个磁盘 ([#1626](https://github.com/getpaseo/paseo/pull/1626))
- OpenAI 语音没有 API 密钥时 daemon 不再崩溃 ([#1368](https://github.com/getpaseo/paseo/pull/1368) by [@mcowger](https://github.com/mcowger))
- 重新打开已归档的 Codex Agent 不再挂起
- Claude 的上下文计量不再跳到子 Agent 的用量
- 在新会话中，Claude 的上下文计量从第一条消息开始填充
- OpenCode 的模式选择器现在会遵循你禁用的模式 ([#1366](https://github.com/getpaseo/paseo/pull/1366) by [@mcowger](https://github.com/mcowger))
- 文件链接和 @ 提及可以找到点开头的文件夹和深层路径中的文件 ([#1609](https://github.com/getpaseo/paseo/pull/1609))
- 归档项目的最后一个工作区不再让项目消失 ([#1631](https://github.com/getpaseo/paseo/pull/1631))
- 折叠的侧边栏项目保持折叠

## 0.1.97 - 2026-06-18

### 新增

- **简化的工作区模型** — 无需 worktree 即可在同一份代码上运行多个工作区，每个工作区都有自己的 Agent、终端和状态 ([#1539](https://github.com/getpaseo/paseo/pull/1539))
- **从 History 重新打开已归档的工作区** — 即使 worktree 已被移除，也能恢复过去的工作区
- **终端会显示其 Agent 是在工作、空闲还是等待输入** ([#1507](https://github.com/getpaseo/paseo/pull/1507))
- **在移动端为 Agent 附加文件** ([#1501](https://github.com/getpaseo/paseo/pull/1501))
- **在文件浏览器中隐藏点文件** ([#1516](https://github.com/getpaseo/paseo/pull/1516) by [@yuruiz](https://github.com/yuruiz))
- **把终端、浏览器和新标签页按钮固定到标签栏和侧边栏**
- **用键盘快捷键创建新工作区**

### 改进

- 工作区标题来自你的第一条提示词，并且更短 ([#1563](https://github.com/getpaseo/paseo/pull/1563))
- 可以从工作区的悬停卡片复制其分支或路径
- 大量输出时终端保持流畅 ([#1500](https://github.com/getpaseo/paseo/pull/1500))
- 最后一个工作区被归档时会移除 worktree ([#1562](https://github.com/getpaseo/paseo/pull/1562))
- 完成通知包含子 Agent 的结果 ([#1558](https://github.com/getpaseo/paseo/pull/1558))
- Cursor 只列出你可以选择的模型 ([#1556](https://github.com/getpaseo/paseo/pull/1556))
- ACP Provider 目录更新到最新的注册表版本

### 修复

- daemon 的短暂变慢不再导致连接断开
- Linux AppImage 更新不再在退出时挂起或删除应用 ([#1485](https://github.com/getpaseo/paseo/pull/1485) by [@xpufx](https://github.com/xpufx))
- 在 Android 上打开 Providers 设置不再崩溃 ([#1537](https://github.com/getpaseo/paseo/pull/1537))
- 编码 Agent 的终端快捷键在 Windows 上可以使用 ([#1509](https://github.com/getpaseo/paseo/pull/1509))
- 可以再次导入 ACP 和 Kimi 会话 ([#1510](https://github.com/getpaseo/paseo/pull/1510) by [@wbxl2000](https://github.com/wbxl2000))
- ACP Agent 关闭时不再遗留孤立进程 ([#1460](https://github.com/getpaseo/paseo/pull/1460) by [@yeshan333](https://github.com/yeshan333))
- 导入会话的预览显示干净的提示词 ([#1502](https://github.com/getpaseo/paseo/pull/1502))
- 本地配对邀请使用正确的应用 URL ([#1187](https://github.com/getpaseo/paseo/pull/1187) by [@aibaiiqpl](https://github.com/aibaiiqpl))
- 应用不再因为反复重新探测 Provider 而冻结
- 从侧边栏移除项目现在会移除项目本身，而不是把它遗留下来
- 工作区快捷键数字不再显示在错误的按键上 ([#1580](https://github.com/getpaseo/paseo/pull/1580) by [@cleiter](https://github.com/cleiter))
- 消息包含不成对的反引号时聊天不再挂起 ([#1585](https://github.com/getpaseo/paseo/pull/1585) by [@thaning0](https://github.com/thaning0))

## 0.1.96 - 2026-06-13

_此版本只修复了一个 Android 问题，桌面端用户无需更新。_

### 修复

- 在 Android 上打开聊天后，侧边栏不再重新出现并卡住

## 0.1.95 - 2026-06-13

### 新增

- **在桌面端为 Agent 附加任意文件** ([#1474](https://github.com/getpaseo/paseo/pull/1474))

### 改进

- 分支领先时，git 推送按钮显示在合并操作之前 ([#1488](https://github.com/getpaseo/paseo/pull/1488))
- SVG 附件会上传到磁盘
- 切换工作区更流畅

### 修复

- 修复了可能显示过时 GitHub 数据的情况 ([#1491](https://github.com/getpaseo/paseo/pull/1491))
- PR 评论和审查讨论中上传的图片现在可以在 PR 面板中加载 ([#1486](https://github.com/getpaseo/paseo/pull/1486))
- 打开文件夹缺失的项目时显示清晰的错误 ([#1490](https://github.com/getpaseo/paseo/pull/1490))
- 新工作区标题会避开键盘 ([#1489](https://github.com/getpaseo/paseo/pull/1489))
- Android 上侧边栏不再自行打开

## 0.1.94 - 2026-06-12

### 新增

- **从 PR 面板把拉取请求的评论、审查、讨论和失败检查的日志附加到聊天** ([#1400](https://github.com/getpaseo/paseo/pull/1400))
- **支持阿拉伯语、中文、英语、法语、俄语和西班牙语界面** ([#1282](https://github.com/getpaseo/paseo/pull/1282), [#1478](https://github.com/getpaseo/paseo/pull/1478) by [@chyendongnhanh338](https://github.com/chyendongnhanh338), [@dwyanewang](https://github.com/dwyanewang))
- **从 Host 设置创建可复用的终端配置**
- **在 Antigravity 中打开工作区** ([#1424](https://github.com/getpaseo/paseo/pull/1424) by [@krumpyzoid](https://github.com/krumpyzoid))

### 改进

- 输入时 Claude 技能会出现在提示词自动补全中 ([#1464](https://github.com/getpaseo/paseo/pull/1464))
- 可以直接从文件预览标签页菜单复制文件路径 ([#1473](https://github.com/getpaseo/paseo/pull/1473))
- Agent 合并分支后 PR 状态保持最新 ([#1455](https://github.com/getpaseo/paseo/pull/1455))
- 只保留当前活动工作区的界面，使工作区标签页保持快速 ([#1472](https://github.com/getpaseo/paseo/pull/1472))

### 修复

- Composer 的发送快捷键不再与其他键盘快捷键冲突
- 多问题提示每次推进一个答案 ([#1462](https://github.com/getpaseo/paseo/pull/1462))
- 导入的 Pi 会话保留其原来的模型和思考设置 ([#1441](https://github.com/getpaseo/paseo/pull/1441) by [@thomasaull](https://github.com/thomasaull))
- 重新连接桌面主机时保留已保存的 shell 和工作区路由
- Worktree 终端不再出现在父工作区中
- 移动端重新连接时正确显示欢迎界面

## 0.1.93 - 2026-06-10

### 新增

- **Claude 模型选择器中可以使用 Claude Fable 5** ([#1443](https://github.com/getpaseo/paseo/pull/1443) by [@0-Captain](https://github.com/0-Captain))

## 0.1.92 - 2026-06-10

### 新增

- **提示词中的技能自动补全**

### 改进

- Provider 目录内嵌在 Host 设置中 ([#1423](https://github.com/getpaseo/paseo/pull/1423))
- 手动检查更新会跳过分阶段发布的延迟
- Provider 目录中 CodeWhale 取代了 DeepSeek TUI
- 更新了 ACP Provider 目录中 Cline、Codebuddy Code、DimCode、Factory Droid、Gemini、Nova 和 Qoder 的条目
- OMP 有了自己的图标和网站页面
- 模型选择器的描述更清晰
- ACP Provider 错误会显示 Provider 实际的失败消息

### 修复

- 新的 Paseo worktree 分支可以推送其第一批提交
- 导入的会话不再打开为空白或打开到错误的工作区
- Windows 资源管理器打开所选的工作区而不是 Documents ([#1412](https://github.com/getpaseo/paseo/pull/1412) by [@bjspi](https://github.com/bjspi))
- 以命令 shim 方式安装的 Windows 编辑器快捷方式可以正确启动 ([#1387](https://github.com/getpaseo/paseo/pull/1387) by [@Peter7896](https://github.com/Peter7896))
- 无法使用 MCP 服务器的 ACP Provider 可以正确启动
- 已移除的主机不再让主机页面卡在连接中
- 文件预览中的链接在外部浏览器中打开
- 输出流式显示时聊天保持固定在最新消息
- 输入时移动端 Composer 的发送按钮不再移动

## 0.1.91 - 2026-06-08

### 新增

- **打开多个桌面窗口** ([#1355](https://github.com/getpaseo/paseo/pull/1355) by [@arieel-ost](https://github.com/arieel-ost))
- **在工作区标签页中打开浏览器弹窗和链接** ([#1375](https://github.com/getpaseo/paseo/pull/1375))
- **在移动端使用 Command Center**
- **新增 OMP Provider** ([#1388](https://github.com/getpaseo/paseo/pull/1388))

### 改进

- 新工作区会记住你上次选择的 Provider、模式和思考设置
- Git 控件现在对已就绪的分支默认提供拉取请求，并隐藏不可用的拉取或推送操作
- 桌面端管理的主机在 daemon 状态过时后恢复更可靠
- daemon 状态现在会解释认证失败的原因
- 项目搜索会跳过 Python 虚拟环境 ([#1356](https://github.com/getpaseo/paseo/pull/1356))
- 配置文件可以包含 `$schema` 以获得编辑器帮助
- Claude MCP 服务器保留始终加载工具的设置 ([#1333](https://github.com/getpaseo/paseo/pull/1333) by [@nodomain](https://github.com/nodomain))
- Claude 配置保留其配置的模型 ([#1311](https://github.com/getpaseo/paseo/pull/1311) by [@ilteoood](https://github.com/ilteoood))
- 在较慢的机器上，Provider 加载可以等待更长时间 ([#1346](https://github.com/getpaseo/paseo/pull/1346) by [@nodomain](https://github.com/nodomain))
- Kimi 目录条目现在指向 Kimi Code CLI ([#1403](https://github.com/getpaseo/paseo/pull/1403) by [@wbxl2000](https://github.com/wbxl2000))
- 更新了 ACP Provider 目录中 Auggie、Claude Agent、Cline、Codebuddy Code、DimCode、Factory Droid、fast-agent、Gemini、GitHub Copilot 和 Nova 的条目
- 本地语音输入的崩溃报告显示更有用的细节 ([#1379](https://github.com/getpaseo/paseo/pull/1379))
- daemon 日志会显示被管理的 worker 退出的原因

### 修复

- Pi 的压缩斜杠命令可以正确运行 ([#1338](https://github.com/getpaseo/paseo/pull/1338) by [@chyendongnhanh338](https://github.com/chyendongnhanh338))
- 已合并 PR 的分支被删除后自动归档仍然有效 ([#1378](https://github.com/getpaseo/paseo/pull/1378))
- Worktree 可以正确检出已有的分支 ref ([#1358](https://github.com/getpaseo/paseo/pull/1358) by [@dixonl90](https://github.com/dixonl90))
- 启用 daemon 密码保护时文件下载可以正常工作 ([#1351](https://github.com/getpaseo/paseo/pull/1351) by [@nodomain](https://github.com/nodomain))
- iOS 上的 Markdown 链接可以再次点击 ([#1334](https://github.com/getpaseo/paseo/pull/1334) by [@kaspesi](https://github.com/kaspesi))
- iOS 上的 Markdown 图片正确渲染
- Windows 工作区可以正确加载其 Provider ([#1329](https://github.com/getpaseo/paseo/pull/1329))
- 移除 localhost 主机会停止其本地 daemon ([#1297](https://github.com/getpaseo/paseo/pull/1297) by [@mcowger](https://github.com/mcowger))
- Provider 设置面板正确层叠
- 新工作区界面不再在移动端侧边栏后面打开
- 全局 Agent 列表恢复正常 ([#1420](https://github.com/getpaseo/paseo/pull/1420))
- OpenCode 压缩摘要不再出现在聊天中
- 共享同一工作区的 OpenCode Agent 各自保留自己的 Paseo 工具

## 0.1.90 - 2026-06-04

### 新增

- **按状态对侧边栏分组，一眼就能看到等待你处理、可以审查、工作中和已完成的工作区** ([#1317](https://github.com/getpaseo/paseo/pull/1317))
- **无需先选择项目，即可从全局侧边栏按钮开始一个新工作区** ([#1324](https://github.com/getpaseo/paseo/pull/1324))
- **直接在编辑器、文件管理器或 GitHub 中打开当前文件，而不只是打开工作区根目录** ([#1285](https://github.com/getpaseo/paseo/pull/1285) by [@aaronzhongg](https://github.com/aaronzhongg))
- **可以在主机设置中开启：PR 合并后自动归档干净的 PR 工作区** ([#1313](https://github.com/getpaseo/paseo/pull/1313))
- **安装较新的桌面构建后，桌面端管理的 Paseo 技能保持最新** ([#1309](https://github.com/getpaseo/paseo/pull/1309))
- **Dart 文件和 Dart 代码块现在支持语法高亮** ([#1326](https://github.com/getpaseo/paseo/pull/1326))

### 改进

- 侧边栏中可以审查或已失败的工作区可以标记为已读 ([#1317](https://github.com/getpaseo/paseo/pull/1317))
- 跨 Provider 委派时，子 Agent 保留无人值守的权限 ([#1315](https://github.com/getpaseo/paseo/pull/1315))
- 定时运行的 Agent 打开时显示真实的提示词和标题，而不是看起来空空的 ([#1316](https://github.com/getpaseo/paseo/pull/1316))
- Git 控件优先提供让已就绪的分支得以发布的操作 ([#1316](https://github.com/getpaseo/paseo/pull/1316))
- 多个 Agent 问题逐个显示
- 带有自由填写答案的 OpenCode 问题会在 Paseo 中显示输入的回复
- 委派的 Agent 活动在父工作区中可见
- 会话按最近活动排序
- 更新了 ACP Provider 目录中 Claude Agent、Cline、Codebuddy Code、Factory Droid 和 Qoder 的条目

### 修复

- 时间线追赶不再遗留未加载的较早消息
- 文件预览中的 Markdown 代码正确渲染
- 较长的语音输入重试不再阻塞新的音频
- 可以从主机设置页面使用 Settings 的主机选择器导航
- Diff 行号栏与更改的代码保持对齐
- 负载较高时移动端侧边栏手势保持响应
- 紧凑的底部面板保持显示其页脚和底部间距

## 0.1.89 - 2026-06-02

### 新增

- **通过公开的服务代理链接打开工作区服务** ([#1280](https://github.com/getpaseo/paseo/pull/1280) by [@mcowger](https://github.com/mcowger))
- **选择新 worktree 的创建位置** ([#1230](https://github.com/getpaseo/paseo/pull/1230) by [@mcowger](https://github.com/mcowger))
- **桌面窗口以相同的大小和位置重新打开** ([#1224](https://github.com/getpaseo/paseo/pull/1224) by [@everton-dgn](https://github.com/everton-dgn))
- **委派的 Agent 可以独立运行并定期发送 heartbeat 更新**

### 改进

- Composer 控件更适合较窄的窗格
- fork 拉取请求的徽标在 worktree 中保持可见
- ACP 目录中的 Cline 更新到 v3

### 修复

- 即使清理过程出错，归档 worktree 也能完成 ([#1260](https://github.com/getpaseo/paseo/pull/1260) by [@mcowger](https://github.com/mcowger))
- iOS 聊天消息正确渲染粗体、斜体、删除线和换行 ([#1254](https://github.com/getpaseo/paseo/pull/1254) by [@outofrange-consulting](https://github.com/outofrange-consulting))
- 在右边缘调整拆分窗格大小时不再被裁切 ([#1261](https://github.com/getpaseo/paseo/pull/1261) by [@everton-dgn](https://github.com/everton-dgn))
- Pi 扩展命令的输出不再挂起
- 委派的 Agent 不再计入工作区提醒数量

## 0.1.88 - 2026-06-01

### 新增

- **在新的 Appearance 设置中选择应用主题**
- **设置自定义界面字体**
- **设置自定义代码字体**
- **调整界面文字大小**
- **调整代码文字大小**
- **选择语法高亮主题**
- **让 cron 定时任务对齐到所选的时区** ([#1232](https://github.com/getpaseo/paseo/pull/1232) by [@damselem](https://github.com/damselem))

### 改进

- Settings 现在采用带有主机选择器的扁平侧边栏
- 工作区标签页切换更快
- 紧凑的 Composer 现在以百分比显示上下文用量
- 在工作区子目录中打开的 Agent 终端现在与其他工作区终端显示在一起
- 桌面应用打开时 macOS 显示器可以正常进入空闲 ([#1242](https://github.com/getpaseo/paseo/pull/1242) by [@fireblue](https://github.com/fireblue))
- 生成的大型 diff 现在显示清晰的“过大”占位符，而不是尝试渲染整个文件

### 修复

- 在长时间运行的工具更新前后，聊天历史可以正确追赶
- 拆分或调整窗格大小后终端窗格保持正确的尺寸
- 窗格尺寸变化后，恢复的终端快照可以正确重排
- 启动服务后工作区脚本菜单保持正确的尺寸
- iOS 聊天消息不再隐藏行内链接、URL 或带链接的文件路径 ([#1257](https://github.com/getpaseo/paseo/pull/1257) by [@outofrange-consulting](https://github.com/outofrange-consulting))

## 0.1.87 - 2026-05-30

### 新增

- OpenCode 子 Agent 的权限提示现在会在 Paseo 中显示，以便你批准或拒绝

### 修复

- 修复了动画视图绘制时 Android 间歇性崩溃的问题
- 修复了移动端底部面板关闭后无法重新打开的问题

## 0.1.86 - 2026-05-29

### 新增

- **以编码 Agent 的形式启动 Grok (xAI)**
- **Claude Opus 的 Fast 模式**
- **使用新的 Parakeet v3 语音模型进行多语言本地语音输入**

### 改进

- Edit、Write 和 Read 工具调用现在支持语法高亮
- Provider 加载失败时模型选择器会显示错误
- About 页面显示已连接主机的 daemon 版本
- 可以通过新的刷新按钮按需刷新 git diff
- 预览可以打开当前工作区之外的可读文件
- 没有图标的项目现在显示彩色图标，而不是灰色占位符
- 自动生成的 Agent 标题和 worktree 分支名现在使用你配置的 Provider 回退 ([#1219](https://github.com/getpaseo/paseo/pull/1219) by [@mcowger](https://github.com/mcowger))
- 本地语音输入不再把语音模型放在 daemon 中，从而降低其内存占用

### 修复

- 在移动端，整个 Composer 现在保持在键盘上方，子 Agent 栏和草稿胶囊不再被键盘挡住
- 重新连接后移动端 Agent 时间线会完整追赶，不会丢失消息
- 斜杠命令菜单不再显示两次 /clear

## 0.1.85 - 2026-05-29

### 新增

- **Claude 模型选择器中新增 Opus 4.8**，并提供 1M 上下文的变体

### 改进

- 归档 worktree 现在会把其 Agent 保留在已归档列表中，而不是移除它们
- 归档 Agent 时会清理以它为目标的定时任务

## 0.1.84 - 2026-05-28

### 新增

- **OpenCode Agent 自动接受工具调用**

### 改进

- 可以复制 OpenCode 的恢复命令，在 Paseo 之外继续该会话
- 模型选择器列出所有已启用的 Provider，某个 Provider 加载失败时提供 Retry 按钮
- Provider 设置更易于搜索和管理
- 通过 MCP 连接到 Paseo 的其他 Agent 看到的 Provider、模型和模式与应用中一致 ([#1198](https://github.com/getpaseo/paseo/pull/1198))
- OpenCode Edit 工具调用渲染为内联 diff
- 输入斜杠命令时最佳匹配排在最前面
- 在包含许多 git 文件夹的工作区中 daemon 启动更快
- Markdown 列表的间距更紧凑
- 流式输出 Agent 回复时卡顿更少
- 用户消息的页脚控件与聊天的其余部分对齐
- Agent 模式控件采用更简洁的单色样式
- 紧凑布局把上下文圆环移到页脚的右边缘

### 修复

- 移动端可以在聊天中选择文本 ([#1153](https://github.com/getpaseo/paseo/pull/1153) by [@muzhi1991](https://github.com/muzhi1991))
- 提交 Pi 问题后不再看起来像是打开了第二个提示词 ([#1188](https://github.com/getpaseo/paseo/pull/1188) by [@yuruiz](https://github.com/yuruiz))
- 修复了工作区 git 缓存无上限导致的 daemon 内存泄漏 ([#1200](https://github.com/getpaseo/paseo/pull/1200))
- Provider 诊断包含命令覆盖的二进制路径 ([#1191](https://github.com/getpaseo/paseo/pull/1191))
- daemon 绑定到通配地址时 OpenCode MCP 服务器可以正确连接
- 返回不符合规范输出的 MCP 服务器的工具调用不再校验失败

## 0.1.83 - 2026-05-26

### 修复

- 通过 MCP 创建 Agent 现在会等待它真正启动，因此失败会以明确的创建错误显示
- 通过 MCP 为 Agent 设置定时任务不再拒绝空白的频率占位符
- 在没有思考选项的模型上，草稿消息重新显示 Agent 模式标签

## 0.1.82 - 2026-05-26

### 新增

- **从任意一条用户消息回退聊天或文件** ([#1154](https://github.com/getpaseo/paseo/pull/1154))
- **查看 Agent 会话的累计费用** ([#1163](https://github.com/getpaseo/paseo/pull/1163))
- **把文件拖放到终端以插入其路径** ([#1173](https://github.com/getpaseo/paseo/pull/1173))
- **点击终端中的文件路径，在工作区预览中打开它** ([#1174](https://github.com/getpaseo/paseo/pull/1174))
- **为整个会话批准 OpenCode 权限** ([#1168](https://github.com/getpaseo/paseo/pull/1168))
- **工作区脚本现在显示在移动端标题栏中** ([#1093](https://github.com/getpaseo/paseo/pull/1093) by [@ayhanmalkoc](https://github.com/ayhanmalkoc))
- ACP Provider 目录新增 Devin CLI (by [@Alcimerio](https://github.com/Alcimerio))
- OpenCode Agent 显示其模式颜色

### 改进

- 打开侧边栏时移动端终端键盘会隐藏
- 读取、写入和 OpenCode 工具的活动渲染更加一致 ([#1171](https://github.com/getpaseo/paseo/pull/1171))
- 紧凑的工作区标题栏操作更整洁
- Settings 中的延迟读数更易于浏览 ([#1170](https://github.com/getpaseo/paseo/pull/1170))
- GitHub 报告 PR 已就绪后即可合并拉取请求 ([#1172](https://github.com/getpaseo/paseo/pull/1172))

### 修复

- 移动端斜杠命令自动补全不再闪烁或层级错乱
- 中断 OpenCode Agent 会让它回到空闲状态，而不是显示错误 ([#1169](https://github.com/getpaseo/paseo/pull/1169))
- 遵循按工作区选择的 Provider 模型 ([#1167](https://github.com/getpaseo/paseo/pull/1167))
- 草稿 Composer 保留你选择的权限模式 ([#1175](https://github.com/getpaseo/paseo/pull/1175))
- 终端颜色查询不再返回格式错误的回复
- 消息包含单独的 '%' 时聊天中的文件链接不再崩溃 (by [@Elliotwu-7](https://github.com/Elliotwu-7))

## 0.1.81 - 2026-05-24

### 新增

- **现在可以从支持的浏览器把 Paseo 安装为 Web 应用** ([#1144](https://github.com/getpaseo/paseo/pull/1144))
- **Pi 扩展对话框现在以 Paseo 权限提示的形式出现** ([#1134](https://github.com/getpaseo/paseo/pull/1134) by [@yuruiz](https://github.com/yuruiz))
- 侧边栏新增社区链接和主页按钮

### 改进

- **移动端终端加载更快，恢复已有输出更流畅** ([#1147](https://github.com/getpaseo/paseo/pull/1147))
- 复制助手消息时保留格式
- Agent 元数据回退失败时会记录每个 Provider 的尝试，便于调试

### 修复

- Android：从 Composer 打开的斜杠命令建议保持可交互
- macOS：Alt+字母快捷键恢复正常
- 调整大小时终端窗格不再闪烁
- OpenCode MCP 服务器只注入一次，而不是连接两次
- Import session 不再显示空会话
- Worktree 归档状态不再误报有未推送的提交 ([#1158](https://github.com/getpaseo/paseo/pull/1158))
- `/exit`、`/quit` 和 `/q` 斜杠命令别名现在显示为一行
- 浅色模式下组合快捷键标记清晰可读
- 分段控件在每个分段下方都显示轨道
- 深色模式下底部面板标题栏中的搜索文本清晰可读

## 0.1.80 - 2026-05-21

### 修复

- 在移动端打开下拉菜单不再崩溃

## 0.1.79 - 2026-05-21

### 新增

- **Pi 全面改版，获得一流支持**
  - 通过你已安装的 Pi CLI 运行，因此你的 Pi 扩展和配置都会沿用
  - 安装了 Pi MCP 扩展后，Pi Agent 可以调用 Paseo 工具
  - 可以导入你在终端中启动的 Pi 会话
  - 可以从任意 Agent 复制 Pi 的恢复命令，在终端中继续该会话
  - Windows：通过符号链接和目录联接访问的工作区路径中，Pi 会话能正确匹配
- **新的主屏幕，提供添加项目、导入会话、设置 Provider 和配对设备的快捷图块**
- **直接在一个全新的 worktree 中创建 Agent，运行结束后自动归档**
- **设置适用于你启动的每个 Agent 的自定义系统提示词**
- **重命名工作区、终端和 Agent 标签页** ([#531](https://github.com/getpaseo/paseo/pull/531))
- **ACP Provider 目录新增 DeepSeek TUI** ([#1096](https://github.com/getpaseo/paseo/pull/1096))
- **ACP Provider 目录新增 Kiro CLI** (by [@huhusmang](https://github.com/huhusmang))
- 目录中的 Provider 在模型选择器中显示其图标 ([#1098](https://github.com/getpaseo/paseo/pull/1098))
- 创建 Agent 时传入的自定义环境变量现在会传递到 Agent 进程 ([#1112](https://github.com/getpaseo/paseo/pull/1112))
- NixOS 模块支持自托管中继的公开 TLS 选项 ([#1106](https://github.com/getpaseo/paseo/pull/1106) by [@yzx9](https://github.com/yzx9))

### 改进

- **过时的主机连接会自动恢复，无需手动刷新**
- Paseo 会打开到你上次使用时所在的工作区 ([#1101](https://github.com/getpaseo/paseo/pull/1101))
- 工作区会记住你用哪个编辑器打开它们
- 过时的 daemon 在收到无法理解的命令时会建议升级
- Agent 运行时隐藏语音模式
- Agent 文件链接的提示文字显示完整解析后的文件路径 ([#1088](https://github.com/getpaseo/paseo/pull/1088))
- 工作区 git 状态在后台的刷新频率降低 ([#1102](https://github.com/getpaseo/paseo/pull/1102))

### 修复

- 显示器从睡眠中唤醒后 macOS 桌面端不再冻结 ([#745](https://github.com/getpaseo/paseo/pull/745))
- Windows：Codex 能正确识别 Microsoft Store 安装 ([#1020](https://github.com/getpaseo/paseo/pull/1020) by [@32r4](https://github.com/32r4))
- daemon 重启后工作区选择得以保留 ([#1111](https://github.com/getpaseo/paseo/pull/1111))
- Cursor Agent 会等待斜杠命令加载完成后再列出它们 ([#1099](https://github.com/getpaseo/paseo/pull/1099) by [@chrisbanes](https://github.com/chrisbanes))
- 遇到暂时性的子进程错误时 Codex 子 Agent 继续运行 (by [@xy-plus](https://github.com/xy-plus))
- iPad 终端可以从硬件键盘正确发送 Ctrl+C (by [@samatar26](https://github.com/samatar26))
- 包含非 ASCII 字符的 Git 文件名正确渲染 (by [@samatar26](https://github.com/samatar26))
- 粘贴快捷键可以在 Dvorak 键盘布局上使用 (by [@qin-nz](https://github.com/qin-nz))
- 对于路径需要 SDK 编码的项目，Claude 文件链接可以正确解析
- 聊天中不再出现重复的 Claude 结果文本 ([#1095](https://github.com/getpaseo/paseo/pull/1095))
- 动态 UI 样式不再把 CSS 规则泄漏到整个页面 ([#1103](https://github.com/getpaseo/paseo/pull/1103))
- 中继握手会拒绝试图在中途更换加密密钥的会话 ([#1037](https://github.com/getpaseo/paseo/pull/1037) by [@joaosa](https://github.com/joaosa))

## 0.1.78 - 2026-05-18

### 改进

- **移动端模型选择器更快、更直接** 选择模型、模式或思考选项所需的点击更少

### 修复

- 拆分窗格不再丢失滚动位置
- 在移动端底部面板中输入不再闪烁
- 在移动端 Web 上滑动关闭底部面板不再崩溃

## 0.1.77 - 2026-05-18

### 新增

- **结束和重启 Agent 的斜杠命令**
- **聊天中代码块的语法高亮**
- **聊天中代码块的复制按钮**
- **可配置的终端回滚缓冲区** ([#1021](https://github.com/getpaseo/paseo/pull/1021) by [@32r4](https://github.com/32r4))
- 助手文件链接包含行范围时会在该范围打开
- Agent 状态菜单中显示模式图标 ([#1059](https://github.com/getpaseo/paseo/pull/1059) by [@32r4](https://github.com/32r4))
- MCP 提供定时任务的更新、日志和单次运行工具 ([#1032](https://github.com/getpaseo/paseo/pull/1032) by [@skevetter](https://github.com/skevetter))
- 自托管中继可以为公开端点使用不同的 TLS 设置 ([#1045](https://github.com/getpaseo/paseo/pull/1045) by [@yzx9](https://github.com/yzx9))

### 改进

- 用户消息现在有独特的气泡填充色，使聊天层次更清晰
- 关闭标签页会回到其父标签页
- 悬停时 diff 行显示完整文件路径 ([#1061](https://github.com/getpaseo/paseo/pull/1061) by [@Myriad-Dreamin](https://github.com/Myriad-Dreamin))
- `ls` 无法连接时 CLI 会显示远程 daemon 主机 ([#1043](https://github.com/getpaseo/paseo/pull/1043) by [@mturac](https://github.com/mturac))
- 通过 Nix 安装的 daemon 更小 ([#966](https://github.com/getpaseo/paseo/pull/966) by [@ixxie](https://github.com/ixxie))
- 继承用户 PATH 时，Nix 安装会遵循 home-manager 配置路径 ([#1040](https://github.com/getpaseo/paseo/pull/1040) by [@ixxie](https://github.com/ixxie))

### 修复

- OpenCode 探测不再创建空会话
- OpenCode 自定义命令不再挂起
- OpenCode 会话导入在更多环境中都能成功
- 原生 diff 行可以正确展开 ([#940](https://github.com/getpaseo/paseo/pull/940) by [@bolasblack](https://github.com/bolasblack))
- Web 上的移动端侧边栏交互可以正常工作 ([#900](https://github.com/getpaseo/paseo/pull/900) by [@nikuscs](https://github.com/nikuscs))
- 移动端 Web 的拖动手势可以可靠触发 ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- 移动端 Web 的拖放可以正确激活 ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- iOS Safari 聚焦 Composer 时不再缩放 ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- 移动端 Web Composer 中 Enter 的行为保持一致 ([#1048](https://github.com/getpaseo/paseo/pull/1048) by [@nikuscs](https://github.com/nikuscs))
- 带有长提示词时调整大小 Composer 不再闪烁
- 助手消息中的行内代码链接打开正确的文件
- 主机切换器弹出框足够宽，可以显示主机名称 ([#981](https://github.com/getpaseo/paseo/pull/981) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))
- Windows：导入已有会话时可以正确匹配路径 ([#1012](https://github.com/getpaseo/paseo/pull/1012) by [@kj1534](https://github.com/kj1534))

## 0.1.76 - 2026-05-15

### 新增

- **聊天时间戳和回合耗时** 每条消息都会显示发送时间，每个回合都会显示 Agent 用了多长时间
- **Claude Code 和 Codex 的 Auto Review 权限模式** Agent 在每个助手回合之后停下等待审查，而不是无人值守地运行 ([#928](https://github.com/getpaseo/paseo/pull/928), [#963](https://github.com/getpaseo/paseo/pull/963) by [@bolasblack](https://github.com/bolasblack))
- 在聊天中显示 Codex 的上下文压缩事件和 `/compact` 命令
- 可选在 PR 合并后自动归档 worktree
- 把 GitHub PR 或 issue 的 URL 粘贴到 Composer 中即可将其作为上下文附加
- 在 PR 悬停卡片中显示 GitHub 自动合并操作
- 在 PR 悬停卡片中显示所有 PR 检查的数量
- 可以重命名项目，以区分文件夹名称相同的重复项目
- 归档有未提交或未推送工作的 worktree 之前会进行确认
- Claude Code 现在会读取 `~/.claude/settings.json` 中的模型，因此自定义的模型列表会显示在模型选择器中
- 本地的 Claude Code 设置（`.claude/settings.local.json`）按工作区生效
- 通用 ACP Provider 的诊断信息显示在模型选择器中
- 可以为 Paseo 子 Agent 设置 fast 模式 ([#909](https://github.com/getpaseo/paseo/pull/909), [#910](https://github.com/getpaseo/paseo/pull/910) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))

### 改进

- 在聊天中显示 Claude 的错误消息，而不是静默结束回合
- 只附加了一个 PR 时，工作区检出选择器会自动选中它
- 从分支创建时，新工作区流程会遵循当前检出的分支 ([#909](https://github.com/getpaseo/paseo/pull/908) by [@sbtobb](https://github.com/sbtobb))
- 来自控制台订阅 Provider 的 OpenCode 模型现在会出现在模型选择器中 ([#917](https://github.com/getpaseo/paseo/pull/917) by [@t2o2](https://github.com/t2o2))
- Cursor 模型选择器反映 Cursor ACP 客户端提供的模型 ([#958](https://github.com/getpaseo/paseo/pull/958) by [@chrisbanes](https://github.com/chrisbanes))

### 修复

- iPad 硬件键盘的 Enter 可以提交 Composer ([#919](https://github.com/getpaseo/paseo/pull/919) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))
- 对于细粒度 GitHub 令牌，PR 状态会回退到不含检查的查询 ([#932](https://github.com/getpaseo/paseo/pull/932) by [@32r4](https://github.com/32r4))
- ACP 错误显示为可读文本，而不是 `[object Object]`
- 上游 Provider 停滞时 OpenCode 在重试时不再挂起
- 上游分支被删除后 worktree 的领先提交数正确
- 从分支创建的 worktree 跟踪正确的上游
- 文件更改视图可以在还没有提交的空仓库中使用
- 助手消息中的文件链接打开正确的文件
- 默认的思考选项与所选模型的能力相匹配
- Shift+Enter 在终端输入模式中恢复正常
- 重新打开项目后不再出现重复的项目条目
- 由 Pi 支持的会话在遇到 Copilot 413 后可以恢复，而不是一直卡住
- 启动 Agent 时跳过探测无关的可执行文件候选
- 连接和断开竞争时中继的 E2EE 可以干净地重新连接
- 重新配置后工作区类型与项目类型保持同步
- zsh 集成文件安装时带有可用的运行时模式
- 创建和归档后 MCP worktree 缓存会刷新 ([#911](https://github.com/getpaseo/paseo/pull/911) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))

## 0.1.75 - 2026-05-12

### 新增

- 可以在设置中设置语音输入和语音模式使用的语音转文字语言 ([#941](https://github.com/getpaseo/paseo/pull/941))

### 修复

- Codex 恢复失败现在会以明确的错误显示，而不是让 Agent 静默卡住 ([#947](https://github.com/getpaseo/paseo/pull/947))
- 设置了自定义 `OPENAI_BASE_URL` 的、扩展自 Codex 的自定义 Provider 现在可以正确路由 ([#915](https://github.com/getpaseo/paseo/pull/915))
- 修复了 Copilot 的 **Allow All** 模式（由 Autopilot 更名而来） ([#935](https://github.com/getpaseo/paseo/pull/935))
- 桌面端：仍在运行的 daemon 旁边留有过时的 PID 文件时，daemon 启动不再失败 ([#913](https://github.com/getpaseo/paseo/pull/913) by [@biaoma-ty](https://github.com/biaoma-ty))
- 可以从图片选择器正确附加 iPhone 的 HEIC 照片 ([#934](https://github.com/getpaseo/paseo/pull/934))
- 定时任务的 Agent 现在会在每次运行后自动归档 ([#945](https://github.com/getpaseo/paseo/pull/945))
- Windows：Codex 命令摘要会去掉 `pwsh`、`powershell` 或 `cmd` 包装 ([#931](https://github.com/getpaseo/paseo/pull/931) by [@32r4](https://github.com/32r4))
- iPad：在宽布局中，设置侧边栏和主侧边栏遵循顶部安全区域 ([#922](https://github.com/getpaseo/paseo/pull/922), [#937](https://github.com/getpaseo/paseo/pull/937) by [@kongjiadongyuan](https://github.com/kongjiadongyuan))

## 0.1.74 - 2026-05-11

### 修复

- **OpenCode Agent 的回合不再停滞** Paseo 现在跟随 OpenCode 的全局事件流，因此回合能可靠地流式输出，而不会退回到脆弱的恢复路径 ([#916](https://github.com/getpaseo/paseo/pull/916))

## 0.1.73 - 2026-05-10

### 修复

- **OpenCode Agent 在 OpenCode 1.14.42+ 上恢复可用** ([#895](https://github.com/getpaseo/paseo/pull/895), [#902](https://github.com/getpaseo/paseo/pull/902), [#904](https://github.com/getpaseo/paseo/pull/904) by [@atomlink-ye](https://github.com/atomlink-ye), [@plutofog](https://github.com/plutofog))
- Web：在不支持 `crypto.randomUUID` 的浏览器中打开工作区不再挂起 ([#858](https://github.com/getpaseo/paseo/pull/858) by [@cokekitten](https://github.com/cokekitten))
- Codex 子 Agent 的子工具调用现在会报告最终的失败状态，而不是一直显示“运行中” ([#899](https://github.com/getpaseo/paseo/pull/899))
- 没有显式 TLS 标志的旧中继配对 URL 恢复可用 ([#896](https://github.com/getpaseo/paseo/pull/896))
- macOS：标签页跳转快捷键不再与系统快捷键冲突 ([#859](https://github.com/getpaseo/paseo/pull/859) by [@nikuscs](https://github.com/nikuscs))
- Web：在桌面浏览器上 Composer 不再触发底部面板键盘 ([#898](https://github.com/getpaseo/paseo/pull/898) by [@nikuscs](https://github.com/nikuscs))
- Windows：git 操作不再在每次调用时闪出控制台窗口 ([#897](https://github.com/getpaseo/paseo/pull/897))
- 文件浏览器不再跟随指向工作区根目录之外的符号链接 ([#847](https://github.com/getpaseo/paseo/pull/847) by [@joaosa](https://github.com/joaosa))
- 桌面端只通过 http(s) 和 mailto 协议打开外部 URL ([#845](https://github.com/getpaseo/paseo/pull/845) by [@joaosa](https://github.com/joaosa))
- MCP 调试请求日志现在会隐去请求正文 ([#842](https://github.com/getpaseo/paseo/pull/842) by [@joaosa](https://github.com/joaosa))

## 0.1.72 - 2026-05-10

### 修复

- **Codex 审批提示不再挂起** 修复了 0.1.70 引入的回归：Codex Agent 会在命令和文件审批上永远等待——提示从未到达应用，Agent 一直卡在“运行中” ([#866](https://github.com/getpaseo/paseo/pull/866), [#869](https://github.com/getpaseo/paseo/pull/869))
- **Windows：Codex 输出非 JSON 内容时 daemon 不再崩溃** 来自 Codex CLI 的本地化 stdout 行现在会被忽略，而不会拖垮 daemon 工作进程 ([#866](https://github.com/getpaseo/paseo/pull/866))
- 现在可以把图片拖放到新建工作区屏幕上 ([#850](https://github.com/getpaseo/paseo/pull/850))
- 从工具栏归档 worktree 会立即跳转，而不会让你在失效的屏幕上停留片刻 ([#852](https://github.com/getpaseo/paseo/pull/852))
- 由 Pi 支持的会话在关闭时会干净地退出，并释放 Pi 端的扩展资源 ([#863](https://github.com/getpaseo/paseo/pull/863))

## 0.1.71 - 2026-05-09

### 新增

- **把已有的 Claude、Codex 和 OpenCode 会话导入** Paseo——在终端中开始的对话可以在应用中继续，并保留完整的时间线 ([#766](https://github.com/getpaseo/paseo/pull/766), [#833](https://github.com/getpaseo/paseo/pull/833))
- **子 Agent 现在显示在 Composer 上方的可折叠区域中**，方便你跳转到主 Agent 创建的 Agent ([#532](https://github.com/getpaseo/paseo/pull/532))
- 直接从检出窗格合并拉取请求 ([#814](https://github.com/getpaseo/paseo/pull/814))
- 自定义 Paseo 按项目用于自动生成 Agent 标题、分支名、提交信息和拉取请求描述的提示词 ([#836](https://github.com/getpaseo/paseo/pull/836))
- 无需先输入提示词即可打开空工作区 ([#834](https://github.com/getpaseo/paseo/pull/834))
- 项目设置现在分组显示，并带有指向相关文档的行内链接 ([#837](https://github.com/getpaseo/paseo/pull/837))
- 桌面端提供丰富的上下文菜单——复制链接、复制图片和拼写检查建议
- 归档由 Codex 支持的 Agent 现在也会归档底层的原生 Codex 线程 ([#827](https://github.com/getpaseo/paseo/pull/827) by [@32r4](https://github.com/32r4))

### 改进

- 打开工作区时会自动聚焦需要你关注的 Agent ([#828](https://github.com/getpaseo/paseo/pull/828))
- 无人值守的 Agent 通过 MCP 在其他 Provider 上创建子 Agent 时，子 Agent 现在也以无人值守模式启动

### 修复

- iOS 项目选择器现在会提交输入的路径 ([#831](https://github.com/getpaseo/paseo/pull/831))
- 发往多个 Agent 的系统消息和聊天提及现在能一致地送达每个接收方 ([#830](https://github.com/getpaseo/paseo/pull/830))
- 点击 Agent 输出中的 Markdown 链接时，除了打开链接，不再同时重新加载桌面应用
- macOS 桌面端标签页跳转快捷键现在使用 Cmd+Option+1-9，避免与基于 Option 的国际键盘字符（如 `@`）冲突

### 安全

- 本地状态文件（daemon 密钥对、存储的凭据、持久化的配置）现在只有所属用户可读 ([#825](https://github.com/getpaseo/paseo/pull/825) by [@joaosa](https://github.com/joaosa))

## 0.1.70 - 2026-05-08

### 破坏性变更

- **Claude Agent 现在要求 `claude` 位于 PATH 中** 运行 Claude Agent 之前请全局安装 Claude Code（`npm install -g @anthropic-ai/claude-code`）——Paseo 不再附带内置的回退二进制。这与 Codex 和 OpenCode 的做法一致，并让每个平台的桌面安装包缩小约 210 MB

### 新增

- **一键添加 ACP Provider**——从内置目录添加 Cursor、Hermes、Qwen Coder、Kimi Code 等 ACP Agent，无需手写配置
- Codex `/goal` 斜杠命令——在 Codex Agent 运行时于回合中途设置或更新目标
- 模型选择器中现在可以选择 Claude 的 Sonnet 4.6 1M 上下文模型
- 识别粘贴到 Composer 搜索中的 GitHub issue 和 PR URL
- `paseo worktree create` CLI 命令，功能与 MCP `create_worktree` 工具对等
- `paseo schedule update` 可以原地编辑定时任务，无需重新创建
- 用于 cron 式触发的 `paseo schedule run-once`，以及 `schedule` 和 `loop` 上的 `--mode`。后台运行现在默认使用无人值守模式
- 项目设置现在列出来自任意远程仓库的工作区——GitLab、Gitea、Bitbucket、自托管和 SSH 风格的 URL，而不只是 GitHub ([#681](https://github.com/getpaseo/paseo/pull/681) by [@krumpyzoid](https://github.com/krumpyzoid))

### 改进

- 技能现在按需安装、更新和卸载，而不是在每次桌面端启动时静默自动同步
- 自托管中继可以选择为 TLS 连接使用 `wss://`
- 工作区打开目标只显示当前 daemon 可访问的选项
- 组合框搜索会匹配模型描述，而不只是名称
- Codex 图片附件以路径 markdown 的形式行内渲染
- 子 Agent 任务通知不再干扰父 Agent 的时间线
- 语音模式：思考提示音更轻，界面细节更打磨
- 设置侧边栏顺序：Projects 现在位于 General 之后
- 桌面应用的 Electron 升级到 41.2.0

### 修复

- **Claude Agent：daemon 不再在回合中途崩溃**，即使底层 SDK 在连接断开后发出了多余的控制消息
- **Windows：** 终端可以可靠地启动并干净地关闭，不会留下卡住的进程
- **Linux：** 在繁忙的工作树上，工作区文件监视器不再产生事件风暴，修复了大型仓库上的 CPU 峰值 ([#794](https://github.com/getpaseo/paseo/pull/794) by [@312223105](https://github.com/312223105))
- 基于 ACP 的 Agent 可以可靠地启动终端 shell 命令 ([#793](https://github.com/getpaseo/paseo/pull/793) by [@ebg1223](https://github.com/ebg1223))
- 检出的简要统计现在会计入未跟踪的文件 ([#608](https://github.com/getpaseo/paseo/issues/608), [#762](https://github.com/getpaseo/paseo/pull/762) by [@somus](https://github.com/somus))
- 端口 443 上的中继端点会自动使用 TLS ([#774](https://github.com/getpaseo/paseo/pull/774) by [@caoer](https://github.com/caoer))
- 桌面端 CLI 透传的 TTY 处理——从桌面应用启动的交互式命令现在行为正确
- CLI 会遵循 `PASEO_PASSWORD` 环境变量来连接受密码保护的 daemon
- daemon 关闭时使用 tree-kill 干净地终止所有子进程
- Agent 启动路径能更可靠地处理缺失的可执行文件和非常规的安装布局
- OpenCode 现在会转发 Provider 的重试错误，而不是静默吞掉
- Codex 导入不再回退到错误的默认模式
- 在可编辑字段中输入时，窗格键盘快捷键不再触发
- 在 Web 上冷启动导航到工作区 URL 时，现在会落在正确的侧边栏条目上
- 修复了 Web 上的工作区导航回归
- 消除了重复的工作区外壳导航
- “Update installed”提示不再错误地闪现
- 浏览器窗格的重新加载焦点和开发者工具处理
- MCP 终端捕获现在包含回滚缓冲区
- 通过 MCP 针对已有 worktree 创建 Agent 时，worktree 分支不再被重命名
- 在已注册工作区的子目录中创建 Agent 现在会在该子目录中运行，而不是跳到父目录 ([#551](https://github.com/getpaseo/paseo/issues/551))
- 非 GitHub 项目的显示名称取自远程仓库的 owner/repo，而不是本地路径
- 桌面端 IPC 封装进共享的 mutation/query hook，修复了过时状态和间歇性失败 ([#761](https://github.com/getpaseo/paseo/issues/761))
- `paseo schedule create --host` 现在要求 `--cwd`，以免在错误的目录中运行定时任务
- `paseo schedule create --every` 默认立即运行一次，之后按配置的间隔运行
- MCP `create_agent` 会校验所请求的模式，并拒绝静默的跨 Provider 继承

## 0.1.69 - 2026-05-05

### 修复

- 内部 daemon 进程崩溃时 Paseo 现在会自动恢复——你的 Agent 保持连接而不会卡住，你也无需重启任何东西
- 回答 Claude Agent 的交互式问题现在能正确送达 Claude，而不会被丢弃 ([#760](https://github.com/getpaseo/paseo/pull/760) by [@somus](https://github.com/somus))

## 0.1.68 - 2026-05-05

### 修复

- 全新安装后首次启动桌面应用不再失败

## 0.1.67 - 2026-05-03

### 修复

- 归档 worktree 或工作区立即生效，无需等待 daemon，失败时会自动回滚
- 桌面设置中的内置 daemon 开关现在真正生效
- 旧版迁移后，桌面设置不再在应用启动时被重置
- 桌面 daemon 启动失败现在会显示在启动屏幕上并响应重试，而不是让应用静默卡住
- 内部 LLM 调用（分支名、提交信息、PR 文本）不再在你的 Provider 历史中留下临时的 Agent 会话

## 0.1.66 - 2026-05-03

### 修复

- 流式 markdown 会保留末尾的换行，因此在 Agent 仍在输出时段落间距保持正确
- Agent 初始化失败会在 30 秒内显示，而不是 5 分钟
- 终端会回复 ANSI 光标位置查询，因此询问光标位置的工具不再挂起

## 0.1.65 - 2026-05-03

### 新增

- **应用内浏览器**——在任意工作区中打开真正的 Web 浏览器来测试你的应用 ([#670](https://github.com/getpaseo/paseo/pull/670) by [@jasonkneen](https://github.com/jasonkneen))
- git diff 窗格中的行内审查评论。点击行号即可开始评论 ([#530](https://github.com/getpaseo/paseo/pull/530))
- 现在会显示 Codex、OpenCode 和 Claude 的子 Agent 活动 ([#672](https://github.com/getpaseo/paseo/pull/672), [#658](https://github.com/getpaseo/paseo/pull/658) by [@thisisryanswift](https://github.com/thisisryanswift))
- 在更改窗格的 git 操作菜单中一步完成分支的拉取和推送
- 使用 `paseo import --provider <name> <id>` 恢复已有的 Agent 会话 ([#632](https://github.com/getpaseo/paseo/pull/632))
- daemon 连接支持密码认证和 SSL ([#635](https://github.com/getpaseo/paseo/pull/635))
- 在 CLI 中使用配对邀请 URL 通过中继连接到 daemon ([#639](https://github.com/getpaseo/paseo/pull/639))
- **Windows：** 现在提供原生 ARM64 构建
- 内置的 Paseo 技能现在会在桌面应用启动时自动刷新

### 改进

- Codex 流式输出响应更快——保留消息边界，输出更早到达
- 终端会话在专用的工作进程中运行，稳定性更好
- 新 worktree 的分支名取自你的提示词和附件，而不是通用占位符
- 审查评论界面更整洁、更易浏览
- 配置了密码时，daemon 的 `/api/status` 端点现在受密码认证保护

### 修复

- **Apple Silicon Mac：** 桌面更新流水线现在以原子方式发布清单，消除了可能在 Apple Silicon Mac 上安装 Intel 构建并导致渲染进程 CPU 占用超过 100% 的竞态。受影响的用户会自动恢复——electron-updater 的 Rosetta 检测会在下一次检查更新时迁回 arm64 ([#555](https://github.com/getpaseo/paseo/issues/555))
- **Linux：** `.deb` 和 `.rpm` 包现在在程序坞和进程列表中显示为 `Paseo`，而不是 `Paseo.bin`。`--no-sandbox` 现在只作用于 AppImage，与 VS Code 的沙箱处理一致 ([#602](https://github.com/getpaseo/paseo/issues/602))
- **Windows：** Git diff 命令遇到包含特殊字符的路径不再出错 ([#629](https://github.com/getpaseo/paseo/pull/629))
- Cursor CLI 和其他 ACP 自定义 Provider 可以可靠地启动 ([#628](https://github.com/getpaseo/paseo/pull/628))
- WebSocket 客户端在流中途断开时 daemon 保持运行，崩溃时现在会写入一条致命日志，而不是静默消失 ([#613](https://github.com/getpaseo/paseo/pull/613) by [@yuruiz](https://github.com/yuruiz))
- 长 Agent 时间线可以通过中继干净地重新连接，而不会在追赶时反复断开 ([#657](https://github.com/getpaseo/paseo/pull/657) by [@fireblue](https://github.com/fireblue))
- 重新打开 Agent 时，Agent 时间线以更小的追赶请求刷新
- 终端快照在客户端重新连接之前可靠地刷新
- 当聚焦的工作区已是最新时，工作区重新连接会避免不必要的刷新工作
- Agent 标签页失去焦点时语音输入继续录音
- OpenCode 模式选择器现在列出所有模式中可用的 Agent ([#606](https://github.com/getpaseo/paseo/pull/606) by [@thisisryanswift](https://github.com/thisisryanswift))
- Codex 计划审批面板不再重复
- 导入的 Agent 会立即显示正确的标题
- OpenCode 会显示无效的模式或模型错误，而不是挂起
- 已归档的 worktree 保持隐藏，不会闪回列表 ([#640](https://github.com/getpaseo/paseo/pull/640))
- Web 下拉菜单不再意外改变大小
- 可见的更改窗格与工作树的 diff 保持同步
- 时间线上的工具详情行恢复可选择
- setup、teardown 和终端操作中的 `paseo.json` 解析错误现在会显示明确的错误，而不是静默失败
- 修复了 Web 上 diff 行号栏在某些情况下错位一行的问题
- 在回合中途加载时间线时，流式的 Agent 输出可以干净地对齐 ([#663](https://github.com/getpaseo/paseo/pull/663))
- 助手消息中的图片在加载时显示加载指示器，加载失败时显示“Image unavailable”回退，而不是一片空白
- 隔离的底部面板模态框可以关闭并重新打开，不会卡住

## 0.1.64 - 2026-04-28

### 新增

- OpenCode 现在有自动批准工具调用的 Full Access 模式 ([#595](https://github.com/getpaseo/paseo/pull/595) by [@tmih06](https://github.com/tmih06))
- OpenCode 支持可执行的斜杠命令 ([#597](https://github.com/getpaseo/paseo/pull/597) by [@tmih06](https://github.com/tmih06))

### 改进

- 在非常大的项目中 `@` 提及保持流畅 ([#600](https://github.com/getpaseo/paseo/pull/600) by [@yuruiz](https://github.com/yuruiz))

### 修复

- `paseo.json` 存在解析错误时工作区仍能加载

## 0.1.63 - 2026-04-28

### 新增

- 带有内置 `paseo.json` 编辑器的项目设置页面
- 冷启动会恢复你上次打开的工作区
- 工具调用徽标上有一个按钮，可直接打开所引用的文件
- 从工作区的打开菜单中在 GitHub 上打开当前分支 ([#583](https://github.com/getpaseo/paseo/pull/583) by [@Myriad-Dreamin](https://github.com/Myriad-Dreamin))
- 在 Settings 中启用或停用 Provider，无需编辑配置文件
- 缺少 worktree setup 脚本时，Paseo 会提示你进行配置
- 选择关闭桌面应用时是否关闭 daemon

### 改进

- 重新设计了 Provider 设置和模型选择
- 对于兼容 OpenAI 的 Provider，可以配置语音模式的转写端点 ([#570](https://github.com/getpaseo/paseo/pull/570) by [@yuruiz](https://github.com/yuruiz))
- 添加项目不再等待 GitHub PR 状态加载
- 启动屏幕更简洁——只有 logo 和一道淡淡的微光
- `paseo.json` 的 setup 和 teardown 接受单个命令字符串，而不只是数组
- 归档 worktree 立即生效，无需等待后端确认
- 加载或流式输出时，Agent 时间线和 git diff 列表不再跳动

### 修复

- `paseo loop run` 和 `paseo run` 现在会遵循 `--provider` 和 `--model` 标志 ([#594](https://github.com/getpaseo/paseo/pull/594) by [@VincenzoRocchi](https://github.com/VincenzoRocchi))
- 只设置了 DeepSeek 或其他非 OpenAI/Anthropic/OpenRouter 的 API 密钥时，Pi Provider 也会显示
- 为新 Agent 选择默认模型时，会考虑来自 `additionalModels` 和 `profileModels` 的自定义模型
- 文件预览的行号在第 99 行之后仍保持在一行内
- 在 macOS 上 Cmd+Q 会退出桌面应用，而不是让它在后台继续运行
- 渲染出现问题后终端会话可以干净地恢复，包括 nvim 的初始尺寸调整
- 终端协议查询的响应不再泄漏到浏览器中
- 助手链接颜色重新与主题一致
- 带行号的文件链接（如 `foo.ts:42`）可以从助手消息中正确打开
- Claude 的 Grep 结果会显示在搜索详情正文中
- 重新打开 worktree 会落在正确的项目下
- 来自已停用或不可用 Provider 的 Agent 在历史中保持可见
- 新的 CLI Agent 现在要求指定 Provider，而不是静默失败
- Git diff 标题不再被截断
- Provider 诊断模态框在矮屏幕上可以滚动
- Provider 诊断显示真实的错误和底层子进程输出，而不是通用消息
- 已归档的工作区不再干扰工作目录解析
- 在消息上三击不再把选区扩展到相邻的气泡
- 打包后的桌面应用会保留你的 zsh 提示符

## 0.1.62 - 2026-04-23

### 新增

- 应用与 daemon 版本不一致时侧边栏会显示警告，并提供前往设置的快捷方式

### 改进

- 工作区在启动时立即显示在侧边栏中，无需等待 git 注册

### 修复

- 从 fork 打开的 PR 的拉取请求状态可以正确解析
- 在打包构建中，从 macOS 桌面应用安装 paseo CLI 现在可以正常工作
- 从桌面应用启动的 Agent 不再继承仅限 Electron 的环境变量

## 0.1.61 - 2026-04-23

### 新增

- Provider 配置中的 `additionalModels` 选项可以添加模型或重新命名模型，而无需替换整个列表——条目会与运行时发现的模型（ACP）或你的静态 `models` 列表合并。参见 [Provider 文档](https://paseo.sh/docs/providers)
- 新的 [Provider 文档页面](https://paseo.sh/docs/providers)，在一处涵盖一流 Provider 和所有自定义 Provider 的配置模式

### 改进

- Pi 在启动时会加载你已安装的扩展，因此其模型会显示在模型选择器中
- 调整资源管理器侧边栏大小不再重新渲染工作区的其余部分
- 助手消息中的图片（文件路径和行内 data URL）会作为本地附件保存，并在文件窗格中打开

## 0.1.60 - 2026-04-22

### 新增

- 每个 worktree 的脚本和服务——在 `paseo.json` 中定义命名命令，长时间运行的服务会被托管，拥有自己的端口和像 `http://web.my-app.localhost:6767` 这样友好的代理 URL。参见 [worktree 指南](https://paseo.sh/docs/worktrees)
- 直接从工作区标题栏为 worktree 启动脚本和服务
- 每个工作区中新增 Setup 标签页，实时显示 setup、teardown 和脚本进度
- 资源管理器侧边栏中显示 GitHub 检查和 PR 审查，并提供展示完整明细的悬停卡片
- 新的 worktree 创建流程可以选择基础分支，或检出已有的 GitHub 拉取请求
- 把 GitHub issue 和拉取请求作为提示词上下文的一部分附加给 Agent
- 工作区侧边栏中的拉取请求窗格
- 重新设计的 Settings 屏幕，采用模块化的分区导航
- 按主机配置 Provider——在每台远程主机上独立设置 Provider、模型和凭据
- 直接集成 Pi，取代 ACP 桥接，流式输出更快、卡顿更少
- Beta 发布渠道——在 Settings 中选择加入，即可在桌面 beta 构建升级为稳定版之前收到它们
- 新建工作区选择器按最近使用对分支排序，并支持快速搜索

### 改进

- 在桌面端和移动端，工作区和标签页切换大幅加快——你可以并行打开许多工作区而不会卡顿
- 在大量工具输出期间 Agent 流渲染更流畅
- 应用启动经由稳定的连接，并在不闪烁的情况下落在正确的屏幕上
- Provider 刷新更可靠，不再因暂时性故障而停滞
- Git 和 GitHub 状态与提交、切换分支和推送等本地更改保持同步
- 重新设计了 Composer 附件，采用更简洁的胶囊布局和图片灯箱
- 应用内通知会发送到你实际正在查看的界面
- 打开 Settings 时键盘快捷键仍然可用
- Escape 可以可靠地中断当前 Agent
- 检出来自 fork 的拉取请求会落在带 owner 前缀的分支上，避免多个 fork 冲突
- `paseo ls` 默认显示活跃的 Agent；传入 `-a` 可包含已归档的 Agent
- GitHub 分支和 PR 选择器加载更快——查询会推迟到选择器打开时

### 修复

- 在 Web 上发送后 Composer 文本框会缩回原来的大小
- 新工作区草稿在提交后被清除，而不会一直留着
- 替换运行中的 Agent 时会清理之前的 Agent，而不会把它留下
- Agent 通知不再被处于后台的已聚焦客户端吞掉
- 已移除的工作区文件夹重新从工作区列表中消失
- 批准计划后 Codex 保持 fast 模式 ([#526](https://github.com/getpaseo/paseo/pull/526) by [@therainisme](https://github.com/therainisme))
- 工作区标签页焦点在页面刷新后得以保留
- Settings 屏幕不再因多余的间距把标题栏往下推
- 分支切换器的标题在窄行中不再溢出
- 取消后 iOS 图片选择器不再让屏幕失去响应
- 如果之前的尝试被中断，归档 worktree 可以干净地恢复
- Agent 消息中以 `~` 开头的路径的图片可以加载，而不会一直转圈
- Agent 仍在流式输出时，移动端的工具调用块可以正确展开
- 追赶范围与投影范围重叠时时间线不再卡顿
- 替换回合正在进行时 Codex 不再闪现空闲状态
- rebase 进行中时分支状态可以正确恢复
- 工作区悬停卡片在屏幕边缘附近不再被裁切

## 0.1.59 - 2026-04-16

### 新增

- Claude 模型选择器中新增 Opus 4.7，并提供 1M 上下文的变体
- Opus 4.7 新增 Extra High 推理强度，介于 High 和 Max 之间

## 0.1.58 - 2026-04-16

### 新增

- Markdown 文件在文件窗格中渲染为格式化的 markdown ([#427](https://github.com/getpaseo/paseo/pull/427) by [@aaronflorey](https://github.com/aaronflorey))
- Cmd+L（Windows/Linux 上为 Ctrl+L）聚焦 Agent 消息输入框
- Provider 模型按新鲜度 TTL 刷新；Settings 显示上次更新时间和所有获取错误 ([#426](https://github.com/getpaseo/paseo/pull/426))
- Provider 配置中的 `disallowedTools` 选项，可以禁止 Agent 使用特定工具

### 改进

- Windows：Agent 可以从 npm `.cmd` 包装脚本、带空格的路径和 JSON 配置参数可靠地启动——修复了 `spawn EINVAL` 启动错误 ([#454](https://github.com/getpaseo/paseo/pull/454))
- OpenCode 权限提示包含发起请求的工具的上下文 ([#398](https://github.com/getpaseo/paseo/pull/398) by [@aaronflorey](https://github.com/aaronflorey))
- OpenCode 的待办和压缩事件会在时间线中渲染 ([#429](https://github.com/getpaseo/paseo/pull/429) by [@aaronflorey](https://github.com/aaronflorey))
- OpenCode 会话在关闭时干净地归档 ([#408](https://github.com/getpaseo/paseo/pull/408) by [@aaronflorey](https://github.com/aaronflorey))
- OpenCode 斜杠命令可以从 SSE 超时中恢复 ([#407](https://github.com/getpaseo/paseo/pull/407) by [@aaronflorey](https://github.com/aaronflorey))
- Paseo MCP 工具可以作用于已归档的 Agent，与 CLI 一致 ([#423](https://github.com/getpaseo/paseo/pull/423))
- 在所有 Web 视图中，原生滚动条与当前主题一致 ([#399](https://github.com/getpaseo/paseo/pull/399) by [@ethersh](https://github.com/ethersh))

### 修复

- 在 iOS 上可以选择和复制代码文件预览 ([#447](https://github.com/getpaseo/paseo/pull/447) by [@muzhi1991](https://github.com/muzhi1991))
- 重新打开同一文件时，文件预览不再显示过时的内容 ([#411](https://github.com/getpaseo/paseo/pull/411) by [@muzhi1991](https://github.com/muzhi1991))
- 页面刷新后客户端重新连接时，文件浏览器会重新初始化 ([#442](https://github.com/getpaseo/paseo/pull/442) by [@1996fanrui](https://github.com/1996fanrui))
- 通用 ACP Provider 不再收到重复的命令参数 ([#444](https://github.com/getpaseo/paseo/pull/444) by [@edvardchen](https://github.com/edvardchen))
- 非 git 工作区的标题栏不再显示分支图标
- 移动端分支切换器的布局保持稳定
- 选择器行中的模型名称不再在单词中间截断
- 在移动端重新连接后消息按正确顺序显示
- 清除 Agent 提醒时不再因超时而抛出错误

## 0.1.56 - 2026-04-14

### 修复

- 包含空 git 仓库（尚无提交）的项目不再导致应用在启动时崩溃
- 单个有问题的项目不再阻止其余工作区加载

## 0.1.55 - 2026-04-14

### 新增

- Provider 配置档——在 Paseo 配置中定义自定义 Provider，它们会与内置 Provider 一起显示。可以覆盖内置 Provider 的二进制、环境变量或模型，也可以创建全新的 Provider。参见[配置指南](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md)
- 支持 ACP Agent——在 Provider 配置中使用 `extends: "acp"` 即可把任何兼容 ACP 的 Agent 添加到 Paseo，无需修改代码
- 创建定时任务 Agent 时可以选择 Provider 和模型
- Opus 4.6 模型新增 Max 推理强度选项
- Cmd+,（Windows/Linux 上为 Ctrl+,）打开设置

### 改进

- Git 操作大幅加快——工作区状态、PR 检查和分支数据都使用共享的缓存快照服务，而不是在每次请求时调用 git。同时运行 20 多个工作区现在也很流畅
- 支持 Windows——daemon 和 CLI 在 Windows 上原生运行，具备正确的 shell 引号、可执行文件解析和路径处理
- iPad 和平板布局在所有屏幕尺寸下都能正确显示
- 按 Enter 时 IME 组字（中文、日文、韩文输入）不再提前提交

### 修复

- 创建 worktree 时不再短暂地把它显示为独立项目，然后才放到正确的仓库下
- worktree 创建的加载指示器在整个过程中保持可见，而不会在鼠标移开时消失
- 在同一项目的工作区之间切换时，工作区导航可以正确更新
- 在窄窗口中，桌面端工作区标题栏的对齐和模型选择器不再溢出
- 加载指示器在浅色模式下可见

## 0.1.54 - 2026-04-12

### 新增

- Agent 消息中的行内图片预览——Agent 生成的截图和图片直接在对话中渲染，而不是显示为原始的 markdown 链接

### 改进

- 默认不再向 Agent 注入 Paseo 工具——需要 Agent 之间的编排时可在 Settings 中选择开启
- Agent 的 Provider 和模式现在在服务端解析，因此 `paseo run` 等 CLI 命令无需在客户端查找即可使用一致的默认值

### 修复

- Shift+Enter 现在会在 Agent 终端输入中正确插入换行，而不是提交
- Windows：创建 Claude Agent 时 MCP 配置不再被破坏
- 没有远程跟踪分支的分支不再在计算领先/落后数时出错

## 0.1.53 - 2026-04-12

### 新增

- Agent 自动获得 Paseo 工具——每个新 Agent 都能通过 MCP 访问终端、定时任务、worktree 和其他 Agent。可在 Settings 的“Inject Paseo tools”中关闭
- Git pull——直接从工作区标题栏拉取远程更改。当你的分支落后于 origin 时会提升为主要操作
- 子 Agent 通知——子 Agent 完成、出错或需要权限审批时会自动通知父 Agent
- 重新加载 Agent——`paseo agent reload` 可以从 CLI 重启 Agent 的底层进程
- 在桌面端用鼠标中键关闭标签页
- 循环切换主题的键盘快捷键

### 改进

- 不可用的 git 操作现在会在提示中说明原因，而不是静默变灰
- 移动端的流式 markdown 渲染明显加快
- 侧边栏、分支切换器和 Agent 面板不再进行不必要的重新渲染——在大型工作区上效果明显
- Agent 时间线中的 Paseo 工具调用显示 Paseo logo 和易读的名称
- 中继和配对 URL 会从 daemon 日志中去除

### 修复

- 已关闭的 Agent 标签页在重新连接后不再重新出现
- 桌面通知徽标计数在所有工作区之间保持一致
- 在主机之间切换时主机切换器的状态可以正确同步

## 0.1.52 - 2026-04-10

### 新增

- 主题选择器——从六种主题中选择，包括 Midnight、Claude 和 Ghostty 深色变体
- 切换分支——直接从工作区标题栏切换 git 分支，未提交的更改会自动 stash 并恢复
- 自动下载更新——桌面更新会在后台静默下载，你准备好时即可安装

### 修复

- 调整窗口大小或旋转平板时布局现在能正确响应——之前应用可能在大屏幕上卡在移动端布局
- 在大量输出期间，终端不再因快照频繁抖动而导致内存暴涨
- 在终端中输入可以可靠地工作——特殊按键、Ctrl 组合键和粘贴都由终端模拟器原生处理
- 初始化中的 Agent 不再像在运行一样显示加载指示器
- 即使会话持久化不可用，也可以重新连接到正在运行的 Agent
- 桌面端的错误屏幕现在可以滚动
- 打开模型选择器时模型列表会在后台刷新
- 草稿 Agent 的功能偏好（如思考模式）会跨会话记住

## 0.1.51 - 2026-04-09

### 新增

- OpenCode 支持图片附件——在 OpenCode Agent 的提示词中附加截图和图片
- WebStorm——加入“Open in editor”列表，与 Cursor、VS Code 和 Zed 并列
- 发送行为设置——选择在 Agent 运行时按 Enter 是立即中断，还是把你的消息排入队列

### 修复

- 模型选择器在 iPad 上不再崩溃
- 配对现在使用正确的主机名，修复了某些网络环境下的连接失败
- OpenCode Agent 显示正确的终止状态，并能可靠地刷新模型
- 现在可以正确地向刚完成一个回合的 Agent 发送后续消息
- Pi Agent 的命令现在可以正确加载
- 内部调试输出不再出现在 Claude Agent 的时间线中
- 简化了二维码扫描屏幕的视觉效果

## 0.1.50 - 2026-04-07

### 新增

- 上下文窗口用量表——查看 Agent 已使用了多少上下文窗口，并在 70% 和 90% 处有颜色阈值。适用于 Claude Code、Codex 和 OpenCode
- 在编辑器中打开——从任意工作区直接跳转到 Cursor、VS Code、Zed 或文件管理器。Paseo 会记住你的选择
- 并排 diff——在统一视图和分栏 diff 视图之间切换，并可选择是否显示空白字符
- 语音消息——使用语音模式时，Agent 的语音现在作为普通消息出现在对话中，而不是原始工具输出
- 计划操作——计划卡片现在显示 Agent 支持的操作（例如“Implement”“Deny”），而不是通用的接受/拒绝按钮
- 后台 git fetch——Changes 窗格中的领先/落后计数会自动保持最新

### 改进

- 连接时工作区立即加载，无需等待完整同步
- 切换标签页时，文件浏览器和 diff 窗格会记住哪些文件夹已展开
- 关闭工作区标签页现在立即生效
- Settings 为 Provider 显示 Refresh 按钮，并行内显示错误详情
- 重新加载 Agent 的按钮移到远离关闭按钮的位置，以防误触

### 修复

- 在长时间的会话中，语音模式不再逐渐误检测到语音
- 计划卡片上文字重叠错乱
- 使用 git worktree 时，Changes 窗格可能显示过时的 diff
- 快速重启 Agent 可能导致会话崩溃
- 在 autopilot 模式下 Copilot 不再因权限提示而暂停
- 连接和配对对话框现在在平板上正确显示
- Agent 的编排错误现在会显示出来，而不是静默丢失
- 重新连接时 diff 统计不再归零

## 0.1.49 - 2026-04-07

### 修复

- 模型和 Provider 现在在首次连接时可靠地加载，无需手动刷新
- 模型选择器只显示 Agent 自身 Provider 的模型，而不是服务器上所有 Provider 的模型
- 无论先打开哪个屏幕，模型列表都保持一致

## 0.1.48 - 2026-04-05

### 新增

- Provider 诊断——在 Settings 中点击某个 Provider，即可一目了然地查看二进制路径、版本、模型数量和状态。有助于排查某种 Agent 类型为何不可用
- Provider 快照系统——daemon 现在会把实时的 Provider 可用性和模型列表推送给应用，取代旧的轮询方式。Provider 上线或下线时，模型和模式会实时更新
- Codex 问题处理——Codex Agent 现在可以在会话中途向用户提问（例如“哪个文件？”）并行内接收回答，与 Claude Code 的问题流程一致
- 重新加载标签页操作——右键点击工作区标签页即可重新加载其 Agent 列表，无需重启应用

### 改进

- 重新设计了模型选择器——按 Provider 分组并带有状态徽标、搜索，以及移动端更好的触控目标
- Enter 键现在可以提交问题卡片的回答并确认语音输入，符合预期的键盘流程
- 移除了在每次状态变化时都会弹出的嘈杂的 Agent 生命周期提示

### 修复

- 桌面应用现在会在启动时解析用户完整的登录 shell 环境，修复了从 Finder 或 Dock 启动 Paseo 时找不到 `codex`、`node`、`bun` 和 `direnv` 等工具的问题。由 Paseo 创建的终端现在继承与普通终端会话相同的 PATH 和环境变量。做法借鉴自 VS Code 久经考验的 shell 环境解析
- 运行中的 Agent 屏幕上的输入框现在可以正确获得键盘焦点
- 移动端模型选择器的对齐和尺寸

## 0.1.47 - 2026-04-05

### 修复

- Electron 中的语音 TTS——sherpa 现在请求复制的缓冲区，语音 MCP 桥接会设置 `ELECTRON_RUN_AS_NODE`，避免出现“external buffers not allowed”崩溃
- 桌面端的二维码配对——CLI JSON 输出解析现在能容忍 stdout 中的 Node 弃用警告
- STT 片段竞态——在异步转写调用之前对片段 ID 和音频缓冲区做快照，因此快速提交不再交错
- 移除了按主机的“Add connection”按钮——它把新连接限定在单个服务器上，阻碍了多主机设置

## 0.1.46 - 2026-04-04

### 修复

- 打包构建中的语音激活——Silero VAD 模型现在会从 Electron asar 归档中复制出来，以便原生代码读取
- 探测客户端的 hello 中会发送应用版本，因此 daemon 的版本门控不再在重新连接的会话中隐藏 Pi/Copilot
- `worktreeRoot` 架构改为向后兼容，适配不发送该字段的旧客户端和 daemon
- 在 CLI 和桌面 daemon 入口中屏蔽了 Punycode 弃用警告（DEP0040）

## 0.1.45 - 2026-04-04

### 新增

- Pi (pi.dev) Agent Provider——把 Pi 作为新的 Agent 类型连接，支持思考级别和工具调用
- 在修复 ACP 兼容性后重新启用了 Copilot Agent Provider
- `paseo .` 和 `paseo <path>` 会用指定的项目打开桌面应用，类似于 `code .`
- Provider 声明的功能系统——Provider 可以暴露动态的开关和选项，应用会自动渲染它们。首个使用者：Codex fast 模式
- Codex 计划模式——以仅计划模式启动 Agent，并通过专用的计划卡片界面在执行前审查拟议的更改
- OpenCode 自定义 Agent 和斜杠命令——opencode.json 中用户定义的 Agent 现在会出现在模式选择器中，斜杠命令接受可选参数
- 桌面端 Integrations 设置——直接在应用中安装 Paseo CLI 和编排技能，无需动用终端
- 桌面设置中的 daemon 状态对话框，用于快速检查运行状况
- 版本不匹配时自动重启 daemon——桌面应用会检测到运行中的 daemon 已过时并自动重启它
- 移动端欢迎屏幕上的设置提示和 paseo.sh 链接，让新的 App Store 用户知道下一步该做什么

### 改进

- 桌面端启动更快——已有的 daemon 连接会与引导过程竞速，让应用更早可用
- 重新排列了设置分区，分组更合理（集成和 daemon 放在一起）
- 侧边栏的项目和工作区现在会跨会话保留，并提供移除项目的上下文菜单

### 修复

- 切换 iOS 主题时侧边栏崩溃（Unistyles/Reanimated 交互问题）
- CircularBuffer 中的外部缓冲区模式导致的 Silero VAD 崩溃
- 批量关闭现在会正确归档已存储的 Agent，而不会留下孤儿
- 关闭标签页时，已固定的已归档 Agent 不再被清理
- 执行斜杠命令期间 OpenCode 事件流饥饿
- 多个 git worktree 共享同一根目录时出现重复的工作区
- 对于登录 shell 设置了不同 PATH 的桌面用户，`gh` 可执行文件的解析
- Agent 创建超时增加到 60 秒，以应对首次启动较慢的情况
- 前向兼容的 Provider 处理，旧版应用客户端遇到新的 Provider 类型不会出错
- Web 滚动条 hook 中输入事件监听器的竞态
- 打开项目屏幕的内容现在垂直居中
- 网站下载页面在运行时获取发布版本并校验资源，修复了过时的链接

## 0.1.44 - 2026-04-03

### 修复

- 桌面应用现在会在自动更新重启之前干净地停止 daemon
- 从 Agent 注册表中停用了 claude-acp 和 copilot Provider
- 键盘焦点作用域解析现在会检查多个候选，以获得更广泛的兼容性
- OpenCode 中断现在与工具调用流程一样达到正确的终止状态
- 针对 shell 注入、符号链接逃逸和配对端点的安全加固

## 0.1.43 - 2026-04-02

### 新增

- 通过 ACP 基础 Provider 支持 Copilot Agent——把 GitHub Copilot 作为新的 Agent 类型连接
- 可搜索的模型收藏——快速找到并固定常用的模型
- OpenCode Agent 支持斜杠命令

### 改进

- 打磨了模型选择器的体验，移动端底部面板的表现更好
- 工作区状态现在用琥珀色提醒样式表示“需要输入”状态
- 消息输入框使用带主题的滚动条，样式保持一致

### 修复

- 在 Windows 和 Linux 上，终端中的 Ctrl+C/V 复制粘贴现在可以正常工作
- 在 Windows 上，带空格的 shell 参数现在会被正确加引号
- 现在可以正确报告支持 1M 上下文的 Claude 模型

## 0.1.42 - 2026-04-01

### 修复

- 修复了 Claude Code 安装在带空格的路径（例如 `C:\Program Files\...`）时在 Windows 上无法启动的问题

## 0.1.41 - 2026-04-01

### 修复

- 修复了 Windows 上创建 Agent 的问题——所有 Provider（Claude、Codex、OpenCode）现在都使用 shell 模式，因此 npm 包装脚本和 `.cmd` 包装可以正确解析
- 修复了 Windows 上创建终端时默认使用 Unix shell 而不是 `cmd.exe` 的问题
- 修复了整个应用的路径处理，以支持 Windows 驱动器盘符路径（`C:\...`）和 UNC 路径（`\\...`）
- 修复了 Windows 上的可执行文件解析，使其能配合 `nvm4w` 等 Node 版本管理器使用
- 通过把原生窗口背景色设置为与主题一致，消除了深色模式下调整窗口大小时的白色闪烁
- 修复了标题栏拖动区域——用 VS Code 久经验证的静态 CSS `app-region: drag` 模式取代了脆弱的指针事件做法
- 修复了整个桌面应用中复制/粘贴的上下文菜单
- 修复了快捷键重新绑定界面，使其显示按住的修饰键并识别更多按键（Tab、Delete、Home、End、Page Up/Down、Insert、F1–F12）
- 移除了活动时间线输出的 40 项上限，长时间的 Agent 会话可以显示完整的历史

### 改进

- 改进了浅色模式的主题，提供专用的工作区背景、滚动条滑块颜色和更浅的阴影
- Windows/Linux 上的窗口控件覆盖层高度从 48px 降到 29px，标题栏更紧凑

## 0.1.40 - 2026-04-01

### 新增

- 现在可以批量关闭工作区标签页

### 改进

- Provider 模型列表现在按服务器和 Provider 缓存，减少了界面中多余的模型查找

### 修复

- OpenCode 的推理内容不再以重复的助手文本出现
- Codex 二进制缺失或启动失败时 daemon 不再崩溃
- 归档后，归档标签页现在会正确地协调 Agent 的可见性
- 在 Linux 上，工作区中的文件 diff 跟踪现在可以正常工作
- iPad 布局在桌面模式下可以正确渲染
- macOS 自动更新现在能正确提供 arm64 和 x64 两种二进制——之前最后构建完成的架构会覆盖另一个架构的更新清单

## 0.1.39 - 2026-03-30

### 新增

- **从 CLI 管理终端**——新的 `paseo terminal` 命令组让你无需离开终端即可列出、创建工作区终端并与之交互
- **资源管理器中的 Material 文件图标**——文件浏览器树现在显示特定语言的图标（TypeScript、JSON、Markdown 等），让你一眼认出文件

### 修复

- 修复了多余的溢出裁剪导致的 iOS 侧边栏滚动闪烁
- 把窗口控件的内边距集中到共享的 hook 中，消除了不同平台之间的布局不一致

## 0.1.38 - 2026-03-30

### 修复

- 修复了 daemon 启动竞态：由于 PID 文件在服务器就绪之前就公布了监听地址，应用在首次启动时可能连接超时
- 修复了 daemon 日志轮转丢失启动跟踪的问题——trace 级别的 WebSocket 日志不再包含完整的消息负载

## 0.1.37 - 2026-03-29

### 新增

- Windows 和 Linux 上的自定义窗口控件——原生标题栏被替换为与应用设计一致的覆盖层控件
- 使用 electron-log 的桌面端文件日志，便于调试 daemon 和应用问题

### 修复

- 修复了 Windows 上 PATH 传递失效和 Claude 二进制解析的问题
- 语音输入出错时现在会显示可见的提示，而不是静默失败

## 0.1.36 - 2026-03-27

### 修复

- 修复了整个代码库中 Windows 驱动器盘符路径的处理
- 修复了过时的 Nix 哈希，并自动检测 lockfile 的变更

### 新增

- 新增了指标收集和终端性能测试

## 0.1.35 - 2026-03-26

### 改进

- 应用启动更快：立即跳转到欢迎屏幕，并行内显示主机连接状态
- Codex 删除文件现在在 diff 中正确显示为被删除的行
- OpenCode 的问题现在会在权限界面中显示

### 修复

- 修复了转为空闲后排队提示词的派发
- 在 chat 脚本中用可移植的 `while-read` 循环取代了仅限 bash 的 `mapfile`

### 新增

- 新增了对 Nix 和 NixOS 安装的支持

## 0.1.34 - 2026-03-25

### 新增

- 新增 `paseo archive`，作为 `paseo agent archive` 的顶层别名
- 为 Claude 和 Codex Agent 新增 `PASEO_AGENT_ID` 环境变量
- 新增重新设计的命令自动补全，带有详情卡片和下拉样式
- 把 Android 下载入口链接到 Google Play 商店

### 改进

- 自主回合在被中断时现在会妥善完成，而不是被取消
- 思考/模型选择现在总是解析为一个真实的选项，而不是显示通用的 Default 选项
- 恢复了按 Provider 的表单偏好，并移除了 Auto 模型回退
- 改进了 Codex 活动日志，工具调用摘要更清晰
- 减少了 Agent 面板和输入区域中不必要的重新渲染，交互更流畅
- 提高了聊天记录的可读性

### 修复

- 修复了 `paseo send --no-wait` 不生效的问题
- 修复了中断后过时的中止结果污染替换回合的问题
- 修复了 Claude 中断处理和自主唤醒的可靠性
- 修复了嵌套 Claude Code 会话的检测和 Provider 可用性检查
- 修复了跨面板的 Agent 输入焦点作用域
- 修复了订阅时终端快照的顺序
- 修复了 `chat read --since`，使其接受消息 ID
- 修复了键盘窗格焦点与当前面板的同步
- 修复了 Web 上的助手文本选择
- 修复了已归档 Agent 的通知仍出现在聊天室中的问题
- 修复了消息 Composer 中附加图片按钮的交互
- 从 Electron 桌面构建中剔除了其他平台的原生二进制

## 0.1.33 - 2026-03-23

### 修复

- 修复了 macOS 上桌面应用关闭后无法重新打开的问题——daemon 和 Agent 进程以主应用实例的身份注册到 Launch Services，阻止了后续启动
- 修复了打包的桌面应用中语音输入无法使用的问题——hardened runtime 配置中缺少麦克风权限
- 修复了关闭 Agent 时 Claude Code 子进程泄漏的问题——SDK 查询流没有被正确关闭
- 通知测试按钮现在会显示错误，而不是静默失败

## 0.1.32 - 2026-03-23

### 新增

- 支持组合键的完全可重新绑定的键盘快捷键——所有快捷键现在都是声明式的，并正确区分 Cmd（Mac）和 Ctrl（Windows/Linux）
- 把桌面应用从 Tauri 迁移到 Electron，支持 macOS 公证、代码签名和 Linux Wayland
- 为文件预览新增行号和自动换行开关
- 新增已归档 Agent 提示，带有取消归档按钮，可以直接在聊天视图中恢复 Agent
- 在侧边栏中新增工作区类型标识（例如 worktree 与独立工作区）
- 把 diff 语法高亮扩展到更多语言
- 为项目和 Agent 状态新增状态栏提示

### 改进

- 把移动端标签页切换器重新设计为紧凑的标题行，可快速创建新 Agent 和终端
- 简化了工作区创建——worktree 现在通过一个操作行内创建，而不是多步流程
- 重新连接时 Agent 历史从磁盘流式加载，因此你会立即看到过去的消息，而不是空白屏幕
- 自动清理过时的工作区：已删除的 worktree 目录和完全归档的工作区会被自动清理
- 归档工作区后，应用现在会跳转到下一个可用的工作区，而不是让你停留在失效的屏幕上
- 重新打开已归档的 Agent 标签页现在会保持打开，而不是折叠回已归档状态
- 减少了工作区屏幕、侧边栏和 Agent 列表中不必要的重新渲染，滚动和交互更流畅
- 屏幕失去焦点时 Agent 列表不再在后台刷新，节省资源
- 桌面端按键重复在 macOS 上现在可以正常工作
- macOS 上的桌面通知更可靠
- daemon 启动不再被模型下载阻塞
- daemon 的错误消息更好——RPC 错误现在包含实际的底层细节

### 修复

- 修复了消息包含结构化内容块时，用户消息在时间线中显示为助手输出的问题
- 修复了已归档工作区的路由，导航到已归档的会话不再导致应用出错
- 修复了 Linux AppImage 在仅支持 Wayland 的桌面上无法启动的问题
- 修复了在不应应用时仍应用桌面窗口拖动坐标的问题

## 0.1.30 - 2026-03-19

### 新增

- 新增终端标签页、拆分窗格控件以及工作区布局的拖放预览
- 在主要界面中新增合并的模型选择器和 Agent 模式视觉效果
- 改进了 Open Graph 元数据，网站分享预览更丰富

### 改进

- 改进了工作区导航，更好地跟踪当前工作区，并支持键盘驱动的窗格交互
- 改进了终端滚动条行为、窗格焦点处理以及状态栏与消息输入框的间距
- 改进了项目选择器的路径显示，并整体打磨了工作区界面

### 修复

- 通过收紧 PATH 解析并在状态中显示缺失的 Provider 二进制，修复了 Agent 启动的可靠性
- 修复了工作区路由同步、拖动命中区域以及 git diff 面板标题样式的回归
- 修复了网站在移动端的水平滚动，并确保工作区音频模块在 EAS 安装期间能够构建

## 0.1.28 - 2026-03-15

### 新增

- 新增 OpenCode 的 build 和 plan 模式
- 新增 Claude Code、Codex 和 OpenCode 的网站落地页

### 改进

- 改进了 git 操作菜单，仓库操作更可靠
- 改进了移动端设置屏幕、工作区标题栏操作和欢迎屏幕的呈现
- 更新了网站首屏文案，并新增了赞助提示区域

### 修复

- 修复了助手文件链接，使其能从聊天中打开正确的工作区文件

## 0.1.27 - 2026-03-13

### 新增

- 新增语音运行时，采用新的音频引擎架构来支持语音交互
- 在 Claude 工具调用映射中新增 Grep 工具支持
- 新增直接从 Agent 聊天消息中打开工作区文件的功能
- 通过自定义原生桥接新增桌面通知

### 改进

- 改进了图片选择器、markdown 渲染和界面交互
- 使用 shell-env 改进了 shell 环境检测

### 修复

- 修复了特定平台的 markdown 链接渲染
- 修复了 Linux AppImage 的 CLI 资源路径
- 修复了 Codex 替换流被过时的回合通知终止的问题

## 0.1.26 - 2026-03-12

### 新增

- 新增桌面端单实例行为、Android APK 下载入口，并刷新了启动屏幕样式
- 在服务端内置 Codex 和 OpenCode 二进制，安装不再依赖全局安装
- 新增 Windows 支持，改进了跨平台的 shell 执行

### 改进

- 改进了 Windows 上的桌面运行时行为：隐藏控制台窗口，并把应用数据默认放在 `~/.paseo`
- 在网站导航中新增了 Discord 链接

### 修复

- 修复了从托管运行时启动桌面端 Claude Agent 的问题，并在重启时正确轮转日志
- 修复了主页路由，使其在适当时隐藏浏览器界面
- 通过更新 `exclusionList` 的导入修复了 Expo Metro 兼容性
- 修复了嘈杂的 shell 输出干扰可执行文件查找的问题
- 通过去除扩展长度路径前缀修复了 Windows 资源路径的处理

## 0.1.25 - 2026-03-11

### 修复

- 修复了在全新安装的 macOS 上桌面应用无法启动内置 daemon 的问题。DMG 未经公证，并且代码签名去除了内置 Node 运行时的权限，导致 Gatekeeper 阻止其执行
- 通过恢复 AppImage 打包格式并去除 onnxruntime 的 CUDA 依赖，修复了 Linux AppImage 构建

## 0.1.24 - 2026-03-10

### 改进

- 改进了命令中心的键盘导航和新建标签页快捷键
- 简化了桌面端发布流水线，构建更快、更可靠

## 0.1.21 - 2026-03-10

### 改进

- 通过修复 GitHub Actions 发布期间 Windows 托管运行时的构建路径，提高了桌面端发布的可靠性

### 修复

- 修复了 Windows 运行器上仅限 Unix 的服务端构建脚本导致的桌面端发布 CI 失败
- 修复了服务端 CI，使其在运行测试之前构建中继依赖，在干净的运行器上恢复了中继 E2EE 测试覆盖
- 修复了一个依赖本地安装 Claude CLI 的 Claude 重新设计测试

## 0.1.20 - 2026-03-10

### 新增

- 新增工作区侧边栏的 git 操作，带有快速 diff 统计和归档控件
- 为桌面端安装刷新了网站下载页和主页呈现

### 改进

- 桌面端发布打包现在会在 CI 期间重新构建并校验内置的托管运行时，提高了 macOS 用户安装程序的可靠性
- 改进了桌面端和 Web 的流式渲染、设置细节，以及与 React 19.1.4 的兼容性

### 修复

- 修复了 Claude 中断/重启的回归，并加强了桌面端发布中托管 daemon 的冒烟测试覆盖

## 0.1.19 - 2026-03-09

### 新增

- 新增 GitHub 草稿发布流程，维护者可以在发布最终版本之前上传并审查桌面端和 Android 发布资源

## 0.1.18 - 2026-03-06

### 新增

- 新增桌面端 `Mod+W` 快捷键，用于关闭当前标签页

### 改进

- 新建和新选中的终端现在会自动获得焦点，你可以立即输入
- 新创建的工作区和项目在侧边栏中保持更稳定的顺序
- 改进了 GitHub 远程仓库的项目命名，并把项目图标的查找扩展到 Phoenix 的 `priv/static` 资源
- 更新了网站的桌面端下载链接，改用 macOS 通用 DMG

### 修复

- 恢复了 Claude 运行时自动生成 Agent 元数据

## 0.1.17 - 2026-03-06

### 新增

- 新的以工作区为先的导航模型，提供工作区标签页、文件标签页和可排序的标签页组
- 工作区和标签页导航的键盘快捷键，侧边栏中显示快捷键徽标
- 工作区级别的归档操作，改进了 worktree 归档流程并支持上下文菜单
- 聊天中的任务通知以合成的工具调用事件渲染，状态跟踪更清晰

### 改进

- 桌面构建现在以 macOS 通用二进制（Apple Silicon + Intel）发布
- 在刷新和深层链接之间，工作区路由和标签页标识的处理更可靠
- 侧边栏的拖放行为更好，提供明确的拖动手柄和嵌套列表交互
- 终端/文件渲染更流畅，并通过 WebGL 提升了终端性能
- 更好地显示 Provider 错误，并更新了 Claude 模型/运行时的处理

### 修复

- 修复了非规范的标签页路由导致的孤儿工作区运行
- 修复了移动端终端标签页重新挂载/路由恢复的问题
- 修复了 Agent 元数据标题/分支更新的可靠性
- 修复了应用中流/时间线顺序和光标同步的问题
- 修复了聊天/工具流视图中边缘滚轮滚动方向相反的问题

## 0.1.16 - 2026-02-22

### 新增

- 直接在 Settings 中更新 Paseo 桌面应用和本地 daemon
- Settings 中的麦克风和通知权限控件
- 思考/推理模式——当 Provider 支持时，Agent 可以使用扩展思考
- 自主运行模式——让 Agent 持续工作，无需在每一步手动审批
- `paseo wait` 现在会在等待期间显示 Agent 最近活动的快照

### 改进

- 在长时间的 Agent 运行期间流式输出更流畅，界面闪烁和滚动跳动更少
- Agent 侧边栏列表渲染更快
- 归档 Agent 现在会先停止它，而不是归档一个运行到一半的会话
- 刷新时 Agent 标题不再被重置
- 中继连接更可靠

### 修复

- 修复了 Claude 后台任务导致聊天不同步的问题
- 修复了时间线中出现重复用户消息的问题
- 修复了 OpenCode SDK 更新导致的启动崩溃
- 修复了后台 Agent 活动引发的虚假“需要关注”通知

## 0.1.15 - 2026-02-19

### 新增

- 在网站上新增公开的更新日志页面，用户可以浏览发布说明

### 改进

- 把网站的入门体验重新设计为更清晰的两步流程
- 简化了网站的 GitHub 导航和更新日志标题
- 改进了应用的草稿/新 Agent 体验，工作目录占位符和空状态提示更清晰
- 在桌面端草稿屏幕上之前未处理的区域启用了拖动交互
- 在左侧边栏中隐藏了空的筛选分组

### 修复

- 通过把已归档 Agent 的路由重定向到草稿，修复了已归档 Agent 的导航
- 修复了重复的 `/rewind` 用户消息行为

## 0.1.14 - 2026-02-19

### 新增

- 新增对 Claude `/rewind` 命令的支持
- 在草稿 Agent 的 Composer 中新增斜杠命令入口
- 在聊天提示词中新增 `@` 工作区文件自动补全
- 新增把图片直接粘贴到提示词附件中的支持
- 为待发送用户消息的附件新增乐观的图片预览
- 新增桌面端/Web 共享的覆盖式滚动手柄，包括文件预览窗格

### 改进

- 改进了交付后的 worktree 流程，包括更好的已合并 PR 检测
- 选择 CWD 后立即启用资源管理器侧边栏，改进了草稿工作流
- 把 CWD 预填为主仓库，改进了新 worktree Agent 的默认值
- 改进了桌面端命令自动补全的行为，使其与组合框交互一致
- 改进了 git 同步体验：简化了同步标签，并且只在分支与 origin 分叉时显示 Sync
- 改进了桌面端的设置和权限体验
- 改进了 Web/桌面端滚动条的可见性、拖动交互、跟踪和动画时序

### 修复

- 修复了 worktree 归档/设置的生命周期问题，包括终端清理和归档时机
- 通过对 CWD 取哈希来生成不冲突的 worktree 根目录，修复了 worktree 路径冲突
- 修复了切换回 Agent 会话时的终端尺寸
- 为运行中的 shell 命令添加确认，修复了误关终端的风险
- 修复了侧边栏和 Agent 屏幕之间归档加载状态的一致性
- 修复了自动补全弹出框的稳定性和工作区建议的排序
- 修复了悬而未决的非最终片段导致的语音输入超时
- 通过使用父进程 PID 归属，修复了作为子进程启动时服务器锁的归属问题
- 修复了服务器 CWD 建议中泄漏隐藏目录的问题
- 修复了不同 Provider 之间 Agent 提醒通知负载的一致性
- 修复了 daemon 版本数据不可用时设置中 daemon 版本徽标的可见性

## 0.1.9 - 2026-02-17

### 改进

- 通过单一共享的架构校验和重试流水线统一了结构化输出的生成
- 在结构化生成的回退选择中复用了 Provider 可用性检查
- 为内部元数据和 git 文本生成新增了结构化生成的瀑布顺序：先 Claude Haiku，然后 Codex，最后 OpenCode

### 修复

- 修复了 CLI `run --output-schema`，使其使用共享的结构化输出路径，而不是临时的 JSON 解析
- 修复了 Provider 返回空 `lastMessage` 时 `run --output-schema` 失败的问题，改为从时间线的助手输出中恢复
- 修复了内部提交信息、拉取请求文本和 Agent 元数据的生成，使其遵循同一个一致的结构化流水线

## 0.1.8 - 2026-02-17

### 新增

- 为 daemon 重启新增跨平台的确认对话框流程

### 改进

- 简化了本地语音的引导和 daemon 启动锁的行为
- 更新了网站首屏文案，强调本地执行

### 修复

- 修复了应用和服务端会话处理中卡住的“运行时发送”恢复
- 修复了重新加载已有 Agent 时 Claude 会话身份的保留
- 修复了组合框选项的行为及相关交互
- 修复了桌面端文件拖放监听器的清理，避免未捕获的取消监听错误
- 修复了 Web 工具详情在滚动边缘的滚轮事件路由

## 0.1.7 - 2026-02-16

### 新增

- 改进了 Agent 工作区流程，目录建议更好
- 在网站上新增 iOS TestFlight 和 Android 应用的访问申请表单

### 改进

- 统一了开发路径和 CLI 路径的 daemon 启动行为，本地运行更可预测
- 改进了网站的应用下载和更新指引

### 修复

- 避免了桌面端组合框初次出现时在 `0,0` 位置闪烁
- 修复了 CLI 版本输出的问题
- 加固了服务端运行时对本地语音依赖的加载

## 0.1.6 - 2026-02-16

### 说明

- 此补丁版本没有明显的产品变化

## 0.1.5 - 2026-02-16

### 新增

- 新增终端重新附加支持，改进了 worktree 终端的处理
- 在应用中新增全局键盘快捷键帮助
- 新增侧边栏按主机筛选，改进了 Agent 工作流控件

### 改进

- 通过流式显示设置进度，提高了 worktree 设置的可见性
- 改进了终端流式输出的可靠性和生命周期处理
- 保留资源管理器标签页状态，导航时上下文保留得更好

## 0.1.4 - 2026-02-14

### 新增

- 在客户端新增语音能力状态报告
- 新增后台下载本地语音模型，并按运行时进行门控
- 根据服务器提供的预算新增自适应的语音输入结束时机
- 新增带宽限期的中继重新连接行为和分支建议

### 改进

- 提高了连接选择和 Agent 数据加载的可靠性
- 通过基于游标的获取改进了时间线加载
- 通过引导默认的 localhost 连接改进了首次运行体验
- 通过自动把 URL 转为链接改进了行内代码的渲染

### 修复

- 修复了 Linux 检出 diff 的监视行为，避免递归监视
- 修复了过时的中继客户端计时器行为
- 修复了折叠时不必要的 git diff 标题自动滚动

## 0.1.3 - 2026-02-12

### 新增

- 新增 CLI 引导命令
- 新增 CLI `--output-schema` 支持，用于结构化的 Agent 输出
- 新增 CLI 对 Agent 元数据中名称和标签的更新支持
- 新增 Provider 可用性检测，并规范化旧的默认模型 ID

### 改进

- 改进了文件浏览器的刷新反馈和未解析检出的回退处理
- 通过语音开始的宽限期改进了语音中断的处理
- 改进了 CLI 默认值，默认列出所有未归档的 Agent
- 改进了网站体验，安装引导更清晰，并可访问隐私政策

### 修复

- 修复了开发运行器入口的问题和 sherpa TTS 的初始化行为

## 0.1.2 - 2026-02-11

### 说明

- 此补丁版本没有明显的产品变化

## 0.1.1 - 2026-02-11

### 新增

- 首个 `0.1.x` 发布系列
