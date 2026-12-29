---
title: "Paseo 的第一年，以及接下来要做的事"
description: "回顾 Paseo 开源的第一年，以及我打算在 2027 年专注的方向。"
date: "2026-12-29"
draft: "false"
---

我从 2025 年 9 月开始做 Paseo。那时候它只是我给自己写的一个手机应用，方便出门散步时和自己的 Agent 对话。我没想过要做桌面端，没想过要做什么 "ADE"，也没打算把它发出来给别人用。

到了新年左右，看到市面上大多数同类应用要么闭源，要么不够灵活，我觉得这东西值得分享出来，就把它开源了。

如今 Paseo 已经有了超过 29,000 个 GitHub Star、超过 360 位贡献者，以及 1,200 多个社区插件。托管中继上同时在线的 daemon 有 ~38,000 个，移动端在 Android 和 iOS 上合计有 ~35,000 月活用户。GitHub Release 下载量达到 ~200 万次，`@getpaseo/cli` 在 npm 上的下载量也超过了 700,000 次。

这一年过得挺不可思议的。Paseo 身边慢慢长出了一个很大的社区，多亏了赞助商的支持，我现在可以全职做这个项目。

我想趁这个机会，多聊聊我眼中 Paseo 在 2027 年的方向。

## 保持核心精简

如果你一直关注 Paseo 的开发，大概知道我对往核心里加新功能相当谨慎（有时候甚至有点固执），哪怕是那些看起来顺理成章的功能。

现在的 bot 就是一个好例子。好像每个人都在做自己的某种版本，也经常有人问 Paseo 什么时候内置。

我并不讨厌这种模式。事实上，我自己也在用几个自定义插件搭了一套“土法 bot”，目前我大部分开发工作都是靠它完成的。

但我始终相信，更长期的押注是把基础能力做扎实，然后让大家在上面自由构建。

昨天大家想要带 diff 侧栏的聊天界面，今天想要能编排 Agent 的 bot，明天又会想要别的东西。

我觉得任何人都可以花一个周末给自己 vibe-code 一个类似 Paseo 的东西，有些人也确实该这么做。但真正费工夫的是那些枯燥的底层活：远程连接、端到端加密、覆盖各种平台和屏幕尺寸的客户端、多 harness 支持，以及在模型和 harness 不断变化时把这一切维持稳定。

**我希望这些基础足够扎实、足够可组合，让你在 Paseo 上写个插件，比自己 vibe-code 一个应用或维护一个 fork 更省事。**

自从 Paseo 推出插件系统以来，[插件市场](https://paseo.sh/plugins)已经上架了 1,200 多个插件，还有更多是团队在内部自己写的私有插件。如果你今天就想用 bot，市场里已经有好几个安装量破千的 bot 插件了。大家还做出了自定义侧栏、审查队列、provider、主题和各种公司内部工具——而且这些都可以直接在 Paseo 里和 Agent 对话完成。

接下来我会继续加码插件生态，这样不管未来大家沉淀出什么工作流，都可以直接建在 Paseo 上，同时跑在桌面端、Web 和移动端，而不用把核心撑臃肿。

## 走向原生

不，我暂时还没打算用 Rust 重写（至少目前没有）。

但明年的一大重点是让 Paseo 明显更快、更轻——无论是客户端还是 daemon，尤其是在你同时跑接近一百个 Agent 的时候。

Paseo 是一个 React Native 应用，原生移动端和桌面端其实是同一套代码编译到不同目标平台。这有时候是天赐的便利，有时候也挺让人头疼！但它的一个好处在于 Paseo 没有被 Web 技术绑死。[Electron 当初是个方便的捷径](/blog/i-was-wrong-about-electron)；如果 React Native 当时在 macOS、Linux 和 Windows 上有成熟好用的跨平台方案，我本来会直接选那条路。

借助现在的模型，在继续推进产品路线的同时替换底层引擎，变得现实多了。

我已经开始实验**原生的 GPUI + V8 客户端**，你现在就可以在 [GitHub Releases 页面](https://github.com/getpaseo/paseo/releases)的 nightly 里下载到 macOS 和 Linux 构建。它更轻、启动快得多、内存占用也更低（这个先当个“信我兄弟”的跑分听听，过阵子公布真实数据）。

只要你的插件没有用到 DOM API，就可以原封不动直接运行。

移动端最近也得到了不少打磨：完善了 iPhone Duo 适配，加上原生 iOS 玻璃质感的细节打磨，跟两个月前的 Paseo 相比几乎认不出来了。

daemon 这边，接下来会有基于 [Bun AOT](https://bun.com/docs/compiler/aot) 编译的版本。用下来体验相当惊喜，daemon 的性能大幅提升，内存占用也降了不少。

## 把 daemon 当作基础设施

Paseo 其实从来没有专门做过什么“远程控制”功能。远程能开箱即用，是因为它从第一天起就是客户端和服务端分离的架构，并且自带 CLI、用于编排的 MCP 和 SDK。UI 里能做到的事情，几乎都能通过 CLI 和 SDK 完成。

我常说，daemon 会比客户端活得更久。你可以直接用 Paseo daemon 驱动一个软件工厂，或者自己写客户端，一辈子都不用打开官方桌面端或移动端应用。

社区已经给 daemon 做了各种各样的客户端：[终端 UI](https://github.com/emielvangoor/paseo-tui)、独立的 [Apple Watch 应用](https://github.com/DeppWang/paseo-watch)、[Stream Deck](https://x.com/tqbf/status/2133773070825668732) 控制器、[Neovim](https://github.com/milindmadhukar/paseo.nvim) 插件、[桌面硬件小屏](https://github.com/gtoxlili/farol)，还有好几个原生的 [Rust](https://github.com/chicagobuss/crusteo) 和 [Swift](https://github.com/gavinguo521/paseo-native) 客户端。

daemon 本身也很灵活，不少公司把它装进自己的内部开发环境里（devcontainers、Kubernetes、云端 VM），我希望把这件事做得再轻松一点。

我想让自托管用户和团队对如何运行 Paseo 有完全的掌控：可以通过编程方式配置插件、账号和工作流，让 daemon 真正像基础设施一样运作，而不只是用来跟 Agent 聊天的应用服务器。

## 多人协作

很多人会在团队里一起用 Paseo，常见的方式是在云端机器上共用一个 daemon。连接能力早就有了，缺的是一个靠谱的方式来和别人共享 Agent。

刚刚发布的 [Paseo 0.23](https://github.com/getpaseo/paseo/releases/tag/v0.23.0) 带上了第一块实验性拼图：本地、仅限邀请的访问控制，每台设备独立密钥（不需要云端账号），基础权限管理，以及消息归属标记，这样几个人一起和 Agent 对话时能看清哪句话是谁发的。

接下来很快还会有更多东西上线，包括在线状态、更细粒度的权限，以及桌面端和移动端上更顺手的团队协作体验。

如果你只是自己一个人用 Paseo，这些东西完全不会挡你的路。

## 安全与隔离

如果 Agent 或终端依然以宿主机的操作系统用户身份运行，光靠访问控制和权限能做到的终究有限。不管你是和队友共用一台机器，还是在自己笔记本上放手让 Agent 跑，真正的边界都必须落在进程和文件系统层。

明年我会在整个 daemon 上投入更多精力做安全与隔离。这意味着收紧核心边界，支持像 bubblewrap 这样的操作系统级沙箱，让每个用户或工作区都可以用自己的凭据和环境运行，看不到宿主机文件或 daemon 密钥；在需要更强隔离的场景下，还会加上容器和 VM 运行时。

插件里也已经提供了自定义认证（比如 SSO）和命令包装的钩子，团队可以直接接入自己的安全和沙箱规则，不需要和 Paseo 较劲。

## Paseo ~~Hub~~ Cloud

Paseo Hub 最早是一个独立服务，用来连接各个 daemon，并从 Slack、Discord、GitHub 和定时任务触发 Agent，后来还计划加上访问控制和托管 daemon。我当初把它分开，是想让 Paseo 本身保持本地优先、私密，并且能够完全离线地跑在你自己的基础设施上。

自己拿 Hub 跑了一段时间我的软件工厂，又观察了团队平时怎么用它之后，我意识到：凡是不真正需要云端的功能，本来就不该要求你再部署一套独立服务。工作流和访问控制就应该直接待在你自己的 Paseo daemon 里，这样你在单个 daemon 上就能自托管一套团队环境或完整的软件工厂，自主可控、零遥测，不需要再额外部署别的东西。

和 Paseo 的其他大功能一样，这些都会仔细打磨：一切都保持按需开启，如果你用不到，它们就不会出现在你眼前。

这样一来，Paseo Cloud 就成了严格可选的服务，只专注于那些确实需要托管基础设施的事情：中继、隧道、云端 VM、组织级权限，以及给不想自己管服务器的团队提供的审计能力。

如果你现在是 Paseo Hub 的客户，你的服务不会受到任何中断。

## 可持续发展

我的目标依然是让 Paseo 保持独立，按我自己的节奏往前做，不受外部压力影响，也不必为了变现牺牲产品。

到目前为止，Paseo 还是只有我一个人（当然还有 Agent 和大量贡献者的帮忙）。和这个领域里大多数工具背后的资源相比，我们用一小部分资源走到了今天，我真心觉得挺自豪的。

我目前还没有组建团队的具体计划，不过 2027 年这确实是一个选项，尤其是如果我决定把 Paseo Cloud 扩展成托管基础设施的话。

来自个人和公司的赞助让我能够全职做 Paseo，我非常感激。有赞助再加上 Paseo Cloud 订阅，我有信心 Paseo 能靠自己持续运转下去，而且越来越好。

## 致谢

非常感谢所有在 [GitHub Sponsors](https://github.com/sponsors/boudra)、[Open Collective](https://opencollective.com/paseo-ai) 和 [Buy Me a Coffee](https://buymeacoffee.com/paseo) 上支持 Paseo 的个人赞助者。

也特别感谢目前支持 Paseo 的企业赞助商：

- [Hoplite](https://hoplite.sh/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor)：在云端运行大规模编程 Agent 集群。
- [Encore](https://encore.dev/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor)：让 AI Agent 在你自己的云端安全、规模化地交付到生产环境。
- [Logits](https://logits.com/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor)：为企业训练定制模型并提供优化推理。
- [my.host](https://my.host/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor)：快速、实惠的 VPS 服务器，可通过 MCP 直接给 AI Agent 使用。
- [Coreload](https://coreload.com/?utm_source=paseo&utm_medium=blog&utm_campaign=sponsor)：面向 Agent 规模的 CI runner，比 GitHub Actions 快 2 倍、便宜 14 倍。

感谢今年每一位使用 Paseo、提交 Bug 报告、开 Pull Request、写插件以及在 Discord 里帮忙解答问题的朋友。

也感谢我妻子极大的耐心 :)

期待在 2027 年继续和大家一起做出更多东西。
