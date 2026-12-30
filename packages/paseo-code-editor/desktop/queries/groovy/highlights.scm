; Highlight query for tree-sitter-groovy 0.1.2 (amaanq/tree-sitter-groovy).

[
  "abstract"
  "as"
  "assert"
  "break"
  "case"
  "catch"
  "class"
  "continue"
  "def"
  "default"
  "do"
  "else"
  "enum"
  "exports"
  "extends"
  "final"
  "finally"
  "for"
  "if"
  "implements"
  "import"
  "in"
  "instanceof"
  "interface"
  "module"
  "native"
  "new"
  "open"
  "opens"
  "package"
  "permits"
  "private"
  "protected"
  "provides"
  "public"
  "record"
  "requires"
  "return"
  "sealed"
  "static"
  "strictfp"
  "switch"
  "synchronized"
  "throw"
  "throws"
  "to"
  "transient"
  "transitive"
  "try"
  "uses"
  "volatile"
  "when"
  "while"
  "with"
  "yield"
] @keyword

[
  (line_comment)
  (block_comment)
  (shebang)
] @comment

[
  (string_literal)
  (character_literal)
] @string

(escape_sequence) @string.escape

(string_interpolation) @punctuation.special

[
  (decimal_integer_literal)
  (hex_integer_literal)
  (octal_integer_literal)
  (binary_integer_literal)
  (decimal_floating_point_literal)
  (hex_floating_point_literal)
] @number

[
  (true)
  (false)
  (null_literal)
] @boolean

[
  (this)
  (super)
] @variable.special

[
  (boolean_type)
  (integral_type)
  (floating_point_type)
  (void_type)
  (type_identifier)
  (scoped_type_identifier)
] @type

(class_declaration
  name: (identifier) @type)

(interface_declaration
  name: (identifier) @type)

(enum_declaration
  name: (identifier) @type)

(record_declaration
  name: (identifier) @type)

(method_declaration
  name: (identifier) @function.definition)

(constructor_declaration
  name: (identifier) @constructor)

(method_invocation
  name: (identifier) @function)

(juxt_function_call
  name: (identifier) @function)

(field_access
  field: (identifier) @property)

(annotation
  name: (_) @attribute)

(marker_annotation
  name: (_) @attribute)

(formal_parameter
  name: (identifier) @variable.parameter)

[
  "("
  ")"
  "["
  "]"
  "{"
  "}"
] @punctuation.bracket

[
  ","
  "."
  ":"
  ";"
] @punctuation.delimiter
