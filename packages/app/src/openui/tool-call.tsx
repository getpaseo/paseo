/**
 * `render_ui` 这次工具调用的专属渲染。
 *
 * 引擎侧（packages/extensions-pi/extensions/render-ui.ts）校验通过才返回成功，
 * lang 原文在返回值里；paseo 的 pi provider 把工具参数摊在 `detail.input` 上，
 * 所以这里从 input 取，后端不需要新增字段。
 *
 * 工具失败时（DSL 写错被拒）显示工具原样的报错 —— 那里面有逐条语法问题，
 * 比一句「渲染失败」有用得多。
 */

import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { OpenUiSurface } from "./surface";

interface RenderUiInput {
  lang?: unknown;
  title?: unknown;
}

export interface OpenUiToolCallProps {
  input: unknown;
  error?: unknown;
  /** 工具还在跑：界面边生成边渲染。 */
  streaming?: boolean;
}

function readLang(input: unknown): { lang: string; title?: string } | null {
  if (!input || typeof input !== "object") {
    return null;
  }
  const candidate = input as RenderUiInput;
  if (typeof candidate.lang !== "string" || candidate.lang.trim().length === 0) {
    return null;
  }
  return {
    lang: candidate.lang,
    title: typeof candidate.title === "string" ? candidate.title : undefined,
  };
}

function readErrorMessage(error: unknown): string | null {
  if (!error) {
    return null;
  }
  if (typeof error === "string") {
    return error.trim() ? error : null;
  }
  if (typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

export function OpenUiToolCall({ input, error, streaming = false }: OpenUiToolCallProps) {
  const parsed = readLang(input);
  const errorText = readErrorMessage(error);

  if (errorText) {
    return (
      <View style={styles.errorCard}>
        <Text style={styles.errorTitle}>界面没有渲染</Text>
        <Text selectable style={styles.errorText}>
          {errorText}
        </Text>
        {parsed ? (
          <Text selectable style={styles.errorCode}>
            {parsed.lang}
          </Text>
        ) : null}
      </View>
    );
  }

  if (!parsed) {
    // 参数形状不认识（例如中途取消、参数还没落盘）：说一句，不要装作渲染成功。
    return <Text style={styles.empty}>没有拿到界面内容</Text>;
  }

  return <OpenUiSurface lang={parsed.lang} title={parsed.title} streaming={streaming} />;
}

const styles = StyleSheet.create((theme) => ({
  errorCard: {
    borderWidth: 1,
    borderColor: theme.colors.statusDanger,
    borderRadius: 10,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  errorTitle: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm, fontWeight: "600" },
  errorText: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  errorCode: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.code,
    fontFamily: "monospace",
  },
  empty: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
