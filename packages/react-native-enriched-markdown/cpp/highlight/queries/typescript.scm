; For the typescript and tsx grammars. TypeScript's query calls every
; capitalized identifier a type, which outranks what JavaScript's says about it.
; Type names are type_identifier nodes, so JavaScript's two rules are said again.

((identifier) @constructor (#match? @constructor "^[A-Z]"))
((identifier) @constant (#match? @constant "^[A-Z_][A-Z\\d_]+$"))

(enum_declaration name: (identifier) @type)
