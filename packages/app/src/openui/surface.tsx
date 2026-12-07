/**
 * 把一段 OpenUI Lang 渲染成界面。
 *
 * 失败必须处理：模型写错 DSL、历史会话里的旧语法、组件库对不上，都不能白屏。
 * 三道防线：
 *   1. 渲染前自己解析一次，有错就不进渲染器
 *   2. 渲染阶段抛错由 error boundary 接住
 *   3. 兜底一律显示原文（lang 本身），至少可读、可复制、可回给模型改
 */

import { Component, type ReactNode, useCallback, useMemo, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { createStreamingParser, Renderer } from "@openuidev/react-lang";
import { openUiLibrary } from "./library";

/** 每次新建 parser：它有内部缓冲，跨次复用会把上一份 lang 的残留带进来。 */
function countProblems(lang: string): number {
  try {
    const parser = createStreamingParser(openUiLibrary.toJSONSchema(), "root");
    const result = parser.set(lang, true);
    return result.meta.errors.length + result.meta.unresolved.length;
  } catch {
    return 1;
  }
}

/** 兜底在 boundary 内部渲染：本仓库不允许把 JSX 当 prop 传（react-perf 规则）。 */
interface BoundaryProps {
  children: ReactNode;
  lang: string;
}

interface BoundaryState {
  message: string | null;
}

class RenderBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { message: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.message) {
      return <OpenUiFallback lang={this.props.lang} reason={this.state.message} />;
    }
    return this.props.children;
  }
}

export interface OpenUiSurfaceProps {
  lang: string;
  title?: string;
  /** 工具还在跑：此时 lang 可能只写了一半，按流式渲染，不做语法门禁。 */
  streaming?: boolean;
}

export function OpenUiSurface({ lang, title, streaming = false }: OpenUiSurfaceProps) {
  const [renderError, setRenderError] = useState<string | null>(null);
  const problems = useMemo(() => (streaming ? 0 : countProblems(lang)), [lang, streaming]);
  // 空 lang 能「成功」解析出零个节点 —— 那就是白屏，按失败处理。
  const empty = lang.trim().length === 0;
  const failed = renderError !== null || (streaming ? empty : empty || problems > 0);
  const fallback = (
    <OpenUiFallback lang={lang} reason={renderError ?? "lang 有语法错误，界面没有渲染"} />
  );
  // onError 在正常回合也会被调用，且参数是空数组 —— 只有真的带错误才算失败。
  const handleError = useCallback((errors: { message: string }[]) => {
    if (errors.length === 0) {
      return;
    }
    setRenderError((previous) => previous ?? errors[0]?.message ?? "渲染出错");
  }, []);

  return (
    <View style={styles.card}>
      {title ? <Text style={styles.title}>{title}</Text> : null}
      {failed ? (
        fallback
      ) : (
        <RenderBoundary lang={lang}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={styles.surface}>
              <Renderer.Root
                response={lang}
                library={openUiLibrary}
                isStreaming={streaming}
                onError={handleError}
              >
                <Renderer.Content />
              </Renderer.Root>
            </View>
          </ScrollView>
        </RenderBoundary>
      )}
    </View>
  );
}

function OpenUiFallback({ lang, reason }: { lang: string; reason: string }) {
  return (
    <View style={styles.fallback}>
      <Text style={styles.fallbackReason}>{reason}，下面是原文：</Text>
      <Text selectable style={styles.fallbackCode}>
        {lang}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 10,
    backgroundColor: theme.colors.surface0,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  title: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  surface: { minWidth: "100%" },
  fallback: { gap: theme.spacing[2] },
  fallbackReason: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
  fallbackCode: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.code,
    fontFamily: "monospace",
  },
}));
