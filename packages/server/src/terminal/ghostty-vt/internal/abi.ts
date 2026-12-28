// The C ABI of the pinned libghostty-vt build, read from the binary itself.
//
// ghostty_type_json() describes every struct layout and enum value, so nothing here
// hardcodes a struct offset. What the JSON cannot describe are C preprocessor macros:
// mode ids and formatter extras bits, which are stable parts of the public header.

interface TypeField {
  offset: number;
  size: number;
  type: string;
}

interface TypeDescription {
  kind: string;
  size: number;
  fields?: Record<string, TypeField>;
  values?: Record<string, number>;
}

interface TypeJson {
  abi: { target: string; pointer_size: number };
  library_version: string;
  types: Record<string, TypeDescription>;
}

/** Dotted field path through nested structs, e.g. offsetOf("GhosttyPoint", "value", "coordinate", "y"). */
type OffsetOf = (typeName: string, ...path: string[]) => number;

export interface GhosttyAbi {
  /** Library version the binary reports, e.g. "1.1.0". */
  readonly version: string;
  readonly option: Readonly<Record<OptionName, number>>;
  readonly data: Readonly<Record<DataName, number>>;
  readonly formatterOption: Readonly<
    Record<"EMIT" | "UNWRAP" | "TRIM" | "SELECTION" | "EXTRAS", number>
  >;
  readonly formatterFormat: Readonly<Record<"PLAIN" | "VT", number>>;
  readonly pointTagScreen: number;
  readonly screen: Readonly<Record<"PRIMARY" | "ALTERNATE", number>>;
  readonly colorScheme: Readonly<Record<"LIGHT" | "DARK", number>>;
  readonly programStatusState: Readonly<
    Record<"IDLE" | "WORKING" | "DONE" | "BLOCKED" | "ERROR" | "CLEAR", number>
  >;
  readonly programStatusKind: Readonly<Record<"NONE" | "PERMISSION" | "QUESTION" | "AUTH", number>>;
  readonly unknownSequenceTagOsc: number;
  readonly layout: {
    readonly point: { size: number; tag: number; x: number; y: number };
    readonly selection: { size: number; start: number; end: number; rectangle: number };
    readonly gridRefSize: number;
    readonly rgb: { size: number; red: number; green: number; blue: number };
    readonly modeConfig: { size: number; mode: number; value: number };
    readonly deviceAttributes: {
      size: number;
      conformanceLevel: number;
      features: number;
      numFeatures: number;
      secondaryDeviceType: number;
    };
    readonly unknownSequence: {
      tag: number;
      oscTruncated: number;
      oscContentPtr: number;
      oscContentLen: number;
    };
    readonly programStatus: {
      size: number;
      state: number;
      kind: number;
      progress: number;
      id: { ptr: number; len: number };
      app: { ptr: number; len: number };
      title: { ptr: number; len: number };
      message: { ptr: number; len: number };
    };
  };
}

// The names the runtime consumes. The loader requires exactly these, so an upgrade that
// drops an option nothing here uses still loads.
const OPTION_NAMES = [
  "PROGRAM_STATUS",
  "WRITE_PTY",
  "TITLE_CHANGED",
  "COLOR_SCHEME",
  "DEVICE_ATTRIBUTES",
  "COLOR_FOREGROUND",
  "COLOR_BACKGROUND",
  "COLOR_CURSOR",
  "SCROLLBACK_MAX_BYTES",
  "SCROLLBACK_MAX_LINES",
  "MODE_DEFAULT",
  "UNKNOWN_SEQUENCE",
  "UNKNOWN_MAX_BYTES",
  "RESIZE_PULL_SCROLLBACK",
  "RESET",
] as const;

const DATA_NAMES = [
  "COLS",
  "ROWS",
  "ACTIVE_SCREEN",
  "TOTAL_ROWS",
  "SCROLLBACK_ROWS",
  "TITLE",
  "COLOR_PALETTE",
  "COLOR_PALETTE_DEFAULT",
  "MODE",
] as const;

type OptionName = (typeof OPTION_NAMES)[number];
type DataName = (typeof DATA_NAMES)[number];

/** DEC private modes are the mode number; ANSI modes set bit 15 (ghostty_mode_new). */
export const MODE = {
  WRAPAROUND: 7,
  ALT_SCREEN: 47,
  ALT_SCREEN_CLEAR: 1047,
  ALT_SCREEN_SAVE_CURSOR: 1049,
  GRAPHEME_CLUSTER: 2027,
  REPORT_COLOR_SCHEME: 2031,
} as const;

/** GHOSTTY_FORMATTER_EXTRA_* bits. */
export const EXTRA = {
  PALETTE: 1 << 0,
  ALL: 0xfff,
} as const;

/** The 256-entry palette is 256 GhosttyColorRgb values. */
export const PALETTE_SIZE = 256;

function pick<Name extends string>(
  enumName: string,
  description: TypeDescription | undefined,
  names: readonly Name[],
): Record<Name, number> {
  const values = description?.values;
  const result = {} as Record<Name, number>;
  for (const name of names) {
    const value = values?.[name];
    if (value === undefined) {
      throw new Error(`libghostty-vt ABI is missing ${enumName}.${name}`);
    }
    result[name] = value;
  }
  return result;
}

export function readAbi(typeJson: unknown): GhosttyAbi {
  const json = typeJson as TypeJson;
  if (json.abi.target !== "wasm32" || json.abi.pointer_size !== 4) {
    throw new Error(`Unsupported libghostty-vt target ${json.abi.target}`);
  }
  const types = json.types;
  const describe: OffsetOf = (typeName, ...path) => {
    let current = typeName;
    let offset = 0;
    for (const step of path) {
      const field = types[current]?.fields?.[step];
      if (!field) {
        throw new Error(`libghostty-vt ABI is missing ${current}.${step}`);
      }
      offset += field.offset;
      current = field.type;
    }
    return offset;
  };
  const sizeOf = (typeName: string): number => {
    const description = types[typeName];
    if (!description) {
      throw new Error(`libghostty-vt ABI is missing ${typeName}`);
    }
    return description.size;
  };
  const single = (enumName: string, name: string): number =>
    pick(enumName, types[enumName], [name])[name];

  const stringField = (typeName: string, fieldName: string): { ptr: number; len: number } => ({
    ptr: describe(typeName, fieldName, "ptr"),
    len: describe(typeName, fieldName, "len"),
  });

  return {
    version: json.library_version,
    option: pick("GhosttyTerminalOption", types.GhosttyTerminalOption, OPTION_NAMES),
    data: pick("GhosttyTerminalData", types.GhosttyTerminalData, DATA_NAMES),
    formatterOption: pick("GhosttyFormatterOption", types.GhosttyFormatterOption, [
      "EMIT",
      "UNWRAP",
      "TRIM",
      "SELECTION",
      "EXTRAS",
    ]),
    formatterFormat: pick("GhosttyFormatterFormat", types.GhosttyFormatterFormat, ["PLAIN", "VT"]),
    pointTagScreen: single("GhosttyPointTag", "SCREEN"),
    screen: pick("GhosttyTerminalScreen", types.GhosttyTerminalScreen, ["PRIMARY", "ALTERNATE"]),
    colorScheme: pick("GhosttyColorScheme", types.GhosttyColorScheme, ["LIGHT", "DARK"]),
    programStatusState: pick("GhosttyProgramStatusState", types.GhosttyProgramStatusState, [
      "IDLE",
      "WORKING",
      "DONE",
      "BLOCKED",
      "ERROR",
      "CLEAR",
    ]),
    programStatusKind: pick("GhosttyProgramStatusKind", types.GhosttyProgramStatusKind, [
      "NONE",
      "PERMISSION",
      "QUESTION",
      "AUTH",
    ]),
    unknownSequenceTagOsc: single("GhosttyTerminalUnknownSequenceTag", "OSC"),
    layout: {
      point: {
        size: sizeOf("GhosttyPoint"),
        tag: describe("GhosttyPoint", "tag"),
        x: describe("GhosttyPoint", "value", "coordinate", "x"),
        y: describe("GhosttyPoint", "value", "coordinate", "y"),
      },
      selection: {
        size: sizeOf("GhosttySelection"),
        start: describe("GhosttySelection", "start"),
        end: describe("GhosttySelection", "end"),
        rectangle: describe("GhosttySelection", "rectangle"),
      },
      gridRefSize: sizeOf("GhosttyGridRef"),
      rgb: {
        size: sizeOf("GhosttyColorRgb"),
        red: describe("GhosttyColorRgb", "r"),
        green: describe("GhosttyColorRgb", "g"),
        blue: describe("GhosttyColorRgb", "b"),
      },
      modeConfig: {
        size: sizeOf("GhosttyTerminalModeConfig"),
        mode: describe("GhosttyTerminalModeConfig", "mode"),
        value: describe("GhosttyTerminalModeConfig", "value"),
      },
      deviceAttributes: {
        size: sizeOf("GhosttyDeviceAttributes"),
        conformanceLevel: describe("GhosttyDeviceAttributes", "primary", "conformance_level"),
        features: describe("GhosttyDeviceAttributes", "primary", "features"),
        numFeatures: describe("GhosttyDeviceAttributes", "primary", "num_features"),
        secondaryDeviceType: describe("GhosttyDeviceAttributes", "secondary", "device_type"),
      },
      unknownSequence: {
        tag: describe("GhosttyTerminalUnknownSequence", "tag"),
        oscTruncated: describe("GhosttyTerminalUnknownSequence", "value", "osc", "truncated"),
        oscContentPtr: describe("GhosttyTerminalUnknownSequence", "value", "osc", "content", "ptr"),
        oscContentLen: describe("GhosttyTerminalUnknownSequence", "value", "osc", "content", "len"),
      },
      programStatus: {
        size: sizeOf("GhosttyTerminalProgramStatus"),
        state: describe("GhosttyTerminalProgramStatus", "state"),
        kind: describe("GhosttyTerminalProgramStatus", "kind"),
        progress: describe("GhosttyTerminalProgramStatus", "progress"),
        id: stringField("GhosttyTerminalProgramStatus", "id"),
        app: stringField("GhosttyTerminalProgramStatus", "app"),
        title: stringField("GhosttyTerminalProgramStatus", "title"),
        message: stringField("GhosttyTerminalProgramStatus", "message"),
      },
    },
  };
}
