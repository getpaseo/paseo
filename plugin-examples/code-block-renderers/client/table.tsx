import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";

interface Column {
  key: string;
  position: number;
  title: string;
}

interface Row {
  key: string;
  cells: { key: string; text: string }[];
}

export interface Table {
  columns: Column[];
  rows: Row[];
}

/** A header line and at least one row of the same width. Quoted fields are not supported. */
export function parseTable(code: string, separator: string): Table | null {
  if (code.includes('"')) return null;
  const lines = code.split(/\r?\n/).filter((line) => line.trim() !== "");
  const [header, ...body] = lines.map((line) => line.split(separator).map((cell) => cell.trim()));
  if (!header || header.length < 2 || body.length === 0) return null;
  if (body.some((cells) => cells.length !== header.length)) return null;
  return {
    columns: header.map((title, position) => ({ key: `column-${position}`, position, title })),
    rows: body.map((cells, line) => ({
      key: `row-${line}`,
      cells: cells.map((text, position) => ({ key: `column-${position}`, text })),
    })),
  };
}

interface Sort {
  position: number;
  direction: "ascending" | "descending";
}

/** Ascending, then descending, then the order the table was written in. */
function nextSort(sort: Sort | null, position: number): Sort | null {
  if (sort?.position !== position) return { position, direction: "ascending" };
  if (sort.direction === "ascending") return { position, direction: "descending" };
  return null;
}

function isNumber(text: string): boolean {
  return text !== "" && !Number.isNaN(Number(text));
}

/**
 * A column sorts as numbers only if every cell is one. Choosing per pair of cells would not give
 * one consistent order.
 */
function columnOrder(rows: Row[], position: number): (a: Row, b: Row) => number {
  const text = (row: Row) => row.cells[position].text;
  if (rows.every((row) => isNumber(text(row)))) return (a, b) => Number(text(a)) - Number(text(b));
  return (a, b) => text(a).localeCompare(text(b));
}

function sortRows(rows: Row[], sort: Sort | null): Row[] {
  if (!sort) return rows;
  const order = columnOrder(rows, sort.position);
  const sign = sort.direction === "ascending" ? 1 : -1;
  return [...rows].sort((a, b) => sign * order(a, b));
}

function sortArrow(sort: Sort | null, position: number): string {
  if (sort?.position !== position) return "";
  return sort.direction === "ascending" ? " ↑" : " ↓";
}

function tableStyles(theme: PluginTheme) {
  const cell = { padding: 8, color: theme.colors.foreground };
  return {
    table: {
      borderWidth: 1,
      borderRadius: 8,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    header: { flexDirection: "row" },
    row: { flexDirection: "row", borderTopWidth: 1, borderColor: theme.colors.border },
    column: { flex: 1 },
    cell: { ...cell, flex: 1 },
    title: { ...cell, color: theme.colors.foregroundMuted, fontWeight: "600" },
  } as const;
}

function ColumnHeader({
  column,
  sort,
  styles,
  onSort,
}: {
  column: Column;
  sort: Sort | null;
  styles: ReturnType<typeof tableStyles>;
  onSort(position: number): void;
}) {
  const press = useCallback(() => onSort(column.position), [column.position, onSort]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Sort by ${column.title}`}
      onPress={press}
      style={styles.column}
    >
      <Text style={styles.title}>
        {column.title}
        {sortArrow(sort, column.position)}
      </Text>
    </Pressable>
  );
}

export function SortableTable({ table, theme }: { table: Table; theme: PluginTheme }) {
  const [sort, setSort] = useState<Sort | null>(null);
  const styles = useMemo(() => tableStyles(theme), [theme]);
  const sortBy = useCallback(
    (position: number) => setSort((current) => nextSort(current, position)),
    [],
  );

  return (
    <View style={styles.table}>
      <View style={styles.header}>
        {table.columns.map((column) => (
          <ColumnHeader
            key={column.key}
            column={column}
            sort={sort}
            styles={styles}
            onSort={sortBy}
          />
        ))}
      </View>
      {sortRows(table.rows, sort).map((row) => (
        <View key={row.key} style={styles.row}>
          {row.cells.map((cell) => (
            <Text key={cell.key} style={styles.cell}>
              {cell.text}
            </Text>
          ))}
        </View>
      ))}
    </View>
  );
}
