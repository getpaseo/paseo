---
title: 语音
description: 配置本地优先的 ONNX 或 OpenAI 语音模型，用于 Paseo 中的听写和免手动语音模式。
nav: 语音
---

# 语音 {#voice}

Paseo 内置语音支持，既可以在 Composer 中口述输入提示词，也可以通过免手动语音模式与编程环境对话。

Paseo 的听写和语音模式采用本地优先设计。你可以完全在本地使用 ONNX 模型完成语音识别与合成，也可以按使用位置单独配置 OpenAI（或任意 OpenAI 兼容端点）。语音模式的推理与编排会直接复用主机上已安装并完成认证的任意 Agent Provider。

## 直接与 Codex 或 Oh My Pi 通话 {#call-codex-or-oh-my-pi-directly}

打开已有的 Codex 或 Oh My Pi 对话，点击输入框中的**电话**图标并允许使用麦克风。编程助手会使用自己的实时语音服务、账号和当前对话的上下文。无需开启 Paseo 的语音模式。

点击**静音**即可关闭麦克风。**结束通话**后，编程任务会继续运行。断开与主机的连接也会结束通话。重新连接后，你可以再次发起通话。

应用和主机都需要支持直接通话。请在主机上使用支持 `thread/realtime/start` WebRTC 传输的 Codex CLI 或支持 `live_connect` 的 Oh My Pi CLI，并登录已开通语音功能的账号。移动端需要使用包含 WebRTC 的应用版本。在浏览器中，请通过 HTTPS 或 localhost 访问以使用麦克风。

音频通过 WebRTC 在设备与编程助手的实时语音服务之间直接传输。Paseo 连接负责通话协商、控制消息和实时字幕。你可以通过中继连接远程 Paseo 主机，设备仍需能直接访问实时语音服务。

## 工作原理 {#how-voice-works}

- **语音输入与输出**：听写语音转文字（`features.dictation.stt`）、语音模式聆听（`features.voiceMode.stt`）以及语音模式朗读（`features.voiceMode.tts`）各自独立选择 `local` 或 `openai`。
- **本地语音运行时**：默认在 CPU 上运行的 ONNX 模型。
- **语音 LLM 编排**：一个由你配置的 Provider（`features.voiceMode.llm.provider` 或 `PASEO_VOICE_LLM_PROVIDER`）驱动的隐藏 Agent 会话，支持主机上任意有效的已配置 Provider ID。
- **语音输出工具**：Agent 也可以通过 [`speak`](/docs/reference/mcp#speak) MCP 工具朗读回复内容。

听写默认开启。语音模式默认关闭，需要在 **设置 → 主机 → 语音** 中开启，或将 `features.voiceMode.enabled` 设为 `true`。

## 本地语音 {#local-speech}

本地语音默认使用 `parakeet-tdt-0.6b-v2-int8` 作为语音转文字模型，使用 `kokoro-en-v0_19`（`speakerId: 0`）作为文字转语音模型。

已启用功能所缺失的模型会在 daemon 启动时自动下载到 `$PASEO_HOME/models/local-speech`，并且只会下载缺失的文件。打开 **设置 → 主机 → 语音** 可查看每个本地模型的大小和语言范围，也可以手动下载或删除模型。

### 本地 STT 模型与语言支持 {#local-stt-models-and-language-support}

| 模型 ID                     | 支持语言                    |
| --------------------------- | --------------------------- |
| `parakeet-tdt-0.6b-v2-int8` | 仅英语（默认）              |
| `parakeet-tdt-0.6b-v3-int8` | 25 种欧洲语言，自动检测语种 |
| `whisper-base`              | 99 种语言                   |

`language` 字段会同时传递给两种 Provider 的语音转文字会话。本地识别模型目前会自动检测说话语言，设置 `language` 不会扩展模型本身支持的语言范围。听写时留空 `features.dictation.stt.language` 即可自动检测；若省略 `features.voiceMode.stt.language`，Paseo 会优先沿用听写语言，再退回到 `en`。

`config.json` 中的默认本地配置示例：

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" }
    },
    "voiceMode": {
      "llm": { "provider": "claude", "model": "haiku" },
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v2-int8" },
      "tts": { "provider": "local", "model": "kokoro-en-v0_19", "speakerId": 0 }
    }
  },
  "providers": {
    "local": {
      "modelsDir": "~/.paseo/models/local-speech"
    }
  }
}
```

如需多语言本地听写，请选择多语言模型，例如 `parakeet-tdt-0.6b-v3-int8` 或 `whisper-base`：

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": { "provider": "local", "model": "parakeet-tdt-0.6b-v3-int8" }
    }
  }
}
```

## OpenAI 语音 {#openai-speech}

将 `provider` 设为 `openai`，并在每个需要使用的位置内联配置凭据。听写、语音模式聆听和语音模式朗读各自拥有独立的 `apiKey`、`baseUrl` 和 `model`：

```json
{
  "version": 1,
  "features": {
    "dictation": {
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "model": "gpt-transcribe"
      }
    },
    "voiceMode": {
      "enabled": true,
      "stt": {
        "provider": "openai",
        "apiKey": "sk-...",
        "baseUrl": "https://api.openai.com/v1",
        "model": "gpt-transcribe",
        "language": "en"
      },
      "tts": {
        "provider": "openai",
        "baseUrl": "https://your-server/v1",
        "model": "tts-1",
        "voice": "alloy"
      }
    }
  }
}
```

| Provider | 语音转文字字段                                                  | 文字转语音字段                        |
| -------- | --------------------------------------------------------------- | ------------------------------------- |
| `local`  | `model`、`language`                                             | `model`、`speakerId`、`speed`         |
| `openai` | `apiKey`、`baseUrl`、`model`、`language`、`confidenceThreshold` | `apiKey`、`baseUrl`、`model`、`voice` |

除 `provider` 外的字段均可选；省略 `model` 时使用 Provider 的默认模型。OpenAI 的 `model` 和 `voice` 字段接受 OpenAI 兼容服务器的自定义 ID。保存在主机上的 API 密钥在应用中为只写状态。

OpenAI 已于 2027 年 1 月 6 日停用托管的文字转语音服务（`api.openai.com` 上的 `/v1/audio/speech`）。当 `features.voiceMode.tts` 使用 `provider: "openai"` 时，Paseo 要求配置自定义的非 OpenAI `baseUrl`（直接写在站点配置中，或通过 `OPENAI_TTS_BASE_URL` / `OPENAI_BASE_URL` 设置）。未配置自定义 `baseUrl` 的旧 `config.json` 仍可正常加载，但 Paseo 会将文字转语音标记为不可用，直到你切换为 `local` 或设置 OpenAI 兼容服务器 URL。

已保存的内联 `apiKey` 或 `baseUrl` 优先于环境变量。当已保存的 `baseUrl` 指向自定义 OpenAI 兼容服务器（除 `api.openai.com` 外的任何主机）时，Paseo 仅使用该站点保存的 `apiKey`（不会回退到 `OPENAI_STT_API_KEY`、`OPENAI_TTS_API_KEY` 或 `OPENAI_API_KEY`），不发送 `OpenAI-Organization` 和 `OpenAI-Project`，并且允许不配置 API 密钥。若未保存内联 `baseUrl`，语音转文字会检查 `OPENAI_STT_BASE_URL`，文字转语音会检查 `OPENAI_TTS_BASE_URL`，两者最终都会回退到 `OPENAI_BASE_URL`；通过环境变量指定的自定义 URL 可以使用环境变量密钥，也可以无密钥运行。对于 `api.openai.com` 的语音转文字，Paseo 会读取 `OPENAI_STT_API_KEY`，最终回退到 `OPENAI_API_KEY`。

在 `api.openai.com` 上，语音转文字默认使用 `gpt-transcribe`，并会在运行时将即将下线的模型 ID（`whisper-1`、`gpt-4o-transcribe`、`gpt-4o-mini-transcribe` 及带日期的快照）升级为 `gpt-transcribe`，不会修改 `config.json`。在自定义 `baseUrl` 服务器上，Paseo 会原样保留所配置的 `model`（省略时默认为 `whisper-1`）。这些凭据仅用于 Paseo 语音流量。

旧版 `providers.openai` 配置会自动加载到缺少内联值的 OpenAI 使用位置，并在下次保存时迁移为内联结构。如果没有可接收该密钥的 OpenAI 使用位置，旧密钥会被丢弃并记录警告。

在配置的 OpenAI `baseUrl` 下，Paseo 会调用以下路径：

- 听写 STT：`/v1/audio/transcriptions`
- 语音模式 STT：`/v1/audio/transcriptions`
- 语音模式 TTS（需要自定义 OpenAI 兼容 `baseUrl`）：`/v1/audio/speech`

## 转录提示词 {#transcription-prompt}

使用 OpenAI Provider（包括兼容服务器）时，Paseo 默认不发送转录提示词。Whisper 系列模型会将 `prompt` 视作转录上下文，指令性文本可能导致转录失真或偏移识别语种。不发送提示词并不能消除静音或背景噪声中的所有幻觉。

如果希望在 OpenAI 听写时偏向项目专有词汇，请在启动 daemon 的同一个终端中导出 `PASEO_DICTATION_TRANSCRIPTION_PROMPT`。空值或仅含空白字符的值会视为未设置。本地 Provider 会忽略此变量，语音模式也从不发送提示词。

```bash
export PASEO_DICTATION_TRANSCRIPTION_PROMPT="Vocabulary: Paseo, TypeScript."
```

## 热重载与环境变量覆盖 {#live-reload-and-environment-overrides}

在 **设置 → 主机 → 语音** 中保存或运行 `paseo reload` 时，对 `features.dictation.*` 和 `features.voiceMode.*` 的更改会实时生效，除非对应路径被部署环境变量覆盖。修改 `providers.local.modelsDir` 则需要运行 `paseo daemon restart`。

`PASEO_VOICE_LLM_PROVIDER` 接受主机上任意有效的已配置 Provider ID，包括内置和自定义 Provider。完整的语音环境变量列表请参见[环境变量](/docs/reference/configuration#environment-variables)。

## 使用须知 {#operational-notes}

语音模式可以启动并控制 Agent 会话。请像对待直接输入的 Agent 指令一样谨慎对待语音提示词，尤其是在涉及工作目录或破坏性操作时。
