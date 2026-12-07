/**
 * OpenUI 组件库（paseo app 侧）。
 *
 * 这份表必须和引擎里 `packages/extensions-pi/scripts/gen-openui.mjs` 的组件表**一一对应**：
 * 名字、参数顺序、枚举值都一致。对不上不会报错，只会静默渲染不出来 ——
 * 因为 OpenUI 对未知参数是丢弃而不是抛错。改动任何一边都要同步两边，
 * 并跑一次 `node scripts/gen-openui.mjs` 重新生成 skill 与 schema。
 *
 * 参数是**位置化**的，顺序即这里的 zod 字段顺序。
 *
 * 样式一律走 `StyleSheet.create((theme) => ...)`：本项目禁用 `useUnistyles()`
 * （见 docs/unistyles.md），枚举型变体因此拆成命名样式，只有逐实例的
 * 动态尺寸（Progress 宽度）走 inlineUnistylesStyle。
 */

import {
  type ComponentRenderProps,
  createLibrary,
  defineComponent,
  useRenderNode,
} from "@openuidev/react-lang";
import type { ReactNode } from "react";
import { type DimensionValue, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { z } from "zod";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { OpenUiChart } from "./chart";
import { type KeyedItem, nodeKey, withKeys } from "./keys";

type Render<T> = ComponentRenderProps<T>;

/**
 * 子节点：DSL 里给的是 AST 值，必须过 renderNode 才能变成 React 元素。
 * renderNode 只能通过 hook 取，所以包成组件。
 */
function Children({ nodes }: { nodes?: unknown[] }) {
  const renderNode = useRenderNode();
  const keyed = withKeys(nodes ?? [], nodeKey);
  return (
    <>
      {keyed.map(({ key, item }) => (
        <ChildSlot key={key} node={item} renderNode={renderNode} />
      ))}
    </>
  );
}

function ChildSlot({
  node,
  renderNode,
}: {
  node: unknown;
  renderNode: (value: unknown) => ReactNode;
}) {
  return <>{renderNode(node)}</>;
}

// —— 枚举 → 已注册样式。取值发生在渲染期，不在模块作用域固化样式值。——
function gapStyle(gap?: string) {
  if (gap === "s") return styles.gapS;
  if (gap === "l") return styles.gapL;
  return styles.gapM;
}

function alignStyle(align?: string) {
  if (align === "center") return styles.alignCenter;
  if (align === "end") return styles.alignEnd;
  return styles.alignStart;
}

function headingStyle(level?: string) {
  if (level === "1") return styles.heading1;
  if (level === "3") return styles.heading3;
  return styles.heading2;
}

function bodyToneStyle(tone?: string) {
  return tone === "muted" ? styles.bodyMuted : styles.bodyDefault;
}

function deltaStyle(delta?: string) {
  const negative = typeof delta === "string" && delta.trim().startsWith("-");
  return negative ? styles.deltaNegative : styles.deltaPositive;
}

function buttonVariant(intent?: string) {
  if (intent === "secondary")
    return { box: styles.buttonSecondary, text: styles.buttonSecondaryText };
  if (intent === "danger") return { box: styles.buttonDanger, text: styles.buttonDangerText };
  return { box: styles.buttonPrimary, text: styles.buttonPrimaryText };
}

function selectVariant(active: boolean) {
  return active
    ? { box: styles.selectOptionActive, text: styles.selectOptionActiveText }
    : { box: styles.selectOption, text: styles.selectOptionText };
}

function alertToneStyle(tone: string) {
  if (tone === "success") return styles.alertSuccess;
  if (tone === "warn") return styles.alertWarn;
  if (tone === "error") return styles.alertError;
  return styles.alertInfo;
}

function badgeToneStyle(tone?: string) {
  if (tone === "info") return { box: styles.badgeInfo, text: styles.badgeInfoText };
  if (tone === "success") return { box: styles.badgeSuccess, text: styles.badgeSuccessText };
  if (tone === "warn") return { box: styles.badgeWarn, text: styles.badgeWarnText };
  if (tone === "error") return { box: styles.badgeError, text: styles.badgeErrorText };
  return { box: styles.badgeNeutral, text: styles.badgeNeutralText };
}

function Stack({ props }: Render<{ children?: unknown[]; gap?: string }>) {
  return (
    <View style={[styles.stack, gapStyle(props.gap)]}>
      <Children nodes={props.children} />
    </View>
  );
}

function Row({ props }: Render<{ children?: unknown[]; gap?: string; align?: string }>) {
  return (
    <View style={[styles.row, gapStyle(props.gap), alignStyle(props.align)]}>
      <Children nodes={props.children} />
    </View>
  );
}

function Card({ props }: Render<{ title: string; children?: unknown[]; subtitle?: string }>) {
  return (
    <View style={styles.card}>
      <View style={styles.cardHeader}>
        <Text style={styles.cardTitle}>{props.title}</Text>
        {props.subtitle ? <Text style={styles.cardSubtitle}>{props.subtitle}</Text> : null}
      </View>
      <Children nodes={props.children} />
    </View>
  );
}

function Heading({ props }: Render<{ text: string; level?: string }>) {
  return <Text style={headingStyle(props.level)}>{props.text}</Text>;
}

function BodyText({ props }: Render<{ text: string; tone?: string }>) {
  return <Text style={bodyToneStyle(props.tone)}>{props.text}</Text>;
}

function Stat({ props }: Render<{ label: string; value: string; delta?: string }>) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statLabel}>{props.label}</Text>
      <View style={styles.statValueRow}>
        <Text style={styles.statValue}>{props.value}</Text>
        {props.delta ? <Text style={deltaStyle(props.delta)}>{props.delta}</Text> : null}
      </View>
    </View>
  );
}

interface TableRow {
  key: string;
  cells: KeyedItem<string>[];
}

function buildRows(rows: string[][]): TableRow[] {
  return withKeys(rows, (row) => `row:${row.join("|")}`).map(({ key, item }) => ({
    key,
    cells: withKeys(item, (cell) => cell),
  }));
}

function Table({ props }: Render<{ columns: string[]; rows: string[][] }>) {
  const columns = withKeys(props.columns, (column) => column);
  const rows = buildRows(props.rows);
  return (
    <View>
      <View style={styles.tableHead}>
        {columns.map(({ key, item }) => (
          <Text key={key} style={styles.tableHeadCell}>
            {item}
          </Text>
        ))}
      </View>
      {rows.map((row) => (
        <View key={row.key} style={styles.tableRow}>
          {row.cells.map((cell) => (
            <Text key={cell.key} style={styles.tableCell}>
              {cell.item}
            </Text>
          ))}
        </View>
      ))}
    </View>
  );
}

function Chart({ props }: Render<{ kind: string; labels: string[]; values: number[] }>) {
  return <OpenUiChart kind={props.kind} labels={props.labels} values={props.values} />;
}

function Progress({ props }: Render<{ value: number; label?: string }>) {
  const pct = Math.max(0, Math.min(100, props.value));
  const fillWidth: DimensionValue = `${pct}%`;
  return (
    <View style={styles.progress}>
      {props.label ? <Text style={styles.progressLabel}>{props.label}</Text> : null}
      <View style={styles.progressTrack}>
        <View style={[styles.progressFill, inlineUnistylesStyle({ width: fillWidth })]} />
      </View>
    </View>
  );
}

/** 输入类组件是只读展示：lang 是模型写的一次性产物，改值要重新生成。 */
function Input({ props }: Render<{ label: string; placeholder?: string; value?: string }>) {
  return (
    <View style={styles.input}>
      <Text style={styles.inputLabel}>{props.label}</Text>
      <View style={styles.inputBox}>
        <Text style={props.value ? styles.inputValue : styles.inputPlaceholder}>
          {props.value ?? props.placeholder ?? ""}
        </Text>
      </View>
    </View>
  );
}

/** 按钮只影响外观；真正的动作走 OpenUI 的 action 机制，暂未接入。 */
function Button({ props }: Render<{ text: string; intent?: string }>) {
  const variant = buttonVariant(props.intent);
  return (
    <View style={[styles.button, variant.box]}>
      <Text style={[styles.buttonText, variant.text]}>{props.text}</Text>
    </View>
  );
}

function Select({ props }: Render<{ label: string; options: string[]; value?: string }>) {
  const selected = props.value ?? props.options[0] ?? "";
  return (
    <View style={styles.select}>
      <Text style={styles.selectLabel}>{props.label}</Text>
      <View style={styles.selectOptions}>
        {withKeys(props.options, (option) => option).map(({ key, item }) => (
          <SelectOption key={key} label={item} active={item === selected} />
        ))}
      </View>
    </View>
  );
}

function SelectOption({ label, active }: { label: string; active: boolean }) {
  const variant = selectVariant(active);
  return (
    <View style={[styles.selectOptionBase, variant.box]}>
      <Text style={variant.text}>{label}</Text>
    </View>
  );
}

function Alert({ props }: Render<{ tone: string; text: string }>) {
  return (
    <View style={[styles.alert, alertToneStyle(props.tone)]}>
      <Text style={styles.alertText}>{props.text}</Text>
    </View>
  );
}

function Badge({ props }: Render<{ text: string; tone?: string }>) {
  const variant = badgeToneStyle(props.tone);
  return (
    <View style={[styles.badge, variant.box]}>
      <Text style={variant.text}>{props.text}</Text>
    </View>
  );
}

function Timeline({ props }: Render<{ items: { at: string; text: string }[] }>) {
  return (
    <View>
      {withKeys(props.items, (item) => `${item.at}-${item.text}`).map(({ key, item }, index) => (
        <TimelineRow
          key={key}
          at={item.at}
          text={item.text}
          first={index === 0}
          last={index === props.items.length - 1}
        />
      ))}
    </View>
  );
}

interface TimelineRowProps {
  at: string;
  text: string;
  first: boolean;
  last: boolean;
}

function TimelineRow({ at, text, first, last }: TimelineRowProps) {
  return (
    <View style={styles.timelineRow}>
      <View style={styles.timelineRail}>
        <View style={[styles.timelineDot, first ? styles.timelineDotFirst : null]} />
        {last ? null : <View style={styles.timelineLine} />}
      </View>
      <View style={styles.timelineBody}>
        <Text style={styles.timelineAt}>{at}</Text>
        <Text style={styles.timelineText}>{text}</Text>
      </View>
    </View>
  );
}

export const openUiLibrary = createLibrary({
  components: [
    defineComponent({
      name: "Stack",
      description: "纵向堆叠子元素；gap 控制间距",
      props: z.object({
        children: z.array(z.any()).optional(),
        gap: z.enum(["s", "m", "l"]).optional(),
      }),
      component: Stack,
    }),
    defineComponent({
      name: "Row",
      description: "横向排列子元素",
      props: z.object({
        children: z.array(z.any()).optional(),
        gap: z.enum(["s", "m", "l"]).optional(),
        align: z.enum(["start", "center", "end"]).optional(),
      }),
      component: Row,
    }),
    defineComponent({
      name: "Card",
      description: "带标题的卡片容器",
      props: z.object({
        title: z.string(),
        children: z.array(z.any()).optional(),
        subtitle: z.string().optional(),
      }),
      component: Card,
    }),
    defineComponent({
      name: "Heading",
      description: "标题，level 1-3",
      props: z.object({ text: z.string(), level: z.enum(["1", "2", "3"]).optional() }),
      component: Heading,
    }),
    defineComponent({
      name: "Text",
      description: "正文段落",
      props: z.object({ text: z.string(), tone: z.enum(["default", "muted"]).optional() }),
      component: BodyText,
    }),
    defineComponent({
      name: "Stat",
      description: "单个指标：标签 + 数值 + 可选变化",
      props: z.object({ label: z.string(), value: z.string(), delta: z.string().optional() }),
      component: Stat,
    }),
    defineComponent({
      name: "Table",
      description: "表格：列名数组 + 行数组",
      props: z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.string())) }),
      component: Table,
    }),
    defineComponent({
      name: "Chart",
      description: "柱状/折线/饼图，labels 与 values 等长",
      props: z.object({
        kind: z.enum(["bar", "line", "pie"]),
        labels: z.array(z.string()),
        values: z.array(z.number()),
      }),
      component: Chart,
    }),
    defineComponent({
      name: "Progress",
      description: "进度条，0-100",
      props: z.object({ value: z.number(), label: z.string().optional() }),
      component: Progress,
    }),
    defineComponent({
      name: "Input",
      description: "单行输入框",
      props: z.object({
        label: z.string(),
        placeholder: z.string().optional(),
        value: z.string().optional(),
      }),
      component: Input,
    }),
    defineComponent({
      name: "Button",
      description: "按钮，intent 决定样式",
      props: z.object({
        text: z.string(),
        intent: z.enum(["primary", "secondary", "danger"]).optional(),
      }),
      component: Button,
    }),
    defineComponent({
      name: "Select",
      description: "下拉选择",
      props: z.object({
        label: z.string(),
        options: z.array(z.string()),
        value: z.string().optional(),
      }),
      component: Select,
    }),
    defineComponent({
      name: "Alert",
      description: "提示条，tone 决定语义色",
      props: z.object({ tone: z.enum(["info", "success", "warn", "error"]), text: z.string() }),
      component: Alert,
    }),
    defineComponent({
      name: "Badge",
      description: "状态标签",
      props: z.object({
        text: z.string(),
        tone: z.enum(["neutral", "info", "success", "warn", "error"]).optional(),
      }),
      component: Badge,
    }),
    defineComponent({
      name: "Timeline",
      description: "时间线：每项 {at, text}",
      props: z.object({ items: z.array(z.object({ at: z.string(), text: z.string() })) }),
      component: Timeline,
    }),
  ],
});

const styles = StyleSheet.create((theme) => ({
  // 布局
  stack: { flexDirection: "column" },
  row: { flexDirection: "row", flexWrap: "wrap" },
  gapS: { gap: theme.spacing[1.5] },
  gapM: { gap: theme.spacing[3] },
  gapL: { gap: theme.spacing[4] },
  alignStart: { alignItems: "flex-start" },
  alignCenter: { alignItems: "center" },
  alignEnd: { alignItems: "flex-end" },

  // 卡片
  card: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    borderRadius: 10,
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
  cardHeader: { gap: 2 },
  cardTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base, fontWeight: "600" },
  cardSubtitle: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },

  // 文字
  heading1: { color: theme.colors.foreground, fontSize: theme.fontSize["2xl"], fontWeight: "600" },
  heading2: { color: theme.colors.foreground, fontSize: theme.fontSize.xl, fontWeight: "600" },
  heading3: { color: theme.colors.foreground, fontSize: theme.fontSize.lg, fontWeight: "600" },
  bodyDefault: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
    lineHeight: theme.fontSize.content * 1.5,
  },
  bodyMuted: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.content,
    lineHeight: theme.fontSize.content * 1.5,
  },

  // 指标
  stat: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
    borderRadius: 10,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    gap: 2,
    minWidth: 120,
  },
  statLabel: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  statValueRow: { flexDirection: "row", alignItems: "baseline", gap: 6 },
  statValue: { color: theme.colors.foreground, fontSize: theme.fontSize["2xl"], fontWeight: "600" },
  deltaPositive: { color: theme.colors.statusSuccess, fontSize: theme.fontSize.sm },
  deltaNegative: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },

  // 表格
  tableHead: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
    paddingBottom: theme.spacing[1],
  },
  tableHeadCell: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  tableRow: { flexDirection: "row", paddingVertical: theme.spacing[1] },
  tableCell: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },

  // 进度
  progress: { gap: 4 },
  progressLabel: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  progressTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: theme.colors.surface3,
    overflow: "hidden",
  },
  progressFill: { height: "100%", backgroundColor: theme.colors.accent },

  // 输入
  input: { gap: 4 },
  inputLabel: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  inputBox: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 8,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  inputValue: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  inputPlaceholder: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },

  // 按钮
  button: {
    borderRadius: 8,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
    alignSelf: "flex-start",
  },
  buttonText: { fontSize: theme.fontSize.base, fontWeight: "600" },
  buttonPrimary: { backgroundColor: theme.colors.accent },
  buttonPrimaryText: { color: theme.colors.accentForeground ?? theme.colors.surface0 },
  buttonSecondary: { backgroundColor: theme.colors.surface3 },
  buttonSecondaryText: { color: theme.colors.foreground },
  buttonDanger: { backgroundColor: theme.colors.statusDanger },
  buttonDangerText: { color: theme.colors.surface0 },

  // 选择
  select: { gap: 4 },
  selectLabel: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  selectOptions: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  selectOptionBase: {
    borderWidth: 1,
    borderRadius: 999,
    paddingVertical: 4,
    paddingHorizontal: theme.spacing[2],
  },
  selectOption: { borderColor: theme.colors.border, backgroundColor: "transparent" },
  selectOptionText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  selectOptionActive: { borderColor: theme.colors.accent, backgroundColor: theme.colors.surface2 },
  selectOptionActiveText: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },

  // 提示条
  alert: {
    borderLeftWidth: 3,
    backgroundColor: theme.colors.surface1,
    borderRadius: 6,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  alertText: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  alertInfo: { borderLeftColor: theme.colors.accent },
  alertSuccess: { borderLeftColor: theme.colors.statusSuccess },
  alertWarn: { borderLeftColor: theme.colors.statusWarning },
  alertError: { borderLeftColor: theme.colors.statusDanger },

  // 标签
  badge: {
    alignSelf: "flex-start",
    borderWidth: 1,
    borderRadius: 999,
    paddingVertical: 2,
    paddingHorizontal: theme.spacing[2],
  },
  badgeNeutral: { borderColor: theme.colors.foregroundMuted },
  badgeNeutralText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  badgeInfo: { borderColor: theme.colors.accent },
  badgeInfoText: { color: theme.colors.accent, fontSize: theme.fontSize.sm, fontWeight: "600" },
  badgeSuccess: { borderColor: theme.colors.statusSuccess },
  badgeSuccessText: {
    color: theme.colors.statusSuccess,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  badgeWarn: { borderColor: theme.colors.statusWarning },
  badgeWarnText: {
    color: theme.colors.statusWarning,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },
  badgeError: { borderColor: theme.colors.statusDanger },
  badgeErrorText: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
    fontWeight: "600",
  },

  // 时间线
  timelineRow: { flexDirection: "row", gap: theme.spacing[2] },
  timelineRail: { alignItems: "center", width: 10 },
  timelineDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    marginTop: 6,
    backgroundColor: theme.colors.border,
  },
  timelineDotFirst: { backgroundColor: theme.colors.accent },
  timelineLine: { flex: 1, width: 1, backgroundColor: theme.colors.border },
  timelineBody: { flex: 1, paddingBottom: theme.spacing[2], gap: 1 },
  timelineAt: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  timelineText: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
}));
